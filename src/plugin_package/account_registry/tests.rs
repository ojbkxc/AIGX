use super::*;
use crate::bridge::plugin::{PluginRouteMode, PluginRouteRole};
use serde_json::Value;
use std::{sync::Barrier, thread};

const ACTOR: &str = "fixture-admin";
const PLUGIN_ID: &str = "fixture";
const PLUGIN_VERSION: &str = "1.0.0";

fn lock_json() -> Value {
    json!({
        "id": PLUGIN_ID, "version": PLUGIN_VERSION, "target": "wasm32-unknown-unknown",
        "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 1,
    })
}

fn enroll(store: &FileStore) -> Account {
    let lock = lock_json();
    // Source verification is exercised separately. Seed its recorded output.
    store
        .put(
            "plugin_source_locks:v1",
            &json!({"schema": 1, "entries": [lock]}),
        )
        .unwrap();
    Registry::new(store)
        .unwrap()
        .create(serde_json::from_value(lock).unwrap(), ACTOR.into())
        .unwrap()
}

fn stage(registry: &Registry<'_>, id: &str, revision: u16, models: &[&str]) -> Catalog {
    registry
        .stage_catalog(
            id.into(),
            CatalogInput {
                expected_account_revision: 1,
                expected_catalog_revision: revision,
                model_ids: models.iter().map(|id| (*id).to_owned()).collect(),
            },
            ACTOR.into(),
        )
        .unwrap()
}

fn change(
    registry: &Registry<'_>,
    id: &str,
    revision: u16,
    action: &str,
    extra: Value,
) -> anyhow::Result<Catalog> {
    let mut body = json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": revision,
        "action": action,
    });
    if let Some(extra) = extra.as_object() {
        for (key, value) in extra {
            body[key] = value.clone();
        }
    }
    registry.change_catalog(id.into(), serde_json::from_value(body)?, ACTOR.into())
}

fn identities(models: &[&str]) -> Value {
    Value::Array(
        models
            .iter()
            .map(|model| json!({"alias": model, "model_id": model}))
            .collect(),
    )
}

fn approve(
    registry: &Registry<'_>,
    id: &str,
    revision: u16,
    models: &[&str],
) -> anyhow::Result<Catalog> {
    let aliases = identities(models);
    change(
        registry,
        id,
        revision,
        "approve",
        json!({"model_ids": models, "aliases": aliases, "account_id": id}),
    )
}

fn sync_ok(models: &[&str]) -> SyncOutcome {
    SyncOutcome::Synced {
        model_ids: models.iter().map(|model| (*model).to_owned()).collect(),
    }
}

fn sync_err(code: &str) -> SyncOutcome {
    SyncOutcome::Failed {
        error_code: code.to_owned(),
    }
}

fn sync(
    registry: &Registry<'_>,
    account: &Account,
    revision: u16,
    outcome: SyncOutcome,
) -> anyhow::Result<Catalog> {
    let input: SyncInput = serde_json::from_value(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": revision,
    }))?;
    let target = registry.catalog_sync_target(&account.id, &input)?;
    registry.sync_catalog(account.id.clone(), input, target, outcome, ACTOR.into())
}

#[test]
fn approval_requires_explicit_models_aliases_and_account_binding() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let other = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    stage(&registry, &account.id, 0, &["Shared", "A-only"]);

    for body in [
        json!({"model_ids": ["Shared"], "aliases": identities(&["Shared"])}),
        json!({"model_ids": ["Shared"], "account_id": account.id}),
        json!({"model_ids": ["Shared"], "aliases": identities(&["Shared"]), "account_id": other.id}),
        json!({
            "model_ids": ["Shared"],
            "aliases": [{"alias": "public", "model_id": "Missing"}],
            "account_id": account.id,
        }),
        json!({
            "model_ids": ["Shared"],
            "aliases": [
                {"alias": "public", "model_id": "Shared"},
                {"alias": "PUBLIC", "model_id": "Shared"},
            ],
            "account_id": account.id,
        }),
        json!({"model_ids": [], "aliases": [], "account_id": account.id}),
    ] {
        let result = change(&registry, &account.id, 1, "approve", body);
        assert!(matches!(
            result,
            Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
        ));
    }

    let approved = change(
        &registry,
        &account.id,
        1,
        "approve",
        json!({
            "model_ids": ["Shared", "A-only"],
            "aliases": [
                {"alias": "shared-public", "model_id": "Shared"},
                {"alias": "A-only", "model_id": "A-only"},
            ],
            "account_id": account.id,
        }),
    )
    .unwrap();
    assert_eq!(approved.state, "approved");
    assert_eq!(approved.catalog_revision, 2);
    assert_eq!(approved.approved_model_ids, ["Shared", "A-only"]);
    assert_eq!(approved.approved_aliases.len(), 2);
    assert_eq!(approved.approved_aliases[0].alias, "shared-public");
    assert!(!approved.published && !approved.customer_visible && !approved.route_eligible);
    assert_eq!(approved.publication_blockers, PUBLICATION_BLOCKERS);
    assert_eq!(
        approved.route_preflight,
        vec![
            ModelRoutePreflight {
                model_id: "Shared".into(),
                route_eligible: false,
                reason: "publication_blocked",
            },
            ModelRoutePreflight {
                model_id: "A-only".into(),
                route_eligible: false,
                reason: "publication_blocked",
            },
        ]
    );
    let key = format!("{AUDIT}:{}:{}:1:catalog", account.instance_id, account.id);
    let approval: Value = store.get(&format!("{key}:2")).unwrap().unwrap();
    assert_eq!(approval["action"], "catalog_approved");
    assert_eq!(approval["actor_id"], ACTOR);
    assert_eq!(approval["model_count"], 2);
}

#[test]
fn publication_stays_blocked_until_runner_validation_and_authority_are_ready() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    stage(&registry, &a.id, 0, &["Shared", "A-only"]);
    stage(&registry, &b.id, 0, &["Shared"]);
    for account in [&a, &b] {
        let result = change(&registry, &account.id, 1, "publish", json!({}));
        assert!(matches!(
            result,
            Err(error)
                if matches!(
                    error.downcast_ref::<Refusal>(),
                    Some(Refusal::PublicationBlocked(blockers)) if blockers.as_slice() == ["model_not_approved"]
                )
        ));
    }
    let approved = change(
        &registry,
        &a.id,
        1,
        "approve",
        json!({
            "model_ids": ["Shared", "A-only"],
            "aliases": [
                {"alias": "shared-public", "model_id": "Shared"},
                {"alias": "A-only", "model_id": "A-only"},
            ],
            "account_id": a.id,
        }),
    )
    .unwrap();
    assert_eq!(approved.catalog_revision, 2);
    assert_eq!(approved.approved_model_ids, ["Shared", "A-only"]);
    let other = approve(&registry, &b.id, 1, &["Shared"]).unwrap();
    assert_eq!(other.catalog_revision, 2);
    assert_eq!(other.approved_model_ids, ["Shared"]);

    // No runner, validation or shared routing authority is wired yet, so
    // publication is refused without faking a published snapshot.
    let blocked = change(&registry, &a.id, 2, "publish", json!({})).unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers == &PUBLICATION_BLOCKERS.to_vec()
    ));
    let unchanged = registry.catalog(&a.id).unwrap();
    assert_eq!(unchanged.catalog_revision, 2);
    assert_eq!(unchanged.state, "approved");
    assert_eq!(unchanged.route_version, 0);
    assert_eq!(unchanged.publication_blockers, PUBLICATION_BLOCKERS);
    assert!(!unchanged.published && !unchanged.customer_visible && !unchanged.route_eligible);
    assert!(unchanged.published_models.is_empty());
    assert!(unchanged
        .route_preflight
        .iter()
        .all(|row| !row.route_eligible && row.reason == "publication_blocked"));

    // Account B has its own approval, no publication, and cannot borrow A's
    // aliases, models or blockers.
    let preview_b = registry.catalog(&b.id).unwrap();
    assert!(!preview_b.published && !preview_b.route_eligible);
    assert!(preview_b.published_models.is_empty());
    assert_eq!(preview_b.publication_blockers, PUBLICATION_BLOCKERS);
    assert_eq!(
        preview_b.route_preflight,
        vec![ModelRoutePreflight {
            model_id: "Shared".into(),
            route_eligible: false,
            reason: "publication_blocked",
        }]
    );

    // Unpublishing without a publication is a no-op; revoking only affects A.
    let noop = change(&registry, &a.id, 2, "unpublish", json!({})).unwrap();
    assert_eq!(noop.catalog_revision, 2);
    assert_eq!(noop.route_version, 0);
    let withdrawn = change(&registry, &a.id, 2, "revoke", json!({})).unwrap();
    assert_eq!(withdrawn.state, "revoked");
    assert_eq!(withdrawn.catalog_revision, 3);
    assert_eq!(withdrawn.route_version, 0);
    assert!(!withdrawn.published && withdrawn.approved_model_ids.is_empty());
    assert!(withdrawn
        .route_preflight
        .iter()
        .all(|row| !row.route_eligible && row.reason == "review_revoked"));
    let still_approved = registry.catalog(&b.id).unwrap();
    assert_eq!(still_approved.state, "approved");
    assert_eq!(still_approved.catalog_revision, 2);
    let book = store.get::<Book>(KEY).unwrap().unwrap();
    assert!(book.routes.published.is_empty());
    assert_eq!(book.routes.version, 0);
}

