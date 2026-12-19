//! Process-local publication boundary for the plugin route registry. Writers
//! share the same slot and apply a conservative dispatch fence before touching SQLite.
use std::sync::Arc;

use super::*;

#[derive(Default)]
pub(super) struct SnapshotSlot {
    pub(super) writer: parking_lot::Mutex<()>,
    pub(super) active: arc_swap::ArcSwapOption<PublishedBook>,
}

/// Only explicitly checked write shapes get a narrowed fence. All other writes
/// retain the original global fail-closed window.
#[derive(Clone, Copy)]
pub(super) enum UpdateScope<'a> {
    All,
    Enrollment,
    NameOnly(&'a str),
    Revoke(&'a str),
}

#[derive(Clone)]
enum Phase {
    Ready,
    Metadata,
    Revoking(String),
}

#[derive(Clone)]
pub(super) struct PublishedBook {
    pub(super) source: Option<Arc<Book>>,
    pub(super) aliases: Arc<BTreeMap<String, Vec<PluginRouteBinding>>>,
    phase: Phase,
}

impl PublishedBook {
    pub(super) fn build(book: Option<Book>) -> anyhow::Result<Self> {
        let mut aliases: BTreeMap<String, Vec<PluginRouteBinding>> = BTreeMap::new();
        if let Some(book) = &book {
            book.validate()?;
            for account in &book.accounts {
                let Some(draft) = book.catalogs.get(&account.id) else {
                    continue;
                };
                let CatalogReview::Approved {
                    aliases: approved, ..
                } = &draft.review
                else {
                    continue;
                };
                for alias in approved {
                    // Runner readiness is evaluated at read time; the immutable
                    // book does not turn a live transport outage into a grant.
                    if let Ok(binding) =
                        book.route_eligibility(&account.id, &alias.model_id, &alias.alias, true)
                    {
                        aliases
                            .entry(binding.public_model.to_ascii_lowercase())
                            .or_default()
                            .push(binding);
                    }
                }
            }
            for bindings in aliases.values_mut() {
                bindings.sort_by(compare_bindings);
            }
        }
        Ok(Self {
            source: book.map(Arc::new),
            aliases: Arc::new(aliases),
            phase: Phase::Ready,
        })
    }

    pub(super) fn allows(&self, account_id: &str) -> bool {
        !matches!(&self.phase, Phase::Revoking(blocked) if blocked == account_id)
    }

    fn is_ready(&self) -> bool {
        matches!(self.phase, Phase::Ready)
    }
}

struct FailClosed<'a> {
    slot: &'a SnapshotSlot,
    active: bool,
}

impl Drop for FailClosed<'_> {
    fn drop(&mut self) {
        if self.active {
            self.slot.active.store(None);
        }
    }
}

type JournalWrites = Vec<(String, serde_json::Value)>;

pub(super) struct BookWriter<'r, 's>(&'r Registry<'s>);

impl BookWriter<'_, '_> {
    pub(super) fn mutate_with_writes<F>(self, f: F) -> anyhow::Result<Arc<Book>>
    where
        F: FnOnce(Option<Book>) -> anyhow::Result<(Book, JournalWrites)> + Send + 'static,
    {
        self.0
            .update_book(|| self.0.store.mutate_with_writes(KEY, f))
    }

