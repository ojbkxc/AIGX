use std::sync::Barrier;

use super::super::revocation::{CustodyRevocationReview, RevocationReason};
use super::super::tests::{approval_request, stage_fixture, ID, TAG, VERSION};
use super::*;
use crate::plugin_package::center::official_task::tests::{
    feed, input, refresh, release, zip, ACTOR, SOURCE,
};
use crate::plugin_package::center::official_task::RevokeOfficialTaskInput;
use crate::plugin_package::center::VerificationState;
use crate::plugin_package::PackageKind;
use crate::storage::FileStore;

fn prepare_inputs(
    registry: &Registry<'_>,
) -> (PrivateInstallInput, CustodyRevocationReview, Vec<u8>) {
    let (candidate, archive) = stage_fixture(registry);
    let review = registry
        .review_official_task_custody(SOURCE, candidate.clone())
        .unwrap();
    registry
        .approve_official_task_custody(SOURCE, approval_request(candidate.clone(), &review), ACTOR)
        .unwrap();
    let receipt = registry
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    let input = PrivateInstallInput {
        candidate,
        expected_receipt_sha256: receipt.receipt_sha256.clone(),
        expected_stage_sha256: review.stage_sha256,
        expected_permissions_sha256: review.staged.binding.permissions_sha256,
        expected_approval_revision: 1,
        expected_install_revision: 0,
        confirm_install: true,
    };
    (input, receipt, archive)
}

fn selector() -> CustodyReceiptInput {
    CustodyReceiptInput {
        plugin_id: ID.to_owned(),
        version: VERSION.to_owned(),
    }
}

fn revoke_input(receipt: &CustodyRevocationReview) -> RevokeOfficialTaskInput {
    RevokeOfficialTaskInput {
        receipt: selector(),
        expected_receipt_sha256: receipt.receipt_sha256.clone(),
        expected_approval_revision: 1,
        expected_revocation_revision: 0,
        confirm_revocation: true,
        reason: RevocationReason::SecurityConcern,
    }
}

fn persisted_rows(store: &FileStore) -> (i64, i64) {
    store
        .with_sqlite(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM plugin_official_task_private_install_v1),
                        (SELECT COUNT(*) FROM plugin_official_task_private_install_audit_v1)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap()
        .unwrap()
}