#[test]
fn sync_failure_keeps_last_success_draft_stale_and_blocks_publication() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::new(&store).unwrap();

    let failed = sync(&registry, &account, 0, sync_err("upstream_unreachable")).unwrap();
    assert_eq!(failed.catalog_revision, 1);
    assert_eq!(failed.origin, "plugin_sync");
    assert_eq!(failed.sync_state, "stale");
    assert_eq!(failed.sync_error.as_deref(), Some("upstream_unreachable"));
    assert!(failed.model_ids.is_empty());
    assert_eq!(failed.state, "draft");

    let synced = sync(&registry, &account, 1, sync_ok(&["Model-1", "Model-2"])).unwrap();
    assert_eq!(synced.catalog_revision, 2);
    assert_eq!(synced.sync_state, "fresh");
    assert!(synced.sync_error.is_none());
    assert_eq!(synced.model_ids, ["Model-1", "Model-2"]);
    assert_eq!(synced.state, "draft");

    let same = sync(&registry, &account, 2, sync_ok(&["Model-1", "Model-2"])).unwrap();
    assert_eq!(same.catalog_revision, 2);

    let approved = change(
        &registry,
        &account.id,
        2,
        "approve",
        json!({
            "model_ids": ["Model-1", "Model-2"],
            "aliases": [
                {"alias": "Model-1", "model_id": "Model-1"},
                {"alias": "Model-2", "model_id": "Model-2"},
            ],
            "account_id": account.id,
        }),
    )
    .unwrap();
    assert_eq!(approved.catalog_revision, 3);

    // A later sync failure keeps the last successful draft and approval, marks
    // it stale, and blocks a new publication.
    let stale = sync(&registry, &account, 3, sync_err("timeout")).unwrap();
    assert_eq!(stale.catalog_revision, 4);
    assert_eq!(stale.sync_state, "stale");
    assert_eq!(stale.sync_error.as_deref(), Some("timeout"));
    assert_eq!(stale.model_ids, ["Model-1", "Model-2"]);
    assert_eq!(stale.state, "approved");
    assert_eq!(stale.publication_blockers, ["catalog_stale"]);
    let blocked = change(&registry, &account.id, 4, "publish", json!({})).unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers.as_slice() == ["catalog_stale"]
    ));
    let unchanged = registry.catalog(&account.id).unwrap();
    assert_eq!(unchanged.catalog_revision, 4);
    assert!(!unchanged.published);
    assert_eq!(unchanged.route_version, 0);

    // A fresh successful sync with the same models preserves the existing
    // approval; publication remains truthfully blocked while runner,
    // validation and shared authority are unavailable.
    let refreshed = sync(&registry, &account, 4, sync_ok(&["Model-1", "Model-2"])).unwrap();
    assert_eq!(refreshed.catalog_revision, 5);
    assert_eq!(refreshed.sync_state, "fresh");
    assert_eq!(refreshed.state, "approved");
    assert_eq!(refreshed.publication_blockers, PUBLICATION_BLOCKERS);
    let still_blocked = change(&registry, &account.id, 5, "publish", json!({})).unwrap_err();
    assert!(matches!(
        still_blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers == &PUBLICATION_BLOCKERS.to_vec()
    ));
    let unchanged = registry.catalog(&account.id).unwrap();
    assert_eq!(unchanged.catalog_revision, 5);
    assert!(!unchanged.published && !unchanged.route_eligible);
    assert!(unchanged.published_models.is_empty());
    assert_eq!(unchanged.route_version, 0);
    assert!(unchanged
        .route_preflight
        .iter()
        .all(|row| !row.route_eligible && row.reason == "publication_blocked"));

    // A successful sync with a different model list resets the approval to a
    // private draft.
    let changed = sync(&registry, &account, 5, sync_ok(&["Model-1", "Model-3"])).unwrap();
    assert_eq!(changed.catalog_revision, 6);
    assert_eq!(changed.state, "draft");
    assert!(!changed.published);
    assert!(changed.published_models.is_empty());
    assert_eq!(
        changed.route_preflight,
        vec![
            ModelRoutePreflight {
                model_id: "Model-1".into(),
                route_eligible: false,
                reason: "model_not_approved",
            },
            ModelRoutePreflight {
                model_id: "Model-3".into(),
                route_eligible: false,
                reason: "model_not_approved",
            },
        ]
    );

    // Source-lock, account binding, revision and input validation. Callers
    // cannot supply plugin identity, account id or outcome over HTTP.
    assert!(serde_json::from_value::<SyncInput>(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": 6,
        "plugin_id": PLUGIN_ID,
        "plugin_version": PLUGIN_VERSION,
        "account_id": account.id,
        "outcome": {"state": "synced", "model_ids": ["Model-1"]},
    }))
    .is_err());
    let input: SyncInput = serde_json::from_value(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": 6,
    }))
    .unwrap();
    let target = registry.catalog_sync_target(&account.id, &input).unwrap();
    assert_eq!(target.source_lock, account.source_lock);
    let mut wrong_target = target.clone();
    let mut wrong_lock = lock_json();
    wrong_lock["version"] = json!("2.0.0");
    wrong_target.source_lock = serde_json::from_value(wrong_lock).unwrap();
    let wrong_version = registry.sync_catalog(
        account.id.clone(),
        input.clone(),
        wrong_target,
        sync_ok(&["Model-1"]),
        ACTOR.into(),
    );
    assert!(matches!(
        wrong_version,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let wrong_account = registry.sync_catalog(
        "00000000-0000-4000-8000-000000000099".into(),
        input.clone(),
        target.clone(),
        sync_ok(&["Model-1"]),
        ACTOR.into(),
    );
    assert!(matches!(
        wrong_account,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::NotFound))
    ));
    assert!(matches!(
        registry.catalog_sync_target("not-a-uuid", &input),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
    let stale_revision = sync(&registry, &account, 5, sync_ok(&["Model-1"]));
    assert!(matches!(
        stale_revision,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let bad_error = sync(&registry, &account, 6, sync_err("Bad Code!"));
    assert!(matches!(
        bad_error,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
    let bad_models = sync(&registry, &account, 6, sync_ok(&["ok", "ok"]));
    assert!(matches!(
        bad_models,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
}

#[test]
fn account_revocation_clears_staged_catalog_and_rejects_late_sync() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    sync(&registry, &account, 0, sync_ok(&["Model"])).unwrap();
    approve(&registry, &account.id, 1, &["Model"]).unwrap();
    let blocked = change(&registry, &account.id, 2, "publish", json!({})).unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers == &PUBLICATION_BLOCKERS.to_vec()
    ));

    let revoke = |expected_revision| {
        registry.revoke(
            account.id.clone(),
            RevokeInput { expected_revision },
            ACTOR.into(),
        )
    };
    assert!(matches!(
        revoke(2),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let tombstone = revoke(1).unwrap();
    assert_eq!(tombstone.status, Status::Revoked);
    assert_eq!(tombstone.revision, 2);

    let book = store.get::<Book>(KEY).unwrap().unwrap();
    assert!(book.routes.published.is_empty());
    assert_eq!(book.routes.version, 0);
    assert!(book.catalogs.is_empty());
    let late = sync(&registry, &account, 3, sync_ok(&["Model"]));
    assert!(matches!(
        late,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    assert!(matches!(
        registry.catalog(&account.id),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
}

#[test]
fn concurrent_review_writers_use_the_same_catalog_revision() {
    let dir = tempfile::tempdir().unwrap();
    let first = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&first);
    stage(&Registry::new(&first).unwrap(), &a.id, 0, &["A", "B"]);
    let second = FileStore::open(dir.path().to_owned()).unwrap();
    let ready = Barrier::new(2);
    let id = a.id.as_str();
    let attempt = |store: &FileStore, model| {
        ready.wait();
        approve(&Registry::new(store).unwrap(), id, 1, &[model])
    };
    let (left, right) = thread::scope(|scope| {
        let left = scope.spawn(|| attempt(&first, "A"));
        let right = attempt(&second, "B");
        (left.join().unwrap(), right)
    });
    let (winner, stale) = match (left, right) {
        (Ok(winner), Err(stale)) | (Err(stale), Ok(winner)) => (winner, stale),
        _ => panic!("exactly one review must commit"),
    };
    assert!(matches!(
        stale.downcast_ref::<Refusal>(),
        Some(Refusal::Conflict)
    ));
    let current = Registry::new(&second).unwrap().catalog(id).unwrap();
    assert_eq!(current.catalog_revision, 2);
    assert_eq!(current.approved_model_ids, winner.approved_model_ids);
    assert_eq!(current.approved_aliases, winner.approved_aliases);
}

fn route_account(
    account_id: &str,
    role: PluginRouteRole,
    priority: i64,
    weight: u32,
    available: bool,
) -> RouteChannelAccount {
    RouteChannelAccount {
        account_id: account_id.to_string(),
        role,
        priority,
        weight,
        available,
    }
}

fn configure_channel(
    registry: &Registry<'_>,
    channel_id: &str,
    expected_revision: u64,
    mode: PluginRouteMode,
    accounts: Vec<RouteChannelAccount>,
) -> anyhow::Result<RouteNetworkView> {
    registry.configure_channel(
        channel_id.to_string(),
        RouteChannelInput {
            expected_revision,
            expected_route_version: None,
            expected_impact_token: None,
            name: format!("Route {channel_id}"),
            mode,
            accounts,
        },
        ACTOR.into(),
    )
}

fn validate_catalog(registry: &Registry<'_>, account_id: &str, revision: u16) -> Catalog {
    let input = ValidationInput {
        expected_account_revision: 1,
        expected_catalog_revision: revision,
    };
    let target = registry.validation_target(account_id, &input).unwrap();
    assert_eq!(target.account_id, account_id);
    assert_eq!(target.plugin_id, PLUGIN_ID);
    assert_eq!(target.plugin_version, PLUGIN_VERSION);
    assert_eq!(target.target, "wasm32-unknown-unknown");
    assert_eq!(target.catalog_revision, revision);
    assert_eq!(target.model_ids, vec!["shared".to_string()]);
    registry
        .record_validation(account_id.to_string(), input, ACTOR.into())
        .unwrap()
}

fn shared_approval(registry: &Registry<'_>, id: &str, revision: u16) -> Catalog {
    change(
        registry,
        id,
        revision,
        "approve",
        json!({
            "model_ids": ["shared"],
            "aliases": [{"alias": "shared-public", "model_id": "shared"}],
            "account_id": id,
        }),
    )
    .unwrap()
}

#[test]
fn published_routes_bind_exact_account_model_plugin_and_route_version() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    stage(&registry, &a.id, 0, &["shared"]);
    stage(&registry, &b.id, 0, &["shared"]);
    shared_approval(&registry, &a.id, 1);
    shared_approval(&registry, &b.id, 1);

    // Runtime transport and isolated validation are separate prerequisites.
    let blocked = change(&registry, &a.id, 2, "publish", json!({})).unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers))
            if blockers == &["validation_missing", "shared_authority_unavailable"]
    ));
    configure_channel(
        &registry,
        "route-main",
        0,
        PluginRouteMode::Ordinary,
        vec![
            route_account(&a.id, PluginRouteRole::Primary, 10, 2, true),
            route_account(&b.id, PluginRouteRole::Backup, 1, 1, true),
        ],
    )
    .unwrap();
    let need_validation = change(&registry, &a.id, 2, "publish", json!({})).unwrap_err();
    assert!(matches!(
        need_validation.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers == &["validation_missing"]
    ));
    validate_catalog(&registry, &a.id, 2);
    validate_catalog(&registry, &b.id, 2);

    // Without a runner, validation and channel configuration still cannot fake
    // a publication.
    let no_runner = Registry::new(&store).unwrap();
    assert_eq!(
        no_runner.catalog(&a.id).unwrap().publication_blockers,
        ["runner_unavailable"]
    );

    let published_a = change(&registry, &a.id, 2, "publish", json!({})).unwrap();
    assert!(published_a.published && published_a.route_eligible && published_a.customer_visible);
    assert_eq!(published_a.catalog_revision, 3);
    assert_eq!(published_a.route_version, 2);
    assert!(published_a.publication_blockers.is_empty());
    assert_eq!(
        published_a.route_preflight,
        vec![ModelRoutePreflight {
            model_id: "shared".into(),
            route_eligible: true,
            reason: "eligible",
        }]
    );
    assert_eq!(published_a.published_models.len(), 1);
    assert_eq!(
        published_a.published_models[0].public_model,
        "shared-public"
    );

    let published_b = change(&registry, &b.id, 2, "publish", json!({})).unwrap();
    assert_eq!(published_b.route_version, 3);
    assert!(published_b.route_eligible);

    let bindings = registry.eligible_bindings().unwrap();
    assert_eq!(bindings.len(), 2);
    let primary = &bindings[0];
    assert_eq!(primary.account_id, a.id);
    assert_eq!(primary.public_model, "shared-public");
    assert_eq!(primary.model_id, "shared");
    assert_eq!(primary.plugin_id, PLUGIN_ID);
    assert_eq!(primary.plugin_version, PLUGIN_VERSION);
    assert_eq!(primary.target, "wasm32-unknown-unknown");
    assert_eq!(primary.catalog_revision, 3);
    assert_eq!(primary.route_version, 3);
    assert_eq!(primary.channel_id, "route-main");
    assert_eq!(primary.channel_name, "Route route-main");
    assert_eq!(primary.mode, PluginRouteMode::Ordinary);
    assert_eq!(primary.role, PluginRouteRole::Primary);
    assert_eq!(primary.priority, 10);
    assert_eq!(primary.weight, 2);
    assert_eq!(bindings[1].account_id, b.id);
    assert_eq!(bindings[1].role, PluginRouteRole::Backup);
    assert_eq!(
        registry
            .published_bindings_for("SHARED-PUBLIC")
            .unwrap()
            .len(),
        2
    );
    assert_eq!(registry.published_bindings_for("other").unwrap().len(), 0);

    let plan = registry.route_dispatch_plan(Some("shared-public")).unwrap();
    assert_eq!(plan.route_version, 3);
    assert_eq!(plan.candidates.len(), 2);
    assert!(plan.candidates.iter().all(|candidate| candidate.eligible));
    assert_eq!(plan.candidates[0].role, Some("primary"));
    assert_eq!(plan.candidates[1].role, Some("backup"));
    let network = registry.route_network().unwrap();
    assert_eq!(network.channels.len(), 1);
    assert_eq!(network.channels[0].accounts.len(), 2);
    assert_eq!(network.channels[0].accounts[0].reason, None);
    assert_eq!(network.models.len(), 1);
    assert_eq!(network.models[0].candidates.len(), 2);

    // Disabling an account immediately excludes it and invalidates old route
    // version bindings before any new dispatch.
    configure_channel(
        &registry,
        "route-main",
        1,
        PluginRouteMode::Ordinary,
        vec![
            route_account(&a.id, PluginRouteRole::Primary, 10, 2, false),
            route_account(&b.id, PluginRouteRole::Backup, 1, 1, true),
        ],
    )
    .unwrap();
    let bindings = registry.eligible_bindings().unwrap();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0].account_id, b.id);
    assert_eq!(bindings[0].route_version, 4);
    assert_eq!(
        registry.recheck_binding(primary).unwrap_err(),
        "route_version_changed"
    );
    assert!(registry.recheck_binding(&bindings[0]).is_ok());
    let network = registry.route_network().unwrap();
    let candidates = &network.models[0].candidates;
    let disabled = candidates
        .iter()
        .find(|candidate| candidate.account_id == a.id)
        .unwrap();
    assert!(!disabled.eligible);
    assert_eq!(disabled.reason, "channel_account_disabled");
    let backup = candidates
        .iter()
        .find(|candidate| candidate.account_id == b.id)
        .unwrap();
    assert!(backup.eligible);
    assert_eq!(backup.reason, "eligible");

    // Unpublish excludes the account immediately; republish binds a new route
    // version, and revoke leaves an evidence-backed exclusion reason.
    let unpublished = change(&registry, &b.id, 3, "unpublish", json!({})).unwrap();
    assert_eq!(unpublished.route_version, 5);
    assert!(!unpublished.published && !unpublished.route_eligible);
    assert!(registry.eligible_bindings().unwrap().is_empty());
    let network = registry.route_network().unwrap();
    assert!(network
        .models
        .iter()
        .flat_map(|model| model.candidates.iter())
        .find(|candidate| candidate.account_id == b.id)
        .is_some_and(|candidate| !candidate.eligible && candidate.reason == "publication_blocked"));
    let republished = change(&registry, &b.id, 4, "publish", json!({})).unwrap();
    assert_eq!(republished.route_version, 6);
    assert!(republished.route_eligible);
    let before_revoke = registry.eligible_bindings().unwrap();
    assert_eq!(before_revoke.len(), 1);
    assert_eq!(before_revoke[0].account_id, b.id);
    assert_eq!(before_revoke[0].route_version, 6);

    registry
        .revoke(
            a.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    let network = registry.route_network().unwrap();
    let revoked = network.channels[0]
        .accounts
        .iter()
        .find(|account| account.account_id == a.id)
        .unwrap();
    assert_eq!(revoked.account_status, "revoked");
    assert_eq!(revoked.reason, Some("account_revoked"));
    let bindings = registry.eligible_bindings().unwrap();
    assert_eq!(bindings.len(), 1);
    assert_eq!(bindings[0].account_id, b.id);
    assert_eq!(bindings[0].route_version, 7);
    assert!(registry.recheck_binding(&bindings[0]).is_ok());
    assert_eq!(
        registry.recheck_binding(&before_revoke[0]).unwrap_err(),
        "route_version_changed"
    );
}

#[test]
fn route_configuration_is_versioned_and_rejects_false_publication() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    stage(&registry, &a.id, 0, &["shared"]);
    shared_approval(&registry, &a.id, 1);

    let invalid = configure_channel(
        &registry,
        "bad:channel",
        0,
        PluginRouteMode::Ordinary,
        vec![route_account(&a.id, PluginRouteRole::Primary, 0, 1, true)],
    );
    assert!(matches!(
        invalid,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
    let unknown_account = configure_channel(
        &registry,
        "route-a",
        0,
        PluginRouteMode::Ordinary,
        vec![route_account(
            "00000000-0000-4000-8000-000000000099",
            PluginRouteRole::Primary,
            0,
            1,
            true,
        )],
    );
    assert!(matches!(
        unknown_account,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));

    configure_channel(
        &registry,
        "route-single",
        0,
        PluginRouteMode::SingleKey,
        vec![route_account(&a.id, PluginRouteRole::Primary, 0, 1, true)],
    )
    .unwrap();
    let stale = configure_channel(
        &registry,
        "route-single",
        0,
        PluginRouteMode::SingleKey,
        vec![route_account(&a.id, PluginRouteRole::Primary, 0, 1, true)],
    );
    assert!(matches!(
        stale,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let network = configure_channel(
        &registry,
        "route-dedicated",
        0,
        PluginRouteMode::UpstreamManaged,
        vec![
            route_account(&a.id, PluginRouteRole::Primary, 0, 1, true),
            route_account(&b.id, PluginRouteRole::Backup, 0, 1, true),
        ],
    )
    .unwrap();
    assert_eq!(network.route_version, 2);
    assert_eq!(network.channels.len(), 2);
    let single = network
        .channels
        .iter()
        .find(|channel| channel.channel_id == "route-single")
        .unwrap();
    assert_eq!(single.mode, "single_key");
    let dedicated = network
        .channels
        .iter()
        .find(|channel| channel.channel_id == "route-dedicated")
        .unwrap();
    assert_eq!(dedicated.mode, "upstream_managed");
    assert_eq!(dedicated.accounts.len(), 2);

    // Validation requires the exact approved revision; stale or unknown
    // revisions cannot be recorded as ready.
    let wrong_revision = registry.validation_target(
        &a.id,
        &ValidationInput {
            expected_account_revision: 1,
            expected_catalog_revision: 1,
        },
    );
    assert!(matches!(
        wrong_revision,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    validate_catalog(&registry, &a.id, 2);
    let validated = registry.catalog(&a.id).unwrap();
    assert_eq!(validated.publication_blockers, Vec::<&str>::new());
    let published = change(&registry, &a.id, 2, "publish", json!({})).unwrap();
    assert!(published.published && published.route_eligible);
    assert_eq!(published.route_version, 3);
}

#[test]
fn route_preflight_is_exact_and_blocked_without_fake_publication() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    let snapshot = |id: &str| serde_json::to_value(registry.catalog(id).unwrap()).unwrap();
    assert_eq!(snapshot(&a.id)["route_preflight"], json!([]));
    stage(&registry, &a.id, 0, &["Model", "model"]);
    stage(&registry, &b.id, 0, &["Model"]);
    approve(&registry, &a.id, 1, &["Model"]).unwrap();

    let before = store.get::<Value>(KEY).unwrap();
    let preview = snapshot(&a.id);
    let other = snapshot(&b.id);
    assert_eq!(preview["account_id"], a.id);
    assert_eq!(preview["account_revision"], 1);
    assert_eq!(preview["catalog_revision"], 2);
    assert_eq!(
        preview["source_lock"],
        serde_json::to_value(&a.source_lock).unwrap()
    );
    assert_eq!(preview["customer_visible"], false);
    assert_eq!(
        preview["route_preflight"],
        json!([
            {"model_id": "Model", "route_eligible": false, "reason": "publication_blocked"},
            {"model_id": "model", "route_eligible": false, "reason": "model_not_approved"}
        ])
    );
    assert_eq!(
        other["route_preflight"],
        json!([
            {"model_id": "Model", "route_eligible": false, "reason": "model_not_approved"}
        ])
    );
    assert_eq!(before, store.get::<Value>(KEY).unwrap());

    let blocked = change(&registry, &a.id, 2, "publish", json!({})).unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<Refusal>(),
        Some(Refusal::PublicationBlocked(blockers)) if blockers == &PUBLICATION_BLOCKERS.to_vec()
    ));
    assert_eq!(before, store.get::<Value>(KEY).unwrap());
    assert_eq!(
        snapshot(&a.id)["route_preflight"],
        json!([
            {"model_id": "Model", "route_eligible": false, "reason": "publication_blocked"},
            {"model_id": "model", "route_eligible": false, "reason": "model_not_approved"}
        ])
    );

    change(&registry, &a.id, 2, "revoke", json!({})).unwrap();
    assert_eq!(
        snapshot(&a.id)["route_preflight"],
        json!([
            {"model_id": "Model", "route_eligible": false, "reason": "review_revoked"},
            {"model_id": "model", "route_eligible": false, "reason": "review_revoked"}
        ])
    );
}

#[test]
fn sync_target_derives_source_lock_and_maps_runtime_outcomes() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::new(&store).unwrap();

    assert!(serde_json::from_value::<SyncInput>(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": 0,
        "outcome": {"state": "synced", "model_ids": ["A"]},
    }))
    .is_err());

    let input: SyncInput = serde_json::from_value(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": 0,
    }))
    .unwrap();
    let target = registry.catalog_sync_target(&account.id, &input).unwrap();
    assert_eq!(target.source_lock, account.source_lock);
    let other = registry
        .create(account.source_lock.clone(), ACTOR.into())
        .unwrap();
    let mut different_package = target.clone();
    let mut lock = lock_json();
    lock["archive_sha256"] = json!("f".repeat(64));
    different_package.source_lock = serde_json::from_value(lock).unwrap();
    for (id, attempt) in [
        (other.id.clone(), target.clone()),
        (account.id.clone(), different_package),
    ] {
        let result = registry.sync_catalog(
            id.clone(),
            input.clone(),
            attempt,
            sync_ok(&["ShouldNotAppear"]),
            ACTOR.into(),
        );
        assert!(matches!(
            result,
            Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
        ));
        assert_eq!(registry.catalog(&id).unwrap().catalog_revision, 0);
    }

    // Runtime success maps to a fresh plugin-sync draft.
    let fresh = registry
        .sync_catalog(
            account.id.clone(),
            input,
            target,
            sync_ok(&["A", "B"]),
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(fresh.catalog_revision, 1);
    assert_eq!(fresh.origin, "plugin_sync");
    assert_eq!(fresh.sync_state, "fresh");
    assert_eq!(fresh.state, "draft");
    assert_eq!(fresh.model_ids, ["A", "B"]);

    // Runtime failure keeps the last successful model list and marks stale.
    let failure_input: SyncInput = serde_json::from_value(json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": 1,
    }))
    .unwrap();
    let failure_target = registry
        .catalog_sync_target(&account.id, &failure_input)
        .unwrap();
    let stale = registry
        .sync_catalog(
            account.id.clone(),
            failure_input,
            failure_target,
            sync_err("runner_unavailable"),
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(stale.catalog_revision, 2);
    assert_eq!(stale.sync_state, "stale");
    assert_eq!(stale.sync_error.as_deref(), Some("runner_unavailable"));
    assert_eq!(stale.model_ids, ["A", "B"]);
    assert_eq!(stale.state, "draft");
}

