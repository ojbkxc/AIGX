use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;
use crate::plugin_package::center::official_task::tests::{
    feed, input, refresh, release, source, zip, ACTOR, SOURCE,
};
use crate::plugin_package::center::official_task::CATALOG_URL;
use crate::plugin_package::center::tests::public_key_input;
use crate::plugin_package::center::{ApproveInput, SourceInput, SourceSignatureFormat};
use crate::storage::FileStore;

pub(super) const ID: &str = "official-custody-approval-fixture";
pub(super) const VERSION: &str = "8.4.0";
pub(super) const TAG: &str = "v8.4.0";

pub(super) fn stage_fixture(registry: &Registry<'_>) -> (VerifyOfficialTaskInput, Vec<u8>) {
    let configured = source(registry, Some(SourceSignatureFormat::A2aTaskV1));
    let archive = zip(ID, VERSION);
    let pin = hex::encode(Sha256::digest(&archive));
    let raw = feed(ID, 900, &[release(ID, TAG, VERSION, &archive)]);
    let published = refresh(registry, configured.revision, raw);
    let request = input(&published, ID, VERSION, TAG, &pin);
    let issued = registry
        .prepare_official_task(SOURCE, request.clone())
        .unwrap();
    registry
        .stage_official_task(issued, &archive, ACTOR)
        .unwrap();
    (request, archive)
}

pub(super) fn approval_request(
    candidate: VerifyOfficialTaskInput,
    review: &CustodyReview,
) -> ApproveOfficialTaskInput {
    ApproveOfficialTaskInput {
        candidate,
        expected_stage_sha256: review.stage_sha256.clone(),
        expected_permissions_sha256: review.staged.binding.permissions_sha256.clone(),
        expected_approval_revision: review.approval_revision,
        confirm_permissions: true,
    }
}

fn receipt(store: &FileStore) -> Option<Value> {
    store
        .with_sqlite(|conn| -> anyhow::Result<Option<Value>> {
            if current_revision(conn, ID, VERSION)? == 0 {
                return Ok(None);
            }
            let raw: String = conn.query_row(
                "SELECT receipt FROM plugin_official_task_approval_v1
                 WHERE plugin_id=?1 AND version=?2",
                params![ID, VERSION],
                |row| row.get(0),
            )?;
            Ok(Some(serde_json::from_str(&raw)?))
        })
        .unwrap()
        .unwrap()
}

#[test]
fn custody_only_receipt_is_immutable_across_restart_and_independent_connection_cas() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let request = {
        let store = FileStore::open(path.clone()).unwrap();
        let registry = Registry::new(&store).unwrap();
        let (request, _) = stage_fixture(&registry);
        assert!(receipt(&store).is_none());
        request
    };

    let first_store = FileStore::open(path.clone()).unwrap();
    let second_store = FileStore::open(path.clone()).unwrap();
    let first = Registry::with_artifacts(&first_store, &path).unwrap();
    let second = Registry::new(&second_store).unwrap();
    let review = first
        .review_official_task_custody(SOURCE, request.clone())
        .unwrap();
    assert_eq!(review.approval_revision, 0);
    let permissions = serde_json::to_value(&review.permissions).unwrap();
    assert_eq!(permissions["notify"], false);
    let concurrent = second
        .prepare_official_custody(SOURCE, request.clone())
        .unwrap();
    assert_eq!(concurrent.review.stage_sha256, review.stage_sha256);
    let mut unchecked = approval_request(request.clone(), &review);
    unchecked.confirm_permissions = false;
    assert!(matches!(
        first
            .approve_official_task_custody(SOURCE, unchecked, ACTOR)
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::ReviewMismatch)
    ));
    let mut wrong_permission = approval_request(request.clone(), &review);
    wrong_permission.expected_permissions_sha256 = "a".repeat(64);
    assert!(matches!(
        first
            .approve_official_task_custody(SOURCE, wrong_permission, ACTOR)
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::ReviewMismatch)
    ));
    let mut wrong_stage = approval_request(request.clone(), &review);
    wrong_stage.expected_stage_sha256 = "b".repeat(64);
    assert!(first
        .approve_official_task_custody(SOURCE, wrong_stage, ACTOR)
        .is_err());
    let mut wrong_revision = approval_request(request.clone(), &review);
    wrong_revision.expected_approval_revision = 1;
    assert!(matches!(
        first
            .approve_official_task_custody(SOURCE, wrong_revision, ACTOR)
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::RevisionConflict)
    ));
    assert!(receipt(&first_store).is_none());

    let approved = first
        .approve_official_task_custody(SOURCE, approval_request(request.clone(), &review), ACTOR)
        .unwrap();
    assert_eq!(approved.approval_revision, 1);
    let saved = receipt(&first_store).unwrap();
    assert_eq!(saved["stage_sha256"], review.stage_sha256);
    assert_eq!(saved["binding"]["publisher_key_id"], "task-ci-key");
    assert_eq!(
        saved["binding"]["permissions_sha256"],
        review.staged.binding.permissions_sha256
    );
    assert!(matches!(
        second
            .commit_official_custody_approval(concurrent, 0, "another-admin")
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::RevisionConflict)
    ));
    assert_eq!(receipt(&second_store).unwrap(), saved);
    assert!(first.list_installs().unwrap().is_empty());
    let legacy = first
        .approve(
            ID.to_owned(),
            ApproveInput {
                source_id: SOURCE.to_owned(),
                version: VERSION.to_owned(),
                expected_install_revision: 0,
                expected_preview_revision: 1,
                acknowledge_unsigned: false,
                confirm_permission_change: false,
            },
            ACTOR.to_owned(),
        )
        .unwrap_err();
    assert!(matches!(
        legacy.downcast::<Refusal>(),
        Ok(Refusal::PreviewMissing)
    ));
    assert!(crate::plugin_package::artifacts::ArtifactStore::new(&path)
        .read_archive(
            &review.staged.binding.archive_sha256,
            PackageKind::ScheduledTask
        )
        .is_err());

    drop(first_store);
    drop(second_store);
    let reopened = FileStore::open(path).unwrap();
    let after = Registry::new(&reopened).unwrap();
    let review = after.review_official_task_custody(SOURCE, request).unwrap();
    assert_eq!(review.approval_revision, 1);
    assert_eq!(receipt(&reopened).unwrap(), saved);
    assert!(after.list_installs().unwrap().is_empty());
}

