//! Test-only proof of a per-alias dispatch fence. The production synthetic
//! channel ID and recheck still use a global version; this never changes them.
use parking_lot::{Mutex, MutexGuard};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::bridge::plugin_alias_route_id::AliasGenerationId;

use super::*;

#[derive(Clone)]
struct Authority {
    binding: PluginRouteBinding,
    pin: Lock,
}

fn same_authority(left: &Authority, right: &Authority) -> bool {
    let mut current = right.binding.clone();
    // The prototype uses its own exact alias epoch. Never use this to
    // weaken the existing global generation check in production.
    current.route_version = left.binding.route_version;
    left.pin == right.pin && route_projection::matches_route_authority(current, &left.binding)
}

type Accounts = BTreeMap<String, Authority>;

fn authority_by_alias(book: &Book) -> anyhow::Result<BTreeMap<String, Accounts>> {
    let projected = PublishedBook::build(Some(book.clone()))?;
    projected
        .aliases
        .iter()
        .map(|(alias, candidates)| {
            let accounts = candidates
                .iter()
                .map(|binding| {
                    let row = book
                        .accounts
                        .iter()
                        .find(|row| row.id == binding.account_id)
                        .ok_or(Refusal::Corrupt)?;
                    Ok((
                        binding.account_id.clone(),
                        Authority {
                            binding: binding.clone(),
                            pin: row.source_lock.clone(),
                        },
                    ))
                })
                .collect::<anyhow::Result<Accounts>>()?;
            Ok((alias.clone(), accounts))
        })
        .collect()
}

#[derive(Clone)]
struct AliasView {
    epoch: u64,
    accounts: Accounts,
}

#[derive(Clone)]
struct View {
    durable_book: Vec<u8>,
    highest_epoch: u64,
    aliases: BTreeMap<String, AliasView>,
    fenced: Option<String>,
}

struct Engine {
    boot: Uuid,
    writer: Mutex<()>,
    view: arc_swap::ArcSwapOption<View>,
}

#[derive(Clone)]
struct Plan {
    before: Vec<u8>,
    affected: String,
    after: View,
}

struct Fence<'a> {
    engine: &'a Engine,
    _exclusive: MutexGuard<'a, ()>,
    expected_before: Vec<u8>,
    next: Option<View>,
}

impl Drop for Fence<'_> {
    fn drop(&mut self) {
        // Unknown/failed commit outcome, prepared value accidentally
        // dropped, or worker abort: never restore a potentially stale view.
        if self.next.is_some() {
            self.engine.view.store(None);
        }
    }
}

// A fixture-only proof record: the candidate bytes and alias epochs must
// commit together. Production persistence/layout is not changed here.
const WITNESS_KEY: &str = "test:alias_epoch:witness:v1";

#[derive(Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
struct CommitWitness {
    boot: String,
    epochs: BTreeMap<String, u64>,
    durable_book: Vec<u8>,
}

impl CommitWitness {
    fn matches_book(&self, book: &Book) -> bool {
        serde_json::to_vec(book).is_ok_and(|bytes| bytes == self.durable_book)
    }
}