#[test]
fn route_snapshot_is_warmed_off_path_and_published_by_writers() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let empty = Registry::new(&store).unwrap();
    let start = store.get_calls();
    assert!(empty.eligible_bindings().unwrap().is_empty());
    assert_eq!(
        store.get_calls(),
        start,
        "cold data-plane entry must not load SQLite"
    );
    empty.warm_route_snapshot().unwrap();
    assert_eq!(
        store.get_calls(),
        start + 1,
        "bootstrap loads the empty book once"
    );
    assert!(empty.eligible_bindings().unwrap().is_empty());
    assert!(empty.published_bindings_for("missing").unwrap().is_empty());
    assert!(empty.route_network().unwrap().channels.is_empty());
    assert!(empty
        .route_dispatch_plan(None)
        .unwrap()
        .candidates
        .is_empty());
    assert_eq!(
        store.get_calls(),
        start + 1,
        "empty book cache avoids repeated SELECTs"
    );

    let account = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    let before = store.get_calls();
    assert!(registry.eligible_bindings().unwrap().is_empty());
    assert_eq!(
        store.get_calls(),
        before,
        "create publishes the committed book off-path"
    );
    assert_eq!(registry.list().unwrap().len(), 1);
    assert_eq!(registry.get(&account.id).unwrap().id, account.id);
    assert!(registry.catalog(&account.id).is_ok());
    assert!(registry.eligible_bindings().unwrap().is_empty());
    assert!(registry.route_network().is_ok());
    assert_eq!(
        store.get_calls(),
        before,
        "hot read paths reuse the cached validated book"
    );

    stage(&registry, &account.id, 0, &["A"]);
    let after_stage = store.get_calls();
    assert!(registry.catalog(&account.id).is_ok());
    assert_eq!(
        store.get_calls(),
        after_stage,
        "stage publishes without burdening the next read"
    );
    assert!(registry.catalog(&account.id).is_ok());
    assert_eq!(store.get_calls(), after_stage);

    configure_channel(
        &registry,
        "route-cache",
        0,
        PluginRouteMode::Ordinary,
        vec![route_account(
            &account.id,
            PluginRouteRole::Primary,
            1,
            1,
            true,
        )],
    )
    .unwrap();
    let after_configure = store.get_calls();
    assert!(registry.route_network().is_ok());
    assert_eq!(
        store.get_calls(),
        after_configure,
        "channel write already published"
    );
    assert!(registry.route_network().is_ok());
    assert!(registry.route_dispatch_plan(Some("A")).is_ok());
    assert!(registry.published_bindings_for("A").is_ok());
    assert!(registry
        .recheck_route_channel(&account.id, 999, "A", "A", PLUGIN_ID)
        .is_err());
    assert_eq!(
        store.get_calls(),
        after_configure,
        "route read paths and recheck reuse the cached book"
    );

    let with_runtime = Registry::with_runtime(&store, true).unwrap();
    assert!(with_runtime.route_network().unwrap().runner_ready);
    assert_eq!(
        store.get_calls(),
        after_configure,
        "runtime_ready is per Registry and not part of the cached book"
    );

    registry
        .revoke(
            account.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    let after_revoke = store.get_calls();
    let accounts = registry.list().unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].status, Status::Revoked);
    assert_eq!(store.get_calls(), after_revoke, "revoke already published");
    assert_eq!(registry.list().unwrap().len(), 1);
    assert_eq!(store.get_calls(), after_revoke);
}

