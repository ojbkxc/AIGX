use super::*;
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

fn sync(
    registry: &Registry<'_>,
    account: &Account,
    revision: u16,
    outcome: Value,
) -> anyhow::Result<Catalog> {
    let body = json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": revision,
        "plugin_id": PLUGIN_ID,
        "plugin_version": PLUGIN_VERSION,
        "account_id": account.id,
        "outcome": outcome,
    });
    registry.sync_catalog(
        account.id.clone(),
        serde_json::from_value(body)?,
        ACTOR.into(),
    )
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
    let other = enroll(&store);
    let registry = Registry::new(&store).unwrap();

    let failed = sync(
        &registry,
        &account,
        0,
        json!({"state": "failed", "error_code": "upstream_unreachable"}),
    )
    .unwrap();
    assert_eq!(failed.catalog_revision, 1);
    assert_eq!(failed.origin, "plugin_sync");
    assert_eq!(failed.sync_state, "stale");
    assert_eq!(failed.sync_error.as_deref(), Some("upstream_unreachable"));
    assert!(failed.model_ids.is_empty());
    assert_eq!(failed.state, "draft");

    let synced = sync(
        &registry,
        &account,
        1,
        json!({"state": "synced", "model_ids": ["Model-1", "Model-2"]}),
    )
    .unwrap();
    assert_eq!(synced.catalog_revision, 2);
    assert_eq!(synced.sync_state, "fresh");
    assert!(synced.sync_error.is_none());
    assert_eq!(synced.model_ids, ["Model-1", "Model-2"]);
    assert_eq!(synced.state, "draft");

    let same = sync(
        &registry,
        &account,
        2,
        json!({"state": "synced", "model_ids": ["Model-1", "Model-2"]}),
    )
    .unwrap();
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
    let stale = sync(
        &registry,
        &account,
        3,
        json!({"state": "failed", "error_code": "timeout"}),
    )
    .unwrap();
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
    let refreshed = sync(
        &registry,
        &account,
        4,
        json!({"state": "synced", "model_ids": ["Model-1", "Model-2"]}),
    )
    .unwrap();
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
    let changed = sync(
        &registry,
        &account,
        5,
        json!({"state": "synced", "model_ids": ["Model-1", "Model-3"]}),
    )
    .unwrap();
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

    // Source-lock, account binding, revision and input validation.
    let wrong_version = registry.sync_catalog(
        account.id.clone(),
        serde_json::from_value(json!({
            "expected_account_revision": 1,
            "expected_catalog_revision": 6,
            "plugin_id": PLUGIN_ID,
            "plugin_version": "2.0.0",
            "account_id": account.id,
            "outcome": {"state": "synced", "model_ids": ["Model-1"]},
        }))
        .unwrap(),
        ACTOR.into(),
    );
    assert!(matches!(
        wrong_version,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let wrong_account = registry.sync_catalog(
        account.id.clone(),
        serde_json::from_value(json!({
            "expected_account_revision": 1,
            "expected_catalog_revision": 6,
            "plugin_id": PLUGIN_ID,
            "plugin_version": PLUGIN_VERSION,
            "account_id": other.id,
            "outcome": {"state": "synced", "model_ids": ["Model-1"]},
        }))
        .unwrap(),
        ACTOR.into(),
    );
    assert!(matches!(
        wrong_account,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
    let stale_revision = sync(
        &registry,
        &account,
        5,
        json!({"state": "synced", "model_ids": ["Model-1"]}),
    );
    assert!(matches!(
        stale_revision,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    let bad_error = sync(
        &registry,
        &account,
        6,
        json!({"state": "failed", "error_code": "Bad Code!"}),
    );
    assert!(matches!(
        bad_error,
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
    ));
    let bad_models = sync(
        &registry,
        &account,
        6,
        json!({"state": "synced", "model_ids": ["ok", "ok"]}),
    );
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
    sync(
        &registry,
        &account,
        0,
        json!({"state": "synced", "model_ids": ["Model"]}),
    )
    .unwrap();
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
    let late = sync(
        &registry,
        &account,
        3,
        json!({"state": "synced", "model_ids": ["Model"]}),
    );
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
