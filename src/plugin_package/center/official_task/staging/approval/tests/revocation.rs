use super::super::revocation::{ensure_not_revoked, CustodyRevocationReview, RevocationReason};
use super::*;
use crate::plugin_package::center::official_task::{
    CustodyReceiptInput, CustodyRevocationRefusal, RevokeOfficialTaskInput,
};

fn selector() -> CustodyReceiptInput {
    CustodyReceiptInput {
        plugin_id: ID.to_owned(),
        version: VERSION.to_owned(),
    }
}

fn revoke_input(review: &CustodyRevocationReview) -> RevokeOfficialTaskInput {
    RevokeOfficialTaskInput {
        receipt: selector(),
        expected_receipt_sha256: review.receipt_sha256.clone(),
        expected_approval_revision: review.approval_revision,
        expected_revocation_revision: review.revocation_revision,
        confirm_revocation: true,
        reason: RevocationReason::SecurityConcern,
    }
}

#[test]
fn exact_custody_revocation_fences_two_connections_and_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let first_store = FileStore::open(path.clone()).unwrap();
    let second_store = FileStore::open(path.clone()).unwrap();
    let first = Registry::with_artifacts(&first_store, &path).unwrap();
    let second = Registry::new(&second_store).unwrap();
    let (request, _) = stage_fixture(&first);
    assert!(matches!(
        first
            .review_official_task_revocation(SOURCE, selector())
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::ReceiptNotFound)
    ));
    let review = first
        .review_official_task_custody(SOURCE, request.clone())
        .unwrap();
    first
        .approve_official_task_custody(SOURCE, approval_request(request.clone(), &review), ACTOR)
        .unwrap();
    let saved_receipt = receipt(&first_store).unwrap();
    let review = first
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    let competing = second
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    let prepared = second
        .prepare_official_custody(SOURCE, request.clone())
        .unwrap();
    assert_eq!(review.revocation_revision, 0);
    assert_eq!(review.receipt_sha256, competing.receipt_sha256);

    for mutation in ["digest", "approval-revision", "confirmation"] {
        let mut input = revoke_input(&review);
        match mutation {
            "digest" => input.expected_receipt_sha256 = "0".repeat(64),
            "approval-revision" => input.expected_approval_revision = 0,
            "confirmation" => input.confirm_revocation = false,
            _ => unreachable!(),
        }
        assert!(matches!(
            first
                .revoke_official_task_custody(SOURCE, input, ACTOR)
                .unwrap_err()
                .downcast::<CustodyRevocationRefusal>(),
            Ok(CustodyRevocationRefusal::ReceiptMismatch)
        ));
    }
    assert!(matches!(
        first
            .revoke_official_task_custody("other-source", revoke_input(&review), ACTOR)
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::ReceiptNotFound)
    ));
    let result = first
        .revoke_official_task_custody(SOURCE, revoke_input(&review), ACTOR)
        .unwrap();
    assert_eq!(result.receipt.revocation_revision, 1);
    assert_eq!(result.receipt.receipt_sha256, review.receipt_sha256);
    let event = serde_json::to_value(result).unwrap();
    assert_eq!(event["revoked_by"], ACTOR);
    assert_eq!(event["reason"], "security_concern");
    assert!(matches!(
        second
            .revoke_official_task_custody(SOURCE, revoke_input(&competing), "other-admin")
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::RevisionConflict)
    ));
    assert!(matches!(
        second
            .commit_official_custody_approval(prepared, 0, ACTOR)
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::Revoked)
    ));
    assert_eq!(receipt(&second_store).unwrap(), saved_receipt);
    assert!(first.list_installs().unwrap().is_empty());
    assert!(crate::plugin_package::artifacts::ArtifactStore::new(&path)
        .read_archive(&request.archive_sha256, PackageKind::ScheduledTask)
        .is_err());

    drop(first_store);
    drop(second_store);
    let reopened = FileStore::open(path).unwrap();
    let registry = Registry::new(&reopened).unwrap();
    assert_eq!(
        registry
            .review_official_task_revocation(SOURCE, selector())
            .unwrap()
            .revocation_revision,
        1
    );
    assert!(matches!(
        registry
            .review_official_task_custody(SOURCE, request)
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::Revoked)
    ));
    reopened
        .with_sqlite(|conn| ensure_not_revoked(conn, ID, "8.4.1"))
        .unwrap()
        .unwrap();
    assert!(registry.list_installs().unwrap().is_empty());
}

#[test]
fn exact_custody_revocation_does_not_depend_on_current_source_or_package_availability() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let (request, _) = stage_fixture(&registry);
    let review = registry
        .review_official_task_custody(SOURCE, request.clone())
        .unwrap();
    registry
        .approve_official_task_custody(SOURCE, approval_request(request.clone(), &review), ACTOR)
        .unwrap();
    registry
        .save_source(
            SOURCE.to_owned(),
            SourceInput {
                url: CATALOG_URL.to_owned(),
                trusted_keys: vec![public_key_input("replacement-key")],
                signature_format: None,
                expected_revision: request.expected_source_revision,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    store
        .with_sqlite(|conn| {
            conn.execute(
                "UPDATE plugin_official_task_custody_v1 SET archive=x'00'",
                [],
            )
        })
        .unwrap()
        .unwrap();
    let deny_review = registry
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    let denied = registry
        .revoke_official_task_custody(SOURCE, revoke_input(&deny_review), ACTOR)
        .unwrap();
    assert_eq!(denied.receipt.revocation_revision, 1);
    assert!(registry.list_installs().unwrap().is_empty());
}

#[test]
fn custody_revocation_rejects_corrupt_receipts_and_unknown_input_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let (request, _) = stage_fixture(&registry);
    let review = registry
        .review_official_task_custody(SOURCE, request.clone())
        .unwrap();
    registry
        .approve_official_task_custody(SOURCE, approval_request(request, &review), ACTOR)
        .unwrap();
    let review = registry
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    store
        .with_sqlite(|conn| {
            conn.execute(
                "UPDATE plugin_official_task_approval_v1 SET receipt='not a receipt'",
                [],
            )
        })
        .unwrap()
        .unwrap();
    assert!(matches!(
        registry
            .revoke_official_task_custody(SOURCE, revoke_input(&review), ACTOR)
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::InvalidReceipt)
    ));
    store
        .with_sqlite(|conn| ensure_not_revoked(conn, ID, VERSION))
        .unwrap()
        .unwrap();
    assert!(serde_json::from_value::<RevokeOfficialTaskInput>(json!({
        "receipt": {"plugin_id": ID, "version": VERSION},
        "expected_receipt_sha256": review.receipt_sha256,
        "expected_approval_revision": 1,
        "expected_revocation_revision": 0,
        "confirm_revocation": true,
        "reason": "operator_request",
        "url": "https://agent2api.dev/"
    }))
    .is_err());
}