#[test]
fn book_cache_is_isolated_per_store_instance() {
    let first_dir = tempfile::tempdir().unwrap();
    let second_dir = tempfile::tempdir().unwrap();
    let first = FileStore::open(first_dir.path().to_owned()).unwrap();
    let second = FileStore::open(second_dir.path().to_owned()).unwrap();
    assert_ne!(first.cache_id(), second.cache_id());
    let first_registry = Registry::with_runtime(&first, true).unwrap();
    let second_registry = Registry::new(&second).unwrap();

    let first_start = first.get_calls();
    let second_start = second.get_calls();
    assert!(first_registry.eligible_bindings().unwrap().is_empty());
    assert_eq!(first.get_calls(), first_start);
    first_registry.warm_route_snapshot().unwrap();
    assert_eq!(first.get_calls(), first_start + 1);
    assert_eq!(
        second.get_calls(),
        second_start,
        "reading one store must not populate another store cache"
    );
    assert!(second_registry.eligible_bindings().unwrap().is_empty());
    assert_eq!(second.get_calls(), second_start);
    second_registry.warm_route_snapshot().unwrap();
    assert_eq!(second.get_calls(), second_start + 1);

    assert!(first_registry.eligible_bindings().unwrap().is_empty());
    assert!(second_registry.eligible_bindings().unwrap().is_empty());
    assert_eq!(first.get_calls(), first_start + 1);
    assert_eq!(second.get_calls(), second_start + 1);
}