impl Fence<'_> {
    fn witness(&self) -> anyhow::Result<CommitWitness> {
        let next = self.next.as_ref().ok_or(Refusal::Conflict)?;
        Ok(CommitWitness {
            boot: self.engine.boot.to_string(),
            epochs: next
                .aliases
                .iter()
                .map(|(alias, view)| (alias.clone(), view.epoch))
                .collect(),
            durable_book: next.durable_book.clone(),
        })
    }

    fn commit_fixture(
        &self,
        registry: &Registry<'_>,
        channel_id: String,
        input: RouteChannelInput,
    ) -> anyhow::Result<Arc<Book>> {
        let expected_before = self.expected_before.clone();
        let witness = self.witness()?;
        registry.book_writer().mutate_with_writes(move |prior| {
            let mut book = prior.ok_or(Refusal::Conflict)?;
            anyhow::ensure!(
                serde_json::to_vec(&book)? == expected_before,
                Refusal::Conflict
            );
            let replacement = book.proposed_route_channel(&channel_id, &input)?;
            anyhow::ensure!(
                input.expected_impact_token.as_ref()
                    == Some(&book.review_token(&replacement, true, None)?),
                Refusal::Conflict
            );
            let revision = replacement.revision;
            let old = book
                .routes
                .channels
                .insert(channel_id.clone(), replacement)
                .ok_or(Refusal::Conflict)?;
            book.routes.version = book
                .routes
                .version
                .checked_add(1)
                .ok_or(Refusal::Exhausted)?;
            anyhow::ensure!(witness.matches_book(&book), Refusal::Conflict);
            let history = (
                route_history::key(&book.instance_id, &channel_id, old.revision),
                serde_json::to_value(old)?,
            );
            let audit = route_audit(
                &book.instance_id,
                &channel_id,
                revision,
                ACTOR,
                "test_alias_fence_applied",
                1,
            );
            // Insert the witness last to exercise rollback of the earlier
            // Book/history/audit changes when the witness cannot be inserted.
            Ok((
                book,
                vec![
                    history,
                    audit,
                    (WITNESS_KEY.into(), serde_json::to_value(witness)?),
                ],
            ))
        })
    }

    fn publish_witness(self, book: &Book, durable: &CommitWitness) -> anyhow::Result<()> {
        anyhow::ensure!(self.witness()? == *durable, Refusal::Conflict);
        self.publish(book)
    }

    fn publish(mut self, committed: &Book) -> anyhow::Result<()> {
        let candidate = self.next.as_ref().ok_or(Refusal::Conflict)?;
        anyhow::ensure!(
            candidate.durable_book == serde_json::to_vec(committed)?,
            Refusal::Conflict
        );
        self.engine.view.store(self.next.take().map(Arc::new));
        Ok(())
    }
}

struct Issued {
    id: String,
    chosen: Authority,
}

/// A trusted request has one local, non-reconstructible permit per attempt.
/// Checking a structural ID alone is never an authorization or a retry.
struct AttemptPermit {
    plan: Issued,
    consumed: AtomicBool,
}

impl AttemptPermit {
    fn new(plan: Issued) -> Self {
        Self {
            plan,
            consumed: AtomicBool::new(false),
        }
    }

    fn send_to_probe(
        &self,
        engine: &Engine,
        requested_alias: &str,
        dispatch: impl FnOnce(),
    ) -> bool {
        // Consume before checking the latest generation, so a suspended
        // earlier attempt cannot accept a later generation by retrying.
        if self.consumed.swap(true, Ordering::AcqRel)
            || !engine.accepts(requested_alias, &self.plan)
        {
            return false;
        }
        dispatch();
        true
    }
}

impl Engine {
    fn boot(book: &Book) -> Self {
        let view = View {
            durable_book: serde_json::to_vec(book).unwrap(),
            highest_epoch: 1,
            aliases: authority_by_alias(book)
                .unwrap()
                .into_iter()
                .map(|(alias, accounts)| (alias, AliasView { epoch: 1, accounts }))
                .collect(),
            fenced: None,
        };
        Self {
            boot: Uuid::new_v4(),
            writer: Mutex::new(()),
            view: arc_swap::ArcSwapOption::new(Some(Arc::new(view))),
        }
    }

    fn issue(&self, alias: &str, account: &str) -> Option<Issued> {
        let view = self.view.load_full()?;
        let alias = alias.to_ascii_lowercase();
        if view.fenced.as_deref() == Some(&alias) {
            return None;
        }
        let route = view.aliases.get(&alias)?;
        let chosen = route.accounts.get(account)?.clone();
        let id = AliasGenerationId::new(
            self.boot,
            route.epoch,
            &alias,
            Uuid::parse_str(account).ok()?,
        )?
        .encode();
        Some(Issued { id, chosen })
    }

    fn accepts(&self, requested_alias: &str, plan: &Issued) -> bool {
        let Some(id) = AliasGenerationId::decode(&plan.id) else {
            return false;
        };
        if id.boot() != self.boot
            || id.alias() != requested_alias.to_ascii_lowercase()
            || id.alias() != plan.chosen.binding.public_model.to_ascii_lowercase()
            || id.account().to_string() != plan.chosen.binding.account_id
        {
            return false;
        }
        self.view.load_full().is_some_and(|view| {
            view.fenced.as_deref() != Some(id.alias())
                && view.aliases.get(id.alias()).is_some_and(|route| {
                    route.epoch == id.epoch()
                        && route
                            .accounts
                            .get(&id.account().to_string())
                            .is_some_and(|now| same_authority(&plan.chosen, now))
                })
        })
    }