#[test]
fn private_install_bootstrap_then_exact_disabled_cas_and_audit_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let first = FileStore::open(path.clone()).unwrap();
    let second = FileStore::open(path.clone()).unwrap();
    let registry = Registry::with_artifacts(&first, &path).unwrap();
    let other = Registry::new(&second).unwrap();
    let (input, _, _) = prepare_inputs(&registry);
    let retry_input = || PrivateInstallInput {
        candidate: input.candidate.clone(),
        expected_receipt_sha256: input.expected_receipt_sha256.clone(),
        expected_stage_sha256: input.expected_stage_sha256.clone(),
        expected_permissions_sha256: input.expected_permissions_sha256.clone(),
        expected_approval_revision: 1,
        expected_install_revision: 0,
        confirm_install: true,
    };
    let pin = input.expected_receipt_sha256.clone();
    let candidate = input.candidate.clone();
    let package_pin = input.candidate.archive_sha256.clone();
    let before = serde_json::to_vec(&registry.load_book().unwrap().unwrap()).unwrap();
    let not_ready = registry
        .prepare_private_install(SOURCE, retry_input())
        .unwrap();
    assert!(matches!(
        registry
            .commit_private_install(not_ready, ACTOR)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::AuthorityUnavailable)
    ));
    registry
        .initialize_official_task_private_authority(ACTOR)
        .unwrap();
    other
        .initialize_official_task_private_authority("second-admin")
        .unwrap();
    let review = registry
        .review_private_official_task_install(SOURCE, candidate.clone())
        .unwrap();
    assert_eq!(review.install_revision, 0);
    assert_eq!(review.receipt_sha256, pin);
    assert_eq!(
        review.binding.permissions_sha256,
        input.expected_permissions_sha256
    );
    let mut retry = retry_input();
    retry.expected_install_revision = 1;
    assert!(matches!(
        other
            .install_official_task_privately(SOURCE, retry, ACTOR)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::RevisionConflict)
    ));
    let mut wrong_pin = retry_input();
    wrong_pin.expected_receipt_sha256 = "0".repeat(64);
    assert!(matches!(
        other
            .install_official_task_privately(SOURCE, wrong_pin, ACTOR)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::ReceiptMismatch)
    ));
    let mut wrong_permissions = retry_input();
    wrong_permissions.expected_permissions_sha256 = "1".repeat(64);
    assert!(matches!(
        other
            .install_official_task_privately(SOURCE, wrong_permissions, ACTOR)
            .unwrap_err()
            .downcast::<CustodyApprovalRefusal>(),
        Ok(CustodyApprovalRefusal::ReviewMismatch)
    ));
    assert_eq!(persisted_rows(&first), (0, 0));
    let loser = other
        .prepare_private_install(SOURCE, retry_input())
        .unwrap();
    let installed = registry
        .install_official_task_privately(SOURCE, input, ACTOR)
        .unwrap();
    assert!(matches!(
        other
            .commit_private_install(loser, "second-admin")
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::RevisionConflict)
    ));
    assert_eq!(installed.revision, 1);
    assert_eq!(installed.scope, "private_custody");
    assert!(!installed.enabled && !installed.runtime_authorized);
    assert_eq!(installed.receipt_sha256, pin);
    assert_eq!(installed.binding.archive_sha256, package_pin);
    assert_eq!(persisted_rows(&second), (1, 1));
    assert_eq!(
        other
            .review_private_official_task_install(SOURCE, candidate)
            .unwrap()
            .install_revision,
        1
    );
    assert_eq!(
        before,
        serde_json::to_vec(&registry.load_book().unwrap().unwrap()).unwrap()
    );
    assert!(registry.list_installs().unwrap().is_empty());
    assert!(crate::plugin_package::artifacts::ArtifactStore::new(&path)
        .read_archive(&package_pin, PackageKind::ScheduledTask)
        .is_err());

    drop(first);
    drop(second);
    let reopened = FileStore::open(path).unwrap();
    let old = reopened
        .with_sqlite(|conn| {
            conn.query_row(
                "SELECT a.actor, i.enabled, i.runtime_authorized, a.receipt_sha256,
                        a.binding=i.binding AND a.stage_sha256=i.stage_sha256
                 FROM plugin_official_task_private_install_v1 i
                 INNER JOIN plugin_official_task_private_install_audit_v1 a
                         ON a.installation_id=i.installation_id
                 WHERE i.installation_id=?1",
                [&installed.installation_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(old, (ACTOR.to_owned(), false, false, pin, true));
}

#[test]
fn private_install_and_real_revocation_serialize_on_independent_connections() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let first = FileStore::open(path.clone()).unwrap();
    let registry = Registry::new(&first).unwrap();
    let (input, reviewed, _) = prepare_inputs(&registry);
    registry
        .initialize_official_task_private_authority(ACTOR)
        .unwrap();
    let prepared = registry.prepare_private_install(SOURCE, input).unwrap();
    let revoke = revoke_input(&reviewed);
    let barrier = Barrier::new(2);
    let (installation, revocation) = std::thread::scope(|scope| {
        let revoke_connection = FileStore::open(path.clone()).unwrap();
        let b = &barrier;
        let denied = scope.spawn(move || {
            let registry = Registry::new(&revoke_connection).unwrap();
            b.wait();
            registry.revoke_official_task_custody(SOURCE, revoke, "security-admin")
        });
        barrier.wait();
        let installation = registry.commit_private_install(prepared, ACTOR);
        (installation, denied.join().unwrap())
    });
    assert_eq!(revocation.unwrap().receipt.revocation_revision, 1);
    let expected_rows = match installation {
        Ok(row) => {
            assert!(!row.enabled && !row.runtime_authorized);
            (1, 1)
        }
        Err(error) => {
            assert!(matches!(
                error.downcast::<CustodyRevocationRefusal>(),
                Ok(CustodyRevocationRefusal::Revoked)
            ));
            (0, 0)
        }
    };
    drop(first);
    let after = FileStore::open(path).unwrap();
    let registry = Registry::new(&after).unwrap();
    assert_eq!(persisted_rows(&after), expected_rows);
    assert_eq!(
        registry
            .review_official_task_revocation(SOURCE, selector())
            .unwrap()
            .revocation_revision,
        1
    );
    assert!(registry.list_installs().unwrap().is_empty());
}

#[test]
fn real_denial_before_bootstrap_is_preserved_and_lost_ledger_is_not_recreated() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = Registry::new(&store).unwrap();
    let (input, receipt, _) = prepare_inputs(&registry);
    let prepared = registry.prepare_private_install(SOURCE, input).unwrap();
    registry
        .revoke_official_task_custody(SOURCE, revoke_input(&receipt), ACTOR)
        .unwrap();
    registry
        .initialize_official_task_private_authority(ACTOR)
        .unwrap();
    assert!(matches!(
        registry
            .commit_private_install(prepared, ACTOR)
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::Revoked)
    ));
    store
        .with_sqlite(|conn| {
            conn.execute_batch("DROP TABLE plugin_official_task_receipt_revocation_v1")
        })
        .unwrap()
        .unwrap();
    assert!(matches!(
        registry
            .initialize_official_task_private_authority(ACTOR)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::AuthorityUnavailable)
    ));
    assert!(matches!(
        registry
            .review_official_task_revocation(SOURCE, selector())
            .unwrap_err()
            .downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::InvalidReceipt)
    ));
    assert_eq!(persisted_rows(&store), (0, 0));
}