#[test]
fn route_rollback_journals_the_source_and_only_prunes_old_configurations() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    let write = |revision| {
        configure_channel(
            &registry,
            "history-test",
            revision,
            PluginRouteMode::Ordinary,
            vec![route_account(
                &account.id,
                PluginRouteRole::Primary,
                1,
                1,
                false,
            )],
        )
        .unwrap();
    };
    write(0);
    write(1);
    let args = json!({"expected_revision": 2, "expected_route_version": 2, "target_revision": 1});
    let impact = registry
        .preview_rollback(
            "history-test".into(),
            serde_json::from_value(args.clone()).unwrap(),
        )
        .unwrap();
    let mut apply = args;
    apply["expected_impact_token"] = impact["impact_token"].clone();
    registry
        .rollback_channel(
            "history-test".into(),
            serde_json::from_value(apply).unwrap(),
            ACTOR.into(),
        )
        .unwrap();
    for revision in 3..12 {
        write(revision);
    }
    let book = store.get::<Book>(KEY).unwrap().unwrap();
    let config_prefix = format!(
        "plugin_route_channel_history:v1:{}:history-test:",
        book.instance_id
    );
    assert_eq!(store.count_prefix(&config_prefix).unwrap(), 8);
    assert!(store
        .get::<RouteChannel>(&route_history::key(&book.instance_id, "history-test", 1))
        .unwrap()
        .is_none());
    let audit_prefix = format!("{ROUTE_AUDIT}:{}:history-test:", book.instance_id);
    assert_eq!(store.count_prefix(&audit_prefix).unwrap(), 12);
    let rows = store
        .list(&format!("{audit_prefix}3:route_channel_rolled_back:"))
        .unwrap();
    assert_eq!(rows.len(), 1);
    let entry = store.get::<serde_json::Value>(&rows[0]).unwrap().unwrap();
    assert_eq!(entry["restored_from_revision"], 1);
    assert_eq!(entry["replaced_revision"], 2);
    assert_eq!(entry["revision"], 3);
    assert_eq!(entry["actor_id"], ACTOR);
}