    fn prepare(&self, before: &Book, proposed: &Book) -> anyhow::Result<Plan> {
        let old = self.view.load_full().ok_or(Refusal::Conflict)?;
        let before_bytes = serde_json::to_vec(before)?;
        anyhow::ensure!(
            old.durable_book == before_bytes
                && old.fenced.is_none()
                && before.instance_id == proposed.instance_id
                && proposed.routes.version
                    == before
                        .routes
                        .version
                        .checked_add(1)
                        .ok_or(Refusal::Exhausted)?,
            Refusal::Conflict
        );
        let proposed_bytes = serde_json::to_vec(proposed)?;
        let proposed = authority_by_alias(proposed)?;
        let touched: Vec<_> = old
            .aliases
            .keys()
            .chain(proposed.keys())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .filter(
                |alias| match (old.aliases.get(*alias), proposed.get(*alias)) {
                    (Some(prior), Some(next)) => {
                        prior.accounts.len() != next.len()
                            || prior.accounts.iter().any(|(id, binding)| {
                                !next
                                    .get(id)
                                    .is_some_and(|candidate| same_authority(binding, candidate))
                            })
                    }
                    _ => true,
                },
            )
            .cloned()
            .collect();
        let [affected] = touched.as_slice() else {
            // This proof admits one changed alias only. Production can't use
            // a guessed subset for multi-alias writes.
            return Err(Refusal::Conflict.into());
        };
        let new_epoch = old.highest_epoch.checked_add(1).ok_or(Refusal::Exhausted)?;
        let after = proposed
            .into_iter()
            .map(|(key, accounts)| {
                let epoch = if &key == affected {
                    new_epoch
                } else {
                    old.aliases[&key].epoch
                };
                (key, AliasView { epoch, accounts })
            })
            .collect();
        Ok(Plan {
            before: before_bytes,
            affected: affected.clone(),
            after: View {
                durable_book: proposed_bytes,
                highest_epoch: new_epoch,
                aliases: after,
                fenced: None,
            },
        })
    }

    fn begin(&self, plan: Plan) -> anyhow::Result<Fence<'_>> {
        let exclusive = self.writer.lock();
        let current = self.view.load_full().ok_or(Refusal::Conflict)?;
        anyhow::ensure!(
            current.durable_book == plan.before && current.fenced.is_none(),
            Refusal::Conflict
        );
        let mut during = (*current).clone();
        during.fenced = Some(plan.affected);
        self.view.store(Some(Arc::new(during)));
        Ok(Fence {
            engine: self,
            _exclusive: exclusive,
            expected_before: plan.before,
            next: Some(plan.after),
        })
    }

    fn unsupported_authority_change(&self) {
        let _exclusive = self.writer.lock();
        self.view.store(None);
    }
}

fn seed_aliases(registry: &Registry<'_>, account: &Account, aliases: &[&str]) {
    stage(registry, &account.id, 0, &["shared"]);
    let rows: Vec<_> = aliases
        .iter()
        .map(|alias| json!({"alias":alias, "model_id":"shared"}))
        .collect();
    change(
        registry,
        &account.id,
        1,
        "approve",
        json!({"model_ids":["shared"],"aliases":rows,"account_id":account.id}),
    )
    .unwrap();
}

fn book(store: &FileStore) -> Book {
    store.get(KEY).unwrap().unwrap()
}

fn toggled_book(before: &Book, id: &str, input: &RouteChannelInput) -> Book {
    let mut after = before.clone();
    let channel = before.proposed_route_channel(id, input).unwrap();
    after.routes.channels.insert(id.to_string(), channel);
    after.routes.version += 1;
    after
}

fn revoke_book(before: &Book, account_id: &str) -> Book {
    let mut result = before.clone();
    let account = result
        .accounts
        .iter_mut()
        .find(|row| row.id == account_id)
        .unwrap();
    account.status = Status::Revoked;
    account.revision = 2;
    result.catalogs.remove(account_id);
    result.routes.validations.remove(account_id);
    if result.routes.published.remove(account_id).is_some() {
        result.routes.version += 1;
    }
    result
}

