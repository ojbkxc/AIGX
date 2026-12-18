use super::*;
use serde_json::Value;
use std::{sync::Barrier, thread};

const ACTOR: &str = "fixture-admin";

fn enroll(store: &FileStore) -> Account {
    let lock = json!({
        "id": "fixture", "version": "1.0.0", "target": "wasm32-unknown-unknown",
        "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 1,
    });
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

fn action(
    registry: &Registry<'_>,
    id: &str,
    revision: u16,
    action: &str,
    models: Option<&[&str]>,
) -> anyhow::Result<Catalog> {
    let mut body = json!({
        "expected_account_revision": 1,
        "expected_catalog_revision": revision,
        "action": action,
    });
    if let Some(models) = models {
        body["model_ids"] = json!(models);
    }
    registry.change_catalog(id.into(), serde_json::from_value(body)?, ACTOR.into())
}

#[test]
fn approval_is_private_per_account_and_publication_leaves_no_writes() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    assert_eq!(registry.catalog(&a.id).unwrap().state, "not_staged");
    stage(&registry, &a.id, 0, &["Shared", "shared", "A-only"]);
    stage(&registry, &b.id, 0, &["Shared"]);
    assert!(matches!(
        action(&registry, &a.id, 1, "publish", None),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    for (id, models) in [(&a.id, &["Shared", "shared"][..]), (&b.id, &["A-only"])] {
        assert!(matches!(
            action(&registry, id, 1, "approve", Some(models)),
            Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Input))
        ));
    }
    let approved = action(&registry, &a.id, 1, "approve", Some(&["Shared", "A-only"])).unwrap();
    assert_eq!(approved.state, "approved");
    assert_eq!(approved.approved_model_ids, ["Shared", "A-only"]);
    assert_eq!(approved.source_lock, a.source_lock);
    assert_eq!(approved.catalog_revision, 2);
    assert!(!approved.published && !approved.customer_visible && !approved.route_eligible);
    assert_eq!(approved.publication_blockers, PUBLICATION_BLOCKERS);
    assert!(registry
        .catalog(&b.id)
        .unwrap()
        .approved_model_ids
        .is_empty());
    assert_eq!(
        action(&registry, &b.id, 1, "approve", Some(&["Shared"]))
            .unwrap()
            .approved_model_ids,
        ["Shared"]
    );
    assert!(matches!(
        action(&registry, &a.id, 2, "publish", None),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::PublicationBlocked))
    ));
    let key = format!("{AUDIT}:{}:{}:1:catalog", a.instance_id, a.id);
    let approval: Value = store.get(&format!("{key}:2")).unwrap().unwrap();
    assert_eq!(approval["action"], "catalog_approved");
    assert_eq!(approval["actor_id"], ACTOR);
    assert_eq!(approval["model_count"], 2);
    assert!(store.get::<Value>(&format!("{key}:3")).unwrap().is_none());

    drop(store);
    let reopened = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&reopened).unwrap();
    let current = registry.catalog(&a.id).unwrap();
    assert_eq!(current.state, "approved");
    assert_eq!(current.catalog_revision, 2);

    // A duplicate audit key must roll back the attempted withdrawal.
    reopened.put(&format!("{key}:3"), &json!({})).unwrap();
    assert!(action(&registry, &a.id, 2, "revoke", None).is_err());
    assert_eq!(registry.catalog(&a.id).unwrap().state, "approved");
    reopened.delete(&format!("{key}:3")).unwrap();
    let revoked = action(&registry, &a.id, 2, "revoke", None).unwrap();
    assert_eq!(revoked.state, "revoked");
    assert_eq!(revoked.catalog_revision, 3);
    assert!(revoked.approved_model_ids.is_empty());
    assert_eq!(registry.catalog(&b.id).unwrap().state, "approved");
    assert!(matches!(
        action(&registry, &a.id, 2, "approve", Some(&["A-only"])),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));

    action(&registry, &a.id, 3, "approve", Some(&["A-only"])).unwrap();
    assert_eq!(stage(&registry, &a.id, 4, &["Replacement"]).state, "draft");
    assert!(registry
        .catalog(&a.id)
        .unwrap()
        .approved_model_ids
        .is_empty());
    registry
        .revoke(
            a.id.clone(),
            RevokeInput {
                expected_revision: 1,
            },
            ACTOR.into(),
        )
        .unwrap();
    assert!(matches!(
        action(&registry, &a.id, 5, "approve", Some(&["Replacement"])),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
    ));
    assert_eq!(registry.catalog(&b.id).unwrap().state, "approved");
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
        action(
            &Registry::new(store).unwrap(),
            id,
            1,
            "approve",
            Some(&[model]),
        )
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
}

#[test]
fn route_preflight_is_exact_and_tracks_review_with_no_writes() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let a = enroll(&store);
    let b = enroll(&store);
    let registry = Registry::new(&store).unwrap();
    let snapshot = |id: &str| serde_json::to_value(registry.catalog(id).unwrap()).unwrap();
    assert_eq!(snapshot(&a.id)["route_preflight"], json!([]));
    stage(&registry, &a.id, 0, &["Model", "model"]);
    stage(&registry, &b.id, 0, &["Model"]);
    action(&registry, &a.id, 1, "approve", Some(&["Model"])).unwrap();

    let before = store.get::<Value>(KEY).unwrap();
    let preview = snapshot(&a.id);
    let other = snapshot(&b.id);
    assert_eq!(preview["account_id"], a.id);
    assert_eq!(preview["account_revision"], 1);
    assert_eq!(preview["catalog_revision"], 2);
    assert_eq!(preview["source_lock"], json!(a.source_lock));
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
        json!([{"model_id": "Model", "route_eligible": false, "reason": "model_not_approved"}])
    );
    assert_eq!(before, store.get::<Value>(KEY).unwrap());

    action(&registry, &a.id, 2, "revoke", None).unwrap();
    assert_eq!(
        snapshot(&a.id)["route_preflight"],
        json!([
            {"model_id": "Model", "route_eligible": false, "reason": "review_revoked"},
            {"model_id": "model", "route_eligible": false, "reason": "review_revoked"}
        ])
    );
}