#[test]
fn request_route_book_io_baseline_across_restart_and_rapid_updates() {
    let dir = tempfile::tempdir().unwrap();
    let first_account = {
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let account = enroll(&store);
        let registry = Registry::with_runtime(&store, true).unwrap();
        stage(&registry, &account.id, 0, &["shared"]);
        shared_approval(&registry, &account.id, 1);
        configure_channel(
            &registry,
            "request-io",
            0,
            PluginRouteMode::Ordinary,
            vec![route_account(
                &account.id,
                PluginRouteRole::Primary,
                1,
                1,
                true,
            )],
        )
        .unwrap();
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
        account
    };

    // Reopen the same durable fixture with a new per-store cache identity.
    // Bootstrap is the only read allowed before the service starts listening.
    // Assert cold unhydrated lookups fail closed rather than warm it themselves.
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_runtime(&store, true).unwrap();
    let select = || registry.published_bindings_for("shared-public").unwrap();
    let recheck = |binding: &PluginRouteBinding| {
        registry.recheck_route_channel(
            &binding.account_id,
            binding.route_version,
            &binding.public_model,
            &binding.model_id,
            &binding.plugin_id,
        )
    };

    let unopened_at = store.get_calls();
    assert!(select().is_empty());
    assert_eq!(store.get_calls(), unopened_at);
    registry.warm_route_snapshot().unwrap();

    let before = store.get_calls();
    let first = select();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].account_id, first_account.id);
    assert_eq!(recheck(&first[0]).unwrap(), first[0]);
    let cold_reads = store.get_calls() - before;

    let before = store.get_calls();
    for _ in 0..20 {
        assert_eq!(select(), first);
        assert_eq!(recheck(&first[0]).unwrap(), first[0]);
    }
    let hot_reads = store.get_calls() - before;

    let mut last_binding = first[0].clone();
    let mut revision_reads = Vec::new();
    let mut max_publish_window_upper_us = 0;
    for revision in 1..=8 {
        let available = revision % 2 == 0;
        let update_started = std::time::Instant::now();
        configure_channel(
            &registry,
            "request-io",
            revision,
            PluginRouteMode::Ordinary,
            vec![route_account(
                &first_account.id,
                PluginRouteRole::Primary,
                1,
                1,
                available,
            )],
        )
        .unwrap();
        // End-to-end admin work is a conservative upper bound on the in-memory
        // closure window. No extra instrumentation on production dispatch.
        max_publish_window_upper_us =
            max_publish_window_upper_us.max(update_started.elapsed().as_micros());
        let before = store.get_calls();
        // Fence the previous binding even when the account ID will be reused.
        assert_eq!(recheck(&last_binding).unwrap_err(), "route_version_changed");
        let current = select();
        if available {
            assert_eq!(current.len(), 1);
            assert_eq!(recheck(&current[0]).unwrap(), current[0]);
            last_binding = current[0].clone();
        } else {
            assert!(current.is_empty());
        }
        revision_reads.push(store.get_calls() - before);
    }
    registry
        .revoke(
            first_account.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    let before = store.get_calls();
    assert!(recheck(&last_binding).is_err());
    assert!(select().is_empty());
    let revoked_reads = store.get_calls() - before;

    // Raw stderr keeps the observed measurement visible in a successful
    // hosted test run, unlike eprintln captured by the test harness.
    use std::io::Write;
    writeln!(
        std::io::stderr().lock(),
        "plugin request registry reads: restart={cold_reads} steady={hot_reads} \
         after_admin_revisions={revision_reads:?} after_revoke={revoked_reads} \
         synthetic_max_update_upper_us={max_publish_window_upper_us}"
    )
    .unwrap();
    // Do not freeze the existing nonzero read counts into passing CI.
    // Turn on the real zero-read rollout gate only on candidate implementations.
    if std::env::var("AIGX_TEST_PLUGIN_ROUTE_ZERO_READS").as_deref() == Ok("1") {
        assert_eq!(cold_reads, 0, "cold lookup touched plugin registry storage");
        assert_eq!(
            hot_reads, 0,
            "steady lookup touched plugin registry storage"
        );
        assert!(
            revision_reads.iter().all(|reads| *reads == 0),
            "lookup after authoritative updates touched plugin registry storage"
        );
        assert_eq!(
            revoked_reads, 0,
            "post-revoke lookup touched registry storage"
        );
    }
}

#[test]
fn route_snapshot_closes_during_the_durable_commit_publication_gap() {
    use std::sync::mpsc;
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    stage(&registry, &account.id, 0, &["shared"]);
    shared_approval(&registry, &account.id, 1);
    configure_channel(
        &registry,
        "transition",
        0,
        PluginRouteMode::Ordinary,
        vec![route_account(
            &account.id,
            PluginRouteRole::Primary,
            1,
            1,
            true,
        )],
    )
    .unwrap();
    validate_catalog(&registry, &account.id, 2);
    change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    let prior = registry.published_bindings_for("shared-public").unwrap()[0].clone();

    // Synthetic pause between exact commit and handing it to the publisher.
    // It creates no repeat requests and exposes the race without any sleeps.
    let (durable_tx, durable_rx) = mpsc::channel();
    const PROBE_LOOKUPS: usize = 32;
    let (publish_tx, publish_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let registry = &registry;
        let store = &store;
        let writer = scope.spawn(move || {
            registry.update_book(|| {
                let committed = store.mutate_with_writes(KEY, |before: Option<Book>| {
                    let mut book = before.unwrap();
                    book.routes.channels.get_mut("transition").unwrap().accounts[0].available =
                        false;
                    book.routes.version += 1;
                    Ok((book, Vec::new()))
                })?;
                durable_tx.send(()).unwrap();
                publish_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(committed)
            })
        });
        durable_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let held_since = std::time::Instant::now();
        let reads = store.get_calls();
        for _ in 0..PROBE_LOOKUPS {
            assert!(registry
                .published_bindings_for("shared-public")
                .unwrap()
                .is_empty());
            assert_eq!(
                registry.recheck_binding(&prior).unwrap_err(),
                "route_changed"
            );
        }
        // This is the controller-imposed barrier period, not the steady-state
        // latency of production publishing; report it distinctly.
        use std::io::Write;
        writeln!(
            std::io::stderr().lock(),
            "plugin publication barrier: rejected_selections={PROBE_LOOKUPS}              rejected_old_rechecks={PROBE_LOOKUPS} controller_hold_us={}",
            held_since.elapsed().as_micros()
        )
        .unwrap();
        assert_eq!(store.get_calls(), reads);
        publish_tx.send(()).unwrap();
        writer.join().unwrap().unwrap();
    });
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    assert_eq!(
        registry.recheck_binding(&prior).unwrap_err(),
        "route_version_changed"
    );
}