    pub(super) fn mutate_scoped<F>(self, scope: UpdateScope<'_>, f: F) -> anyhow::Result<Arc<Book>>
    where
        F: FnOnce(Option<Book>) -> anyhow::Result<(Book, JournalWrites)> + Send + 'static,
    {
        anyhow::ensure!(
            matches!(scope, UpdateScope::Enrollment | UpdateScope::Revoke(_)),
            Refusal::Corrupt
        );
        // Own the revocation ID in the SQLite callback; the original scope
        // determines the pre-commit deny window for synchronous readers.
        let revoked = match scope {
            UpdateScope::Revoke(id) => Some(id.to_owned()),
            _ => None,
        };
        self.0.update_book_with_scope(scope, || {
            self.0
                .store
                .mutate_with_writes(KEY, move |prior: Option<Book>| {
                    let before = prior.clone();
                    let (next, writes) = f(prior)?;
                    verify_scoped_change(before, &next, revoked.as_deref())?;
                    Ok((next, writes))
                })
        })
    }

    pub(super) fn mutate_with_pruned_history<F>(
        self,
        prune: Option<&str>,
        scope: UpdateScope<'_>,
        f: F,
    ) -> anyhow::Result<Arc<Book>>
    where
        F: FnOnce(Option<Book>) -> anyhow::Result<(Book, JournalWrites)>,
    {
        if let UpdateScope::NameOnly(id) = scope {
            return self.0.update_book_with_scope(scope, || {
                self.0
                    .store
                    .mutate_with_pruned_history(KEY, prune, |prior: Option<Book>| {
                        let before = prior.clone().ok_or(Refusal::Corrupt)?;
                        let (next, writes) = f(prior)?;
                        verify_channel_rename(before, &next, id)?;
                        Ok((next, writes))
                    })
            });
        }
        anyhow::ensure!(matches!(scope, UpdateScope::All), Refusal::Corrupt);
        self.0
            .update_book(|| self.0.store.mutate_with_pruned_history(KEY, prune, f))
    }
}

// Compare against the winning durable transaction, not a currently cached
// preview. Scoped callbacks are not trusted to retire (or grant) other routes.
fn verify_scoped_change(
    before: Option<Book>,
    next: &Book,
    revoked: Option<&str>,
) -> anyhow::Result<()> {
    next.validate()?;
    let Some(mut expected) = before else {
        anyhow::ensure!(
            revoked.is_none()
                && next.accounts.len() == 1
                && next.catalogs.is_empty()
                && next.routes.channels.is_empty()
                && next.routes.published.is_empty()
                && next.routes.validations.is_empty()
                && next.routes.version == 0,
            Refusal::Corrupt
        );
        return Ok(());
    };
    if let Some(id) = revoked {
        let account = expected
            .accounts
            .iter_mut()
            .find(|account| account.id == id)
            .ok_or(Refusal::Corrupt)?;
        anyhow::ensure!(account.status == Status::PreEnrolled, Refusal::Corrupt);
        account.status = Status::Revoked;
        account.revision = 2;
        expected.catalogs.remove(id);
        expected.routes.validations.remove(id);
        if expected.routes.published.remove(id).is_some() {
            expected.routes.version = expected
                .routes
                .version
                .checked_add(1)
                .ok_or(Refusal::Corrupt)?;
        }
    } else {
        anyhow::ensure!(
            next.accounts.len() == expected.accounts.len() + 1,
            Refusal::Corrupt
        );
        expected
            .accounts
            .push(next.accounts.last().ok_or(Refusal::Corrupt)?.clone());
    }
    anyhow::ensure!(
        serde_json::to_vec(&expected)? == serde_json::to_vec(next)?,
        Refusal::Corrupt
    );
    Ok(())
}

// The only allowed delta is the selected channel's display name and config
// revision. No rollback or approximate field subset skips this full proof.
fn verify_channel_rename(mut before: Book, next: &Book, id: &str) -> anyhow::Result<()> {
    next.validate()?;
    let current = before.routes.channels.get_mut(id).ok_or(Refusal::Corrupt)?;
    let edited = next.routes.channels.get(id).ok_or(Refusal::Corrupt)?;
    anyhow::ensure!(current.name != edited.name, Refusal::Corrupt);
    current.name = edited.name.clone();
    current.revision = current.revision.checked_add(1).ok_or(Refusal::Corrupt)?;
    anyhow::ensure!(
        serde_json::to_vec(&before)? == serde_json::to_vec(next)?,
        Refusal::Corrupt
    );
    Ok(())
}

impl<'s> Registry<'s> {
    pub(super) fn book_writer(&self) -> BookWriter<'_, 's> {
        BookWriter(self)
    }

    /// Bootstrap/admin load only. Do not call this from request selection or
    /// binding rechecks.
    pub(crate) fn warm_route_snapshot(&self) -> anyhow::Result<()> {
        self.cached_book().map(|_| ())
    }

    pub(super) fn cached_book(&self) -> anyhow::Result<Option<Arc<Book>>> {
        let slot = self.snapshot_slot();
        if let Some(snapshot) = slot.active.load_full().filter(|view| view.is_ready()) {
            return Ok(snapshot.source.clone());
        }
        let _exclusive = slot.writer.lock();
        if let Some(snapshot) = slot.active.load_full().filter(|view| view.is_ready()) {
            return Ok(snapshot.source.clone());
        }
        let snapshot = Arc::new(PublishedBook::build(self.store.get::<Book>(KEY)?)?);
        let book = snapshot.source.clone();
        slot.active.store(Some(snapshot));
        Ok(book)
    }

    pub(super) fn update_book(
        &self,
        commit: impl FnOnce() -> anyhow::Result<Book>,
    ) -> anyhow::Result<Arc<Book>> {
        self.update_book_with_scope(UpdateScope::All, commit)
    }

    /// A single atomic view carries both dispatch authority and the transition
    /// deny. Selection cannot race a separate overlay read against publication.
    pub(super) fn update_book_with_scope(
        &self,
        scope: UpdateScope<'_>,
        commit: impl FnOnce() -> anyhow::Result<Book>,
    ) -> anyhow::Result<Arc<Book>> {
        let slot = self.snapshot_slot();
        let _exclusive = slot.writer.lock();
        let previous = slot.active.load_full();
        let phase = match scope {
            UpdateScope::All => None,
            UpdateScope::Enrollment | UpdateScope::NameOnly(_) => Some(Phase::Metadata),
            UpdateScope::Revoke(id) => Some(Phase::Revoking(id.to_owned())),
        };
        let during = previous.as_ref().zip(phase).map(|(previous, phase)| {
            let mut during = (**previous).clone();
            during.phase = phase;
            Arc::new(during)
        });
        let mut guard = FailClosed {
            slot: &slot,
            active: true,
        };
        slot.active.store(during);
        let result = match commit().and_then(|book| PublishedBook::build(Some(book))) {
            Ok(snapshot) => {
                let snapshot = Arc::new(snapshot);
                let book = snapshot.source.clone().ok_or(Refusal::Corrupt)?;
                slot.active.store(Some(snapshot));
                Ok(book)
            }
            Err(error) => {
                if matches!(
                    error.downcast_ref::<Refusal>(),
                    Some(
                        Refusal::Input
                            | Refusal::Conflict
                            | Refusal::Capacity
                            | Refusal::Exhausted
                            | Refusal::EvidenceMissing
                            | Refusal::PublicationBlocked(_)
                    )
                ) {
                    slot.active.store(previous);
                } else {
                    slot.active.store(None);
                }
                // A storage error or corrupt book leaves plugin dispatch closed
                // until a fresh durable load can be validated off-path.
                Err(error)
            }
        };
        guard.active = false;
        result
    }
}