#[test]
fn verified_install_with_stale_catalog_changed_bytes_or_failed_audit_writes_nothing() {
    for case in ["source-epoch", "custody-bytes", "audit-failure"] {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let other = FileStore::open(dir.path().to_owned()).unwrap();
        let registry = Registry::new(&store).unwrap();
        let updater = Registry::new(&other).unwrap();
        let (input, _, bytes) = prepare_inputs(&registry);
        let source_revision = input.candidate.expected_source_revision;
        registry
            .initialize_official_task_private_authority(ACTOR)
            .unwrap();
        let prepared = registry.prepare_private_install(SOURCE, input).unwrap();
        if case == "source-epoch" {
            refresh(
                &updater,
                source_revision,
                feed(ID, 901, &[release(ID, TAG, VERSION, &bytes)]),
            );
        } else if case == "custody-bytes" {
            other
                .with_sqlite(|conn| {
                    conn.execute(
                        "UPDATE plugin_official_task_custody_v1 SET module=x'00'",
                        [],
                    )
                })
                .unwrap()
                .unwrap();
        } else {
            other
                .with_sqlite(|conn| {
                    conn.execute_batch(
                        "CREATE TRIGGER qa_reject_install_audit
                         BEFORE INSERT ON plugin_official_task_private_install_audit_v1
                         BEGIN SELECT RAISE(ABORT, 'fixture rejects audit'); END;",
                    )
                })
                .unwrap()
                .unwrap();
        }
        let error = registry
            .commit_private_install(prepared, ACTOR)
            .unwrap_err();
        if case == "source-epoch" {
            assert!(matches!(error.downcast::<Refusal>(), Ok(Refusal::Conflict)));
        } else if case == "custody-bytes" {
            assert!(matches!(
                error.downcast::<CustodyApprovalRefusal>(),
                Ok(CustodyApprovalRefusal::InvalidCustody)
            ));
        } else {
            assert!(error.downcast_ref::<rusqlite::Error>().is_some());
        }
        assert_eq!(persisted_rows(&other), (0, 0));
        assert!(registry.list_installs().unwrap().is_empty());
    }
}

#[test]
fn manual_snapshot_uses_real_disabled_install_and_live_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let store = FileStore::open(path.clone()).unwrap();
    let other_store = FileStore::open(path.clone()).unwrap();
    let registry = Registry::with_artifacts(&store, &path).unwrap();
    let other = Registry::new(&other_store).unwrap();
    let (input, receipt, _) = prepare_inputs(&registry);
    let instance = registry.load_book().unwrap().unwrap().instance_id;
    let probe = |instance: &str| {
        store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                manual_custody_snapshot(&tx, instance, ID)
            })
            .unwrap()
    };
    assert!(probe(&instance).is_err());
    registry
        .initialize_official_task_private_authority(ACTOR)
        .unwrap();
    assert!(probe(&instance).is_err());
    let installed = registry
        .install_official_task_privately(SOURCE, input, ACTOR)
        .unwrap();
    let snapshot = probe(&instance).unwrap();
    assert_eq!(snapshot.installation, installed.installation_id);
    assert_eq!(snapshot.receipt, receipt.receipt_sha256);
    assert_eq!(snapshot.entry, installed.binding.module_sha256);
    let exercise = |revoked| {
        store
            .with_sqlite(|conn| {
                let path = conn
                    .path()
                    .ok_or_else(|| anyhow::anyhow!("fixture database has no path"))?;
                crate::plugin_runtime::supervisor::real_custody_probe::check(
                    path,
                    uuid::Uuid::parse_str(&instance)?,
                    ID,
                    revoked,
                )
            })
            .unwrap()
            .unwrap();
    };
    exercise(false);
    assert!(probe(&uuid::Uuid::new_v4().to_string()).is_err());
    other
        .revoke_official_task_custody(SOURCE, revoke_input(&receipt), "test-revoker")
        .unwrap();
    assert!(probe(&instance).is_err());
    exercise(true);
}