#[test]
fn corrupt_or_ambiguous_snapshot_remains_closed_until_durable_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    store.put(KEY, &json!({"schema":255})).unwrap();
    let registry = Registry::with_runtime(&store, true).unwrap();
    assert!(registry.warm_route_snapshot().is_err());
    let reads = store.get_calls();
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    assert_eq!(store.get_calls(), reads);

    // Model an explicit operator repair, then show unexpected write failures
    // close even a previously initialized slot until a new validated load.
    store.put(KEY, &Book::new()).unwrap();
    registry.warm_route_snapshot().unwrap();
    assert!(registry.route_snapshot().is_some());
    let denied = registry.update_book(|| Err(Refusal::Conflict.into()));
    assert!(denied.is_err());
    assert!(registry.route_snapshot().is_some());
    assert!(registry
        .update_book(|| anyhow::bail!("test storage outage"))
        .is_err());
    assert!(registry.route_snapshot().is_none());
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    registry.warm_route_snapshot().unwrap();
    assert!(registry.route_snapshot().is_some());
}

#[test]
fn scoped_writes_keep_unaffected_routes_and_fence_only_targeted_revocation() {
    use std::io::Write;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    for account in [&a, &b] {
        stage(&registry, &account.id, 0, &["shared"]);
        shared_approval(&registry, &account.id, 1);
    }
    configure_channel(
        &registry,
        "scoped",
        0,
        PluginRouteMode::Ordinary,
        vec![
            route_account(&a.id, PluginRouteRole::Primary, 1, 1, true),
            route_account(&b.id, PluginRouteRole::Backup, 1, 1, true),
        ],
    )
    .unwrap();
    for account in [&a, &b] {
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    }
    let original = registry.published_bindings_for("shared-public").unwrap();
    assert_eq!(original.len(), 2);
    let (primary, backup) = (&original[0], &original[1]);
    assert_eq!(primary.account_id, a.id);
    assert_eq!(backup.account_id, b.id);

    const COHORT: usize = 16;
    for revoke in [false, true] {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (commit_tx, commit_rx) = mpsc::channel();
        let expected_a = a.id.clone();
        let write_started = Instant::now();
        std::thread::scope(|scope| {
            let r = &registry;
            let writer = scope.spawn(move || {
                let scope_id = expected_a.clone();
                let policy = if revoke {
                    UpdateScope::Revoke(&scope_id)
                } else {
                    UpdateScope::Enrollment
                };
                r.book_writer().mutate_scoped(policy, move |before| {
                    let mut book = before.unwrap();
                    if revoke {
                        let account = book
                            .accounts
                            .iter_mut()
                            .find(|r| r.id == expected_a)
                            .unwrap();
                        account.status = Status::Revoked;
                        account.revision = 2;
                        book.catalogs.remove(&expected_a);
                        book.routes.validations.remove(&expected_a);
                        book.routes.published.remove(&expected_a).unwrap();
                        book.routes.version += 1;
                    } else {
                        let mut draft = book.accounts[0].clone();
                        draft.id = Uuid::new_v4().to_string();
                        book.accounts.push(draft);
                    }
                    entered_tx.send(()).unwrap();
                    commit_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok((book, Vec::new()))
                })
            });
            entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let held = Instant::now();
            let reads = store.get_calls();
            for _ in 0..COHORT {
                let visible = registry.published_bindings_for("shared-public").unwrap();
                assert_eq!(registry.recheck_binding(backup), Ok(()));
                if revoke {
                    assert_eq!(visible.as_slice(), std::slice::from_ref(backup));
                    assert_eq!(
                        registry.recheck_binding(primary),
                        Err("account_revocation_pending")
                    );
                } else {
                    assert_eq!(visible, original);
                    assert_eq!(registry.recheck_binding(primary), Ok(()));
                }
            }
            assert_eq!(store.get_calls(), reads);
            writeln!(
                std::io::stderr().lock(),
                "plugin scoped transition: revoke={revoke} unaffected_rechecks={COHORT} \
                 target_denials={} controller_hold_us={}",
                if revoke { COHORT } else { 0 },
                held.elapsed().as_micros()
            )
            .unwrap();
            commit_tx.send(()).unwrap();
            writer.join().unwrap().unwrap();
        });
        writeln!(
            std::io::stderr().lock(),
            "plugin scoped transition: revoke={revoke} elapsed_upper_us={}",
            write_started.elapsed().as_micros()
        )
        .unwrap();
        if !revoke {
            assert_eq!(registry.recheck_binding(primary), Ok(()));
            assert_eq!(registry.recheck_binding(backup), Ok(()));
        }
    }
    let current = registry.published_bindings_for("shared-public").unwrap();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0].account_id, backup.account_id);
    assert_eq!(registry.recheck_binding(&current[0]), Ok(()));
    // A plan acquired before a true authority-changing commit must be rebuilt.
    assert_eq!(
        registry.recheck_binding(backup),
        Err("route_version_changed")
    );
    assert_eq!(
        registry.recheck_binding(primary),
        Err("route_version_changed")
    );

    // If a supposedly benign edit attempted to change official route
    // membership, the pre-commit proof refuses it and no stale view survives.
    let rejected = registry
        .book_writer()
        .mutate_scoped(UpdateScope::Enrollment, |prior| {
            let mut book = prior.unwrap();
            let mut draft = book.accounts[1].clone();
            draft.id = Uuid::new_v4().to_string();
            book.accounts.push(draft);
            book.routes.channels.get_mut("scoped").unwrap().accounts[1].available = false;
            Ok((book, Vec::new()))
        });
    assert!(matches!(
        rejected.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Corrupt)
    ));
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    registry.warm_route_snapshot().unwrap();
    assert_eq!(
        registry.published_bindings_for("shared-public").unwrap(),
        current
    );

    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = registry.update_book_with_scope(UpdateScope::Enrollment, || {
            panic!("simulate worker panic during a scoped publication");
        });
    }));
    assert!(panicked.is_err());
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
}

