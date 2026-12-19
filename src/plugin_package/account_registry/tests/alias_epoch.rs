//! Test-only proof of a per-alias dispatch fence. The production synthetic
//! channel ID and recheck still use a global version; this never changes them.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use parking_lot::{Mutex, MutexGuard};
use std::sync::Arc;

use super::*;

#[derive(Debug, PartialEq, Eq)]
struct AliasId {
    boot: Uuid,
    alias: String,
    epoch: u64,
    account: Uuid,
}

impl AliasId {
    fn parse(raw: &str) -> Option<Self> {
        let mut parts = raw.split(':');
        if parts.next()? != "pr2" {
            return None;
        }
        let boot = parts.next()?;
        let epoch = parts.next()?;
        let alias = parts.next()?;
        let account = parts.next()?;
        if parts.next().is_some() || !canonical_uuid(boot) || !canonical_uuid(account) {
            return None;
        }
        // Catalog aliases are bounded at 128 bytes. Cap the input before
        // decode, reject alternate encodings and require canonical casing.
        if alias.len() > MAX_MODEL_ID_BYTES.div_ceil(3) * 4 {
            return None;
        }
        let decoded = String::from_utf8(URL_SAFE_NO_PAD.decode(alias).ok()?).ok()?;
        if URL_SAFE_NO_PAD.encode(&decoded) != alias
            || decoded.is_empty()
            || decoded.len() > MAX_MODEL_ID_BYTES
            || decoded.trim() != decoded
            || decoded.chars().any(char::is_control)
            || decoded.to_ascii_lowercase() != decoded
        {
            return None;
        }
        let parsed_epoch: u64 = epoch.parse().ok()?;
        if parsed_epoch == 0 || parsed_epoch.to_string() != epoch {
            return None;
        }
        Some(Self {
            boot: Uuid::parse_str(boot).ok()?,
            alias: decoded,
            epoch: parsed_epoch,
            account: Uuid::parse_str(account).ok()?,
        })
    }

    fn encode(&self) -> String {
        format!(
            "pr2:{}:{}:{}:{}",
            self.boot,
            self.epoch,
            URL_SAFE_NO_PAD.encode(&self.alias),
            self.account
        )
    }
}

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

impl Fence<'_> {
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
        let id = AliasId {
            boot: self.boot,
            alias,
            epoch: route.epoch,
            account: Uuid::parse_str(account).ok()?,
        }
        .encode();
        Some(Issued { id, chosen })
    }

    fn accepts(&self, requested_alias: &str, plan: &Issued) -> bool {
        let Some(id) = AliasId::parse(&plan.id) else {
            return false;
        };
        if id.boot != self.boot || id.alias != requested_alias.to_ascii_lowercase() {
            return false;
        }
        self.view.load_full().is_some_and(|view| {
            view.fenced.as_deref() != Some(id.alias.as_str())
                && view.aliases.get(&id.alias).is_some_and(|route| {
                    route.epoch == id.epoch
                        && route
                            .accounts
                            .get(&id.account.to_string())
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
        AliasId::parse(&alpha_planned.id).unwrap().epoch,
        AliasId::parse(&beta_planned.id).unwrap().epoch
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
fn per_alias_prototype_rejects_noncanonical_id_and_uncertain_publish() {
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
    let mut noncanonical = AliasId::parse(&good.id).unwrap();
    noncanonical.alias = "BETA".into();
    assert!(AliasId::parse(&noncanonical.encode()).is_none());
    noncanonical.alias = "beta".into();
    noncanonical.epoch = 0;
    assert!(AliasId::parse(&noncanonical.encode()).is_none());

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