#[test]
fn per_alias_prototype_preserves_other_alias_generation_across_real_commit() {
    use std::io::Write;

    const A: &str = "alpha:model";
    const B: &str = "beta:model";
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let anchor = enroll(&store);
    let retiring = enroll(&store);
    let later = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    for (account, id, rank, names) in [
        (&anchor, "anchor", 10, [A, B].as_slice()),
        (&retiring, "retiring", 20, [A].as_slice()),
        (&later, "later", 5, [A].as_slice()),
    ] {
        seed_aliases(&registry, account, names);
        configure_channel(
            &registry,
            id,
            0,
            PluginRouteMode::Ordinary,
            vec![route_account(
                &account.id,
                PluginRouteRole::Primary,
                rank,
                1,
                true,
            )],
        )
        .unwrap();
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    }
    let before = book(&store);
    let engine = Engine::boot(&before);
    let alpha_planned = engine.issue(A, &anchor.id).unwrap();
    let beta_planned = engine.issue(B, &anchor.id).unwrap();
    assert_eq!(
        alpha_planned.chosen.binding.model_id,
        beta_planned.chosen.binding.model_id
    );
    assert_eq!(
        AliasGenerationId::decode(&alpha_planned.id)
            .unwrap()
            .epoch(),
        AliasGenerationId::decode(&beta_planned.id).unwrap().epoch()
    );
    assert_ne!(alpha_planned.id, beta_planned.id);
    assert!(engine.accepts("ALPHA:MODEL", &alpha_planned));
    assert!(!engine.accepts(B, &alpha_planned));
    assert!(!engine.accepts(A, &beta_planned));

    let input = |revision| RouteChannelInput {
        expected_revision: revision,
        expected_route_version: Some(before.routes.version),
        expected_impact_token: None,
        name: "Route retiring".into(),
        mode: PluginRouteMode::Ordinary,
        accounts: vec![route_account(
            &retiring.id,
            PluginRouteRole::Primary,
            20,
            1,
            false,
        )],
    };
    let review = registry
        .preview_channel("retiring".into(), input(1))
        .unwrap();
    let confirmed = |revision| {
        let mut draft = input(revision);
        draft.expected_impact_token = review["impact_token"].as_str().map(str::to_owned);
        draft
    };
    let candidate = toggled_book(&before, "retiring", &confirmed(1));
    let mut wrong_epoch = candidate.clone();
    wrong_epoch.routes.version += 1;
    assert!(engine.prepare(&before, &wrong_epoch).is_err());
    let plan = engine.prepare(&before, &candidate).unwrap();
    assert_eq!(plan.affected, A);

    // A real stale SQLite write fails while the prototype scoped view is
    // active; an unconfirmed outcome must never resurrect a previous view.
    let failed = Engine::boot(&before);
    let failed_beta = failed.issue(B, &anchor.id).unwrap();
    let uncertain = failed
        .begin(failed.prepare(&before, &candidate).unwrap())
        .unwrap();
    let rejected = registry.configure_channel("retiring".into(), confirmed(0), ACTOR.into());
    assert!(matches!(
        rejected.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Conflict)
    ));
    drop(uncertain);
    assert!(!failed.accepts(B, &failed_beta));

    let held = engine.begin(plan.clone()).unwrap();
    let count = store.get_calls();
    std::thread::scope(|thread| {
        let reader = thread.spawn(|| {
            for _ in 0..16 {
                assert!(engine.accepts(B, &beta_planned));
                assert!(!engine.accepts(A, &alpha_planned));
                assert!(engine.issue(A, &anchor.id).is_none());
            }
        });
        registry
            .configure_channel("retiring".into(), confirmed(1), ACTOR.into())
            .unwrap();
        reader.join().unwrap();
    });
    let committed = book(&store);
    assert!(engine.accepts(B, &beta_planned));
    assert!(!engine.accepts(A, &alpha_planned));
    // The metric counts one explicit post-commit Book read, never a data-plane
    // store lookup. The unmodified production Registry's writes run separately.
    assert_eq!(store.get_calls(), count + 1);
    held.publish(&committed).unwrap();

    assert!(engine.accepts(B, &beta_planned));
    let next_alpha = engine.issue(A, &anchor.id).unwrap();
    assert!(engine.accepts(A, &next_alpha));
    assert!(!engine.accepts(A, &alpha_planned)); // account still exists
    assert!(!engine.accepts(B, &next_alpha));
    assert!(engine.begin(plan).is_err()); // earlier config cannot reopen fence
    assert!(!Engine::boot(&committed).accepts(B, &beta_planned)); // restart namespace

    // Real single-alias revocation still invalidates the previous alpha
    // generation; keeping the same other candidates isn't a loophole.
    let retiring_later = engine.issue(A, &later.id).unwrap();
    let revoked = revoke_book(&committed, &later.id);
    let held = engine
        .begin(engine.prepare(&committed, &revoked).unwrap())
        .unwrap();
    assert!(engine.accepts(B, &beta_planned));
    assert!(!engine.accepts(A, &retiring_later));
    registry
        .revoke(
            later.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    let durable = book(&store);
    held.publish(&durable).unwrap();
    assert!(!engine.accepts(A, &retiring_later));
    assert!(!engine.accepts(A, &next_alpha));
    assert!(engine.accepts(B, &beta_planned));

    let two_aliases = revoke_book(&durable, &anchor.id);
    assert!(engine.prepare(&durable, &two_aliases).is_err());
    engine.unsupported_authority_change();
    registry
        .revoke(
            anchor.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    assert!(!engine.accepts(B, &beta_planned));

    writeln!(
        std::io::stderr().lock(),
        "per-alias prototype: 16 existing beta rechecks accepted, 16 old alpha rechecks denied during SQLite commit, no request registry reads"
    ).unwrap();
}

#[test]
fn per_alias_prototype_rejects_uncertain_publish() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_runtime(&store, true).unwrap();
    let a = enroll(&store);
    seed_aliases(&registry, &a, &["alpha", "beta"]);
    configure_channel(
        &registry,
        "channel",
        0,
        PluginRouteMode::Ordinary,
        vec![route_account(&a.id, PluginRouteRole::Primary, 1, 1, true)],
    )
    .unwrap();
    validate_catalog(&registry, &a.id, 2);
    change(&registry, &a.id, 2, "publish", json!({})).unwrap();
    let before = book(&store);
    let engine = Engine::boot(&before);
    let good = engine.issue("beta", &a.id).unwrap();
    let mut candidate = before.clone();
    if let CatalogReview::Approved { aliases, .. } =
        &mut candidate.catalogs.get_mut(&a.id).unwrap().review
    {
        aliases.retain(|alias| alias.alias != "alpha");
    }
    let published = candidate.routes.published.get_mut(&a.id).unwrap();
    published.aliases.retain(|alias| alias.alias != "alpha");
    candidate.routes.version += 1;
    let held = engine
        .begin(engine.prepare(&before, &candidate).unwrap())
        .unwrap();
    assert!(engine.accepts("beta", &good));
    assert!(held.publish(&before).is_err());
    assert!(!engine.accepts("beta", &good)); // wrong postcondition, no old fallback
}