#[test]
fn channel_display_rename_keeps_old_route_authority_but_not_old_admin_revisions() {
    use std::io::Write;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let account = enroll(&store);
    let registry = Registry::with_runtime(&store, true).unwrap();
    let members = vec![route_account(
        &account.id,
        PluginRouteRole::Primary,
        1,
        1,
        true,
    )];
    stage(&registry, &account.id, 0, &["shared"]);
    shared_approval(&registry, &account.id, 1);
    configure_channel(
        &registry,
        "rename",
        0,
        PluginRouteMode::Ordinary,
        members.clone(),
    )
    .unwrap();
    validate_catalog(&registry, &account.id, 2);
    change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    let original = registry.published_bindings_for("shared-public").unwrap()[0].clone();
    let renamed = registry
        .configure_channel(
            "rename".into(),
            RouteChannelInput {
                expected_revision: 1,
                expected_route_version: Some(original.route_version),
                expected_impact_token: None,
                name: "Display name changed".into(),
                mode: PluginRouteMode::Ordinary,
                accounts: members,
            },
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(renamed.route_version, original.route_version);
    assert_eq!(renamed.channels[0].revision, 2);
    assert_eq!(registry.recheck_binding(&original), Ok(()));
    let revised_name = registry
        .recheck_route_channel(
            &account.id,
            original.route_version,
            "shared-public",
            "shared",
            PLUGIN_ID,
        )
        .unwrap();
    assert_eq!(revised_name.channel_name, "Display name changed");
    let history = registry.route_history("rename").unwrap();
    assert_eq!(history["revisions"][0]["revision"], 1);
    let before_second_label = registry
        .preview_rollback(
            "rename".into(),
            serde_json::from_value(json!({
                "expected_revision":2,
                "expected_route_version":original.route_version,
                "target_revision":1
            }))
            .unwrap(),
        )
        .unwrap();

    let (entered_tx, entered_rx) = mpsc::channel();
    let (finish_tx, finish_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let reg = &registry;
        let writer = scope.spawn(move || {
            reg.book_writer().mutate_with_pruned_history(
                None,
                UpdateScope::NameOnly("rename"),
                |prior| {
                    let mut book = prior.unwrap();
                    let channel = book.routes.channels.get_mut("rename").unwrap();
                    channel.name = "One more label".into();
                    channel.revision += 1;
                    entered_tx.send(()).unwrap();
                    finish_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok((book, Vec::new()))
                },
            )
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let held = Instant::now();
        let reads = store.get_calls();
        for _ in 0..16 {
            assert_eq!(registry.recheck_binding(&original), Ok(()));
            assert_eq!(
                registry.published_bindings_for("shared-public").unwrap()[0],
                revised_name
            );
        }
        assert_eq!(store.get_calls(), reads);
        writeln!(
            std::io::stderr().lock(),
            "plugin channel label-only transition: accepted=16 denied=0 registry_reads=0 controller_hold_us={}",
            held.elapsed().as_micros()
        )
        .unwrap();
        finish_tx.send(()).unwrap();
        writer.join().unwrap().unwrap();
    });
    assert_eq!(registry.recheck_binding(&original), Ok(()));

    let out_of_scope = registry.book_writer().mutate_with_pruned_history(
        None,
        UpdateScope::NameOnly("rename"),
        |prior| {
            let mut book = prior.unwrap();
            let channel = book.routes.channels.get_mut("rename").unwrap();
            channel.name = "Fake display-only edit".into();
            channel.revision += 1;
            channel.accounts[0].weight += 1;
            Ok((book, Vec::new()))
        },
    );
    assert!(matches!(
        out_of_scope.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Corrupt)
    ));
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    registry.warm_route_snapshot().unwrap();
    assert_eq!(registry.recheck_binding(&original), Ok(()));

    // Exact old history is still a rollback, not a benign rename. The old
    // config revision is persisted; applying it advances routing authority.
    let request = json!({"expected_revision": 3, "expected_route_version": original.route_version, "target_revision": 1});
    let mut stale = request.clone();
    stale["expected_impact_token"] = before_second_label["impact_token"].clone();
    let rejected_rollback = registry.rollback_channel(
        "rename".into(),
        serde_json::from_value(stale).unwrap(),
        ACTOR.into(),
    );
    assert!(matches!(
        rejected_rollback.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Conflict)
    ));
    assert_eq!(registry.recheck_binding(&original), Ok(()));

    let impact = registry
        .preview_rollback(
            "rename".into(),
            serde_json::from_value(request.clone()).unwrap(),
        )
        .unwrap();
    let mut apply = request;
    apply["expected_impact_token"] = impact["impact_token"].clone();
    let recovered = registry
        .rollback_channel(
            "rename".into(),
            serde_json::from_value(apply).unwrap(),
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(recovered.channels[0].revision, 4);
    assert_eq!(recovered.route_version, original.route_version + 1);
    assert_eq!(
        registry.recheck_binding(&original),
        Err("route_version_changed")
    );
}

#[test]
fn weight_and_priority_can_reorder_candidates_without_refreshing_authority() {
    use std::io::Write;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::with_runtime(&store, true).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    for account in [&a, &b] {
        stage(&registry, &account.id, 0, &["shared"]);
        shared_approval(&registry, &account.id, 1);
    }
    let members = |a_priority, b_priority| {
        vec![
            route_account(&a.id, PluginRouteRole::Primary, a_priority, 2, true),
            route_account(&b.id, PluginRouteRole::Primary, b_priority, 7, true),
        ]
    };
    configure_channel(
        &registry,
        "tuning",
        0,
        PluginRouteMode::Ordinary,
        members(10, 5),
    )
    .unwrap();
    configure_channel(
        &registry,
        "alternative",
        0,
        PluginRouteMode::UpstreamManaged,
        vec![route_account(&a.id, PluginRouteRole::Primary, 8, 1, true)],
    )
    .unwrap();
    for account in [&a, &b] {
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    }
    let original = registry.published_bindings_for("shared-public").unwrap();
    assert_eq!(original[0].account_id, a.id);
    let rv = original[0].route_version;
    let edit = |revision, expected_impact_token, accounts| RouteChannelInput {
        expected_revision: revision,
        expected_route_version: Some(rv),
        expected_impact_token,
        name: "Route tuning".into(),
        mode: PluginRouteMode::Ordinary,
        accounts,
    };
    let mut adjusted = members(9, 15);
    adjusted[1].weight = 15;
    let impact = registry
        .preview_channel("tuning".into(), edit(1, None, adjusted.clone()))
        .unwrap();
    let token = impact["impact_token"].as_str().unwrap().to_owned();
    let applied = registry
        .configure_channel(
            "tuning".into(),
            edit(1, Some(token.clone()), adjusted.clone()),
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(applied.route_version, rv);
    let reordered = registry.published_bindings_for("shared-public").unwrap();
    assert_eq!(reordered[0].account_id, b.id);
    assert_eq!(reordered[0].weight, 15);
    for binding in &original {
        assert_eq!(registry.recheck_binding(binding), Ok(()));
    }
    let stale = registry.configure_channel(
        "tuning".into(),
        edit(2, Some(token), adjusted.clone()),
        ACTOR.into(),
    );
    assert!(matches!(
        stale.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Conflict)
    ));

    let (entered_tx, entered_rx) = mpsc::channel();
    let (finish_tx, finish_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let r = &registry;
        let worker = scope.spawn(move || {
            r.book_writer().mutate_with_pruned_history(
                None,
                UpdateScope::RankOnly("tuning"),
                |prior| {
                    let mut book = prior.unwrap();
                    let channel = book.routes.channels.get_mut("tuning").unwrap();
                    channel.accounts[1].weight += 1;
                    channel.revision += 1;
                    entered_tx.send(()).unwrap();
                    finish_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok((book, Vec::new()))
                },
            )
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let held = Instant::now();
        let reads = store.get_calls();
        for _ in 0..16 {
            assert_eq!(
                registry.published_bindings_for("shared-public").unwrap(),
                reordered
            );
            for binding in &original {
                assert_eq!(registry.recheck_binding(binding), Ok(()));
            }
        }
        assert_eq!(store.get_calls(), reads);
        writeln!(
            std::io::stderr().lock(),
            "plugin ranking-only transition: selections=16 rechecks=32 denied=0 registry_reads=0 controller_hold_us={}",
            held.elapsed().as_micros()
        )
        .unwrap();
        finish_tx.send(()).unwrap();
        worker.join().unwrap().unwrap();
    });

    // Lower A beneath its other channel: rank-looking input changes A's
    // effective execution mode, so the off-path proof refuses the narrow
    // shape and no old authority can escape through it.
    let widened = registry.book_writer().mutate_with_pruned_history(
        None,
        UpdateScope::RankOnly("tuning"),
        |prior| {
            let mut book = prior.unwrap();
            let channel = book.routes.channels.get_mut("tuning").unwrap();
            channel.accounts[0].priority = 7;
            channel.revision += 1;
            Ok((book, Vec::new()))
        },
    );
    assert!(matches!(
        widened.err().unwrap().downcast_ref::<Refusal>(),
        Some(Refusal::Corrupt)
    ));
    assert!(registry
        .published_bindings_for("shared-public")
        .unwrap()
        .is_empty());
    registry.warm_route_snapshot().unwrap();
    let rerouted = registry
        .configure_channel("tuning".into(), edit(3, None, members(7, 15)), ACTOR.into())
        .unwrap();
    assert_eq!(rerouted.route_version, rv + 1);
    assert_eq!(
        registry.recheck_binding(&original[0]),
        Err("route_version_changed")
    );
    let a_binding = registry
        .published_bindings_for("shared-public")
        .unwrap()
        .into_iter()
        .find(|binding| binding.account_id == a.id)
        .unwrap();
    assert_eq!(a_binding.channel_id, "alternative");
    assert_eq!(a_binding.mode, PluginRouteMode::UpstreamManaged);

    registry
        .revoke(
            a.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    assert_eq!(
        registry.recheck_binding(&a_binding),
        Err("route_version_changed")
    );
    let remaining = registry.published_bindings_for("shared-public").unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].account_id, b.id);
}

mod alias_epoch;