#[test]
fn source_refresh_and_signer_loss_between_review_and_commit_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let (request, archive) = stage_fixture(&registry);
    let prepared = registry
        .prepare_official_custody(SOURCE, request.clone())
        .unwrap();
    let unchanged_archive = feed(ID, 901, &[release(ID, TAG, VERSION, &archive)]);
    let next = refresh(
        &registry,
        request.expected_source_revision,
        unchanged_archive,
    );
    assert!(matches!(
        registry
            .commit_official_custody_approval(prepared, 0, ACTOR)
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let newest = input(&next, ID, VERSION, TAG, &request.archive_sha256);
    assert!(matches!(
        registry
            .review_official_task_custody(SOURCE, newest.clone())
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::StaleCustody)
    ));
    assert!(receipt(&store).is_none());

    let other = tempfile::tempdir().unwrap();
    let signer_store = FileStore::open(other.path().to_owned()).unwrap();
    let signer_registry = Registry::new(&signer_store).unwrap();
    let (signer_request, signer_archive) = stage_fixture(&signer_registry);
    let issued = signer_registry
        .prepare_official_custody(SOURCE, signer_request.clone())
        .unwrap();
    let rotated = signer_registry
        .save_source(
            SOURCE.to_owned(),
            SourceInput {
                url: CATALOG_URL.to_owned(),
                trusted_keys: vec![public_key_input("replacement-key")],
                signature_format: None,
                expected_revision: signer_request.expected_source_revision,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    assert!(matches!(
        signer_registry
            .commit_official_custody_approval(issued, 0, ACTOR)
            .unwrap_err()
            .downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let refreshed = refresh(
        &signer_registry,
        rotated.revision,
        feed(ID, 901, &[release(ID, TAG, VERSION, &signer_archive)]),
    );
    let retry = input(&refreshed, ID, VERSION, TAG, &signer_request.archive_sha256);
    assert!(signer_registry
        .review_official_task_custody(SOURCE, retry)
        .is_err());
    assert!(receipt(&signer_store).is_none());
}

#[test]
fn tampered_custody_and_unknown_request_fields_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let (request, _) = stage_fixture(&registry);
    let prepared = registry
        .prepare_official_custody(SOURCE, request.clone())
        .unwrap();
    store
        .with_sqlite(|conn| {
            conn.execute(
                "UPDATE plugin_official_task_custody_v1 SET module=x'00'",
                [],
            )
        })
        .unwrap()
        .unwrap();
    assert!(matches!(
        registry
            .commit_official_custody_approval(prepared, 0, ACTOR)
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::InvalidCustody)
    ));
    assert!(registry
        .review_official_task_custody(SOURCE, request)
        .is_err());
    assert!(receipt(&store).is_none());

    assert!(serde_json::from_value::<ApproveOfficialTaskInput>(json!({
        "candidate": {
            "plugin_id": ID, "version": VERSION, "release_ref": TAG,
            "archive_sha256": "a".repeat(64), "expected_source_revision": 1,
            "expected_snapshot_revision": 1, "expected_catalog_sha256": "c".repeat(64)
        },
        "expected_stage_sha256": "d".repeat(64), "expected_permissions_sha256": "e".repeat(64),
        "expected_approval_revision": 0, "confirm_permissions": true,
        "url": "https://agent2api.dev/"
    }))
    .is_err());
}

mod private_install;
mod revocation;
