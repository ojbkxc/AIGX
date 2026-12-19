//! Process-local publication boundary for the plugin route registry. Writers
//! share the same slot and close new plugin dispatch before touching SQLite.
use std::sync::Arc;

use super::*;

#[derive(Default)]
pub(super) struct SnapshotSlot {
    pub(super) writer: parking_lot::Mutex<()>,
    pub(super) active: arc_swap::ArcSwapOption<PublishedBook>,
}

pub(super) struct PublishedBook {
    pub(super) source: Option<Arc<Book>>,
    pub(super) aliases: BTreeMap<String, Vec<PluginRouteBinding>>,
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
            aliases,
        })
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

    pub(super) fn mutate_with_pruned_history<F>(
        self,
        prune: Option<&str>,
        f: F,
    ) -> anyhow::Result<Arc<Book>>
    where
        F: FnOnce(Option<Book>) -> anyhow::Result<(Book, JournalWrites)>,
    {
        self.0
            .update_book(|| self.0.store.mutate_with_pruned_history(KEY, prune, f))
    }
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
        if let Some(snapshot) = slot.active.load_full() {
            return Ok(snapshot.source.clone());
        }
        let _exclusive = slot.writer.lock();
        if let Some(snapshot) = slot.active.load_full() {
            return Ok(snapshot.source.clone());
        }
        let snapshot = Arc::new(PublishedBook::build(self.store.get::<Book>(KEY)?)?);
        let book = snapshot.source.clone();
        slot.active.store(Some(snapshot));
        Ok(book)
    }

    /// Assignment of a prepared snapshot is atomic with respect to readers.
    /// While SQLite is in flight, new plugin dispatch has no active snapshot;
    /// the previous Arc is kept only for a typed pre-write business refusal.
    pub(super) fn update_book(
        &self,
        commit: impl FnOnce() -> anyhow::Result<Book>,
    ) -> anyhow::Result<Arc<Book>> {
        let slot = self.snapshot_slot();
        let _exclusive = slot.writer.lock();
        let previous = slot.active.swap(None);
        match commit() {
            Ok(book) => {
                let snapshot = Arc::new(PublishedBook::build(Some(book))?);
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
                }
                // A storage error or corrupt book leaves plugin dispatch closed
                // until a fresh durable load can be validated off-path.
                Err(error)
            }
        }
    }
}