#[test]
fn unchanged_installed_custody_cannot_be_rebound_by_new_directory_epoch() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let store = FileStore::open(path.clone()).unwrap();
    let writer = FileStore::open(path.clone()).unwrap();
    let registry = Registry::with_artifacts(&store, &path).unwrap();
    let other = Registry::new(&writer).unwrap();
    let (request, receipt, archive) = prepare_inputs(&registry);
    let selected = request.candidate.clone();
    let instance = registry.load_book().unwrap().unwrap().instance_id;
    registry
        .initialize_official_task_private_authority(ACTOR)
        .unwrap();
    let installed = registry
        .install_official_task_privately(SOURCE, request, ACTOR)
        .unwrap();

    let active_view = |store: &FileStore| {
        store
            .with_sqlite(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
                manual_custody_snapshot(&tx, &instance, ID)
            })
            .unwrap()
    };
    let durable = |store: &FileStore| {
        store
            .with_sqlite(|conn| {
                conn.query_row(
                    "SELECT c.evidence, c.archive, c.module, a.receipt,
                            i.installation_id, i.binding, j.binding
                     FROM plugin_official_task_custody_v1 c
                     JOIN plugin_official_task_approval_v1 a USING(plugin_id, version)
                     JOIN plugin_official_task_private_install_v1 i USING(plugin_id)
                     JOIN plugin_official_task_private_install_audit_v1 j USING(installation_id)
                     WHERE c.plugin_id=?1 AND c.version=?2 AND i.enabled=0
                       AND i.runtime_authorized=0 AND i.scope='private_custody'",
                    [ID, VERSION],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Vec<u8>>(1)?,
                            r.get::<_, Vec<u8>>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, String>(6)?,
                        ))
                    },
                )
            })
            .unwrap()
            .unwrap()
    };
    let initial = durable(&store);
    let same_feed = feed(ID, 900, &[release(ID, TAG, VERSION, &archive)]);
    let same = refresh(&other, selected.expected_source_revision, same_feed);
    assert_eq!(
        same.snapshot.unwrap().revision,
        selected.expected_snapshot_revision
    );
    assert_eq!(
        active_view(&store).unwrap().installation,
        installed.installation_id
    );

    // Add a different release, not a changed package, signer or permission.
    let another = zip(ID, "8.4.1");
    let next = refresh(
        &other,
        selected.expected_source_revision,
        feed(
            ID,
            901,
            &[
                release(ID, TAG, VERSION, &archive),
                release(ID, "v8.4.1", "8.4.1", &another),
            ],
        ),
    );
    let current = input(&next, ID, VERSION, TAG, &selected.archive_sha256);
    assert_eq!(
        current.expected_source_revision,
        selected.expected_source_revision
    );
    assert_eq!(
        current.expected_snapshot_revision,
        selected.expected_snapshot_revision + 1
    );
    assert_ne!(
        current.expected_catalog_sha256,
        selected.expected_catalog_sha256
    );
    let issued = registry
        .prepare_official_task(SOURCE, current.clone())
        .unwrap();
    let evidence = registry
        .verify_official_task_read_only(issued, &archive)
        .unwrap();
    assert_eq!(evidence.verification_state, VerificationState::Verified);
    assert_eq!(
        evidence.module_sha256.as_deref(),
        Some(installed.binding.module_sha256.as_str())
    );
    for failure in [
        registry
            .review_official_task_custody(SOURCE, current.clone())
            .err(),
        registry
            .review_private_official_task_install(SOURCE, current)
            .err(),
    ] {
        assert!(matches!(
            failure.unwrap().downcast::<CustodyApprovalRefusal>(),
            Ok(CustodyApprovalRefusal::StaleCustody)
        ));
    }
    assert!(matches!(
        active_view(&store).err().unwrap().downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    assert_eq!(durable(&store), initial);
    assert_eq!(persisted_rows(&store), (1, 1));
    assert!(registry.list_installs().unwrap().is_empty());
    drop(other);
    drop(registry);
    drop(writer);
    drop(store);

    // Reopen the independent local authority; status is not process-local.
    let reopened = FileStore::open(path).unwrap();
    let registry = Registry::new(&reopened).unwrap();
    assert!(matches!(
        active_view(&reopened).err().unwrap().downcast::<Refusal>(),
        Ok(Refusal::Conflict)
    ));
    let review = registry
        .review_official_task_revocation(SOURCE, selector())
        .unwrap();
    assert_eq!(review.receipt_sha256, receipt.receipt_sha256);
    assert_eq!(review.revocation_revision, 0);
    registry
        .revoke_official_task_custody(SOURCE, revoke_input(&review), "test-revoker")
        .unwrap();
    let refused = active_view(&reopened).err().unwrap();
    assert!(matches!(
        refused.downcast::<CustodyRevocationRefusal>(),
        Ok(CustodyRevocationRefusal::Revoked)
    ));
    assert_eq!(durable(&reopened), initial);
    assert_eq!(persisted_rows(&reopened), (1, 1));
}