#[test]
fn authority_recheck_uses_committed_alias_witness_before_one_test_dispatch() {
    use std::io::Write;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;

    const A: &str = "alpha:durable";
    const B: &str = "beta:durable";
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_runtime(&store, true).unwrap();
    let anchor = enroll(&store);
    let retiring = enroll(&store);
    for (account, id, aliases) in [
        (&anchor, "anchor", [A, B].as_slice()),
        (&retiring, "switch", [A].as_slice()),
    ] {
        seed_aliases(&registry, account, aliases);
        configure_channel(
            &registry,
            id,
            0,
            PluginRouteMode::Ordinary,
            vec![route_account(
                &account.id,
                PluginRouteRole::Primary,
                10,
                1,
                true,
            )],
        )
        .unwrap();
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    }
    let before = book(&store);
    let input = |impact_token| RouteChannelInput {
        expected_revision: 1,
        expected_route_version: Some(before.routes.version),
        expected_impact_token: impact_token,
        name: "Route switch".into(),
        mode: PluginRouteMode::Ordinary,
        accounts: vec![route_account(
            &retiring.id,
            PluginRouteRole::Primary,
            10,
            1,
            false,
        )],
    };
    let review = registry
        .preview_channel("switch".into(), input(None))
        .unwrap();
    let token = review["impact_token"].as_str().unwrap();
    let candidate = toggled_book(&before, "switch", &input(Some(token.into())));

    let failed = Engine::boot(&before);
    let held = failed
        .begin(failed.prepare(&before, &candidate).unwrap())
        .unwrap();
    let saved_history = route_history::key(&before.instance_id, "switch", 1);
    let audit_prefix = format!(
        "{ROUTE_AUDIT}:{}:switch:2:test_alias_fence_applied:",
        before.instance_id
    );
    store.put(WITNESS_KEY, &"duplicate").unwrap();
    assert!(held
        .commit_fixture(&registry, "switch".into(), input(Some(token.into())))
        .is_err());
    drop(held);
    assert!(failed.issue(B, &anchor.id).is_none());
    assert_eq!(
        serde_json::to_vec(&book(&store)).unwrap(),
        serde_json::to_vec(&before).unwrap()
    );
    assert!(store.get::<RouteChannel>(&saved_history).unwrap().is_none());
    assert_eq!(store.count_prefix(&audit_prefix).unwrap(), 0);
    store.delete(WITNESS_KEY).unwrap();
    registry.warm_route_snapshot().unwrap();

    let engine = Engine::boot(&before);
    let unaffected = AttemptPermit::new(engine.issue(B, &anchor.id).unwrap());
    let affected = AttemptPermit::new(engine.issue(A, &anchor.id).unwrap());
    let mut forged = engine.issue(A, &retiring.id).unwrap();
    let visible_other =
        AliasGenerationId::decode(&engine.issue(A, &anchor.id).unwrap().id).unwrap();
    forged.id = visible_other.encode();
    assert!(!engine.accepts(A, &forged)); // ID for another real candidate isn't proof
    let mut wrong_model = engine.issue(B, &anchor.id).unwrap();
    wrong_model.chosen.binding.model_id = "not-the-planned-upstream-model".into();
    assert!(!engine.accepts(B, &wrong_model));
    let held = engine
        .begin(engine.prepare(&before, &candidate).unwrap())
        .unwrap();
    let committed = held
        .commit_fixture(&registry, "switch".into(), input(Some(token.into())))
        .unwrap();
    let witness: CommitWitness = store.get(WITNESS_KEY).unwrap().unwrap();
    assert!(witness.matches_book(&committed));
    assert_eq!(store.count_prefix(&audit_prefix).unwrap(), 1);
    assert!(store.get::<RouteChannel>(&saved_history).unwrap().is_some());

    let transport = AtomicUsize::new(0);
    assert!(!affected.send_to_probe(&engine, A, || {
        transport.fetch_add(1, Ordering::Relaxed);
    }));
    held.publish_witness(&committed, &witness).unwrap();
    assert!(engine.issue(A, &anchor.id).is_some()); // still a candidate, old intent still denied
    assert!(!engine.accepts(A, &affected.plan));
    assert!(!affected.send_to_probe(&engine, A, || {
        transport.fetch_add(1, Ordering::Relaxed);
    }));
    let count = store.get_calls();
    let go = Barrier::new(2);
    std::thread::scope(|scope| {
        let dispatch = || {
            go.wait();
            unaffected.send_to_probe(&engine, B, || {
                transport.fetch_add(1, Ordering::Relaxed);
            })
        };
        let first = scope.spawn(dispatch);
        let second = scope.spawn(dispatch);
        assert_ne!(first.join().unwrap(), second.join().unwrap());
    });
    assert_eq!(transport.load(Ordering::Relaxed), 1);
    assert_eq!(store.get_calls(), count);

    // A real existing rollback is *not* a writer participating in this
    // proposed witness protocol. Keep closed; the previous witness cannot be
    // rehydrated against a later committed Book even with restored settings.
    let rollback = json!({
        "target_revision": 1, "expected_revision": 2,
        "expected_route_version": committed.routes.version
    });
    let review = registry
        .preview_rollback(
            "switch".into(),
            serde_json::from_value(rollback.clone()).unwrap(),
        )
        .unwrap();
    let mut confirmed = rollback;
    confirmed["expected_impact_token"] = review["impact_token"].clone();
    engine.unsupported_authority_change();
    registry
        .rollback_channel(
            "switch".into(),
            serde_json::from_value(confirmed).unwrap(),
            ACTOR.into(),
        )
        .unwrap();
    assert!(!witness.matches_book(&book(&store)));
    assert!(engine.issue(B, &anchor.id).is_none());

    writeln!(
        std::io::stderr().lock(),
        "alias pre-dispatch proof: atomic witness+history+audit, failed insert rolls back all, concurrent replay hits synthetic transport once, no request storage reads"
    ).unwrap();
}
