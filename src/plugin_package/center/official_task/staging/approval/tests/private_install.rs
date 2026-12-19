//! Private install CAS model for synthesized test bytes, never linked into the server.
use super::*;
use crate::plugin_package::center::{permission_digest, PluginState, RefreshInput, VerifyInput};

const SCHEMA: &str = "
    CREATE TABLE qa_official_task_private_install (
        plugin_id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision = 1),
        receipt_sha256 TEXT NOT NULL,
        package_sha256 TEXT NOT NULL,
        entry_sha256 TEXT NOT NULL,
        permissions_sha256 TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled = 0),
        runtime_authorized INTEGER NOT NULL CHECK(runtime_authorized = 0)
    ) WITHOUT ROWID;
    CREATE TABLE qa_official_task_revoked (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        PRIMARY KEY(plugin_id, version)
    ) WITHOUT ROWID;
";

#[derive(Debug, Eq, PartialEq, thiserror::Error)]
enum PrivateInstallRefusal {
    #[error("only the exact no-capability synthetic fixture is permitted")]
    FixtureOnly,
    #[error("a matching custody-only receipt is required")]
    Receipt,
    #[error("the exact artifact is revoked in the fixture authority")]
    Revoked,
    #[error("the private record revision conflicts")]
    Revision,
    #[error("the legacy registry already owns this package identity")]
    LegacyOwner,
}

struct PreparedInstall {
    custody: PreparedReview,
    raw_receipt: String,
    receipt_sha256: String,
}

fn receipt_pin(raw: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"aigx-qa-custody-receipt-v1\0");
    hash.update(raw.as_bytes());
    hex::encode(hash.finalize())
}

fn exact_receipt(conn: &Connection) -> anyhow::Result<String> {
    anyhow::ensure!(
        current_revision(conn, ID, VERSION)? == 1,
        PrivateInstallRefusal::Receipt
    );
    let raw: Option<String> = conn.query_row(
        "SELECT CASE WHEN length(CAST(receipt AS BLOB)) BETWEEN 1 AND 8192
                     THEN receipt END
         FROM plugin_official_task_approval_v1
         WHERE plugin_id=?1 AND version=?2 AND revision=1",
        params![ID, VERSION],
        |row| row.get(0),
    )?;
    raw.ok_or_else(|| PrivateInstallRefusal::Receipt.into())
}

fn prepare(
    registry: &Registry<'_>,
    candidate: VerifyOfficialTaskInput,
    expected_receipt_sha256: &str,
    expected_permissions_sha256: &str,
) -> anyhow::Result<PreparedInstall> {
    anyhow::ensure!(
        candidate.plugin_id == ID && candidate.version == VERSION,
        PrivateInstallRefusal::FixtureOnly
    );
    let exact_fixture_sha256 = hex::encode(Sha256::digest(zip(ID, VERSION)));
    anyhow::ensure!(
        candidate.archive_sha256 == exact_fixture_sha256,
        PrivateInstallRefusal::FixtureOnly
    );
    let custody = registry.prepare_official_custody(SOURCE, candidate)?;
    let stage = &custody.review.staged.binding;
    anyhow::ensure!(
        custody.review.permissions == PermissionSet::default()
            && stage.permissions_sha256 == expected_permissions_sha256
            && permission_digest(&custody.review.permissions)? == stage.permissions_sha256,
        PrivateInstallRefusal::FixtureOnly
    );
    let raw_receipt = registry
        .store
        .with_sqlite(exact_receipt)
        .ok_or(Refusal::Storage)??;
    let approved: CustodyApproval =
        serde_json::from_str(&raw_receipt).map_err(|_| PrivateInstallRefusal::Receipt)?;
    let receipt_sha256 = receipt_pin(&raw_receipt);
    anyhow::ensure!(
        approved.approval_revision == 1
            && approved.stage_sha256 == custody.review.stage_sha256
            && approved.binding == *stage
            && valid_actor_id(&approved.approved_by)
            && approved.approved_at_utc_ms >= custody.review.staged.staged_at_utc_ms
            && receipt_sha256 == expected_receipt_sha256,
        PrivateInstallRefusal::Receipt
    );
    Ok(PreparedInstall {
        custody,
        raw_receipt,
        receipt_sha256,
    })
}

fn commit(
    registry: &Registry<'_>,
    prepared: PreparedInstall,
    expected_install_revision: u64,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        expected_install_revision == 0,
        PrivateInstallRefusal::Revision
    );
    let stage = prepared.custody.review.staged.binding;
    registry
        .store
        .with_sqlite(|conn| {
            let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
            let raw: String = tx.query_row("SELECT value FROM kv WHERE key=?1", [KEY], |row| {
                row.get(0)
            })?;
            let book: Book = serde_json::from_str(&raw)?;
            book.validate()?;
            let issued = prepared.custody.issued;
            let current = target(&book, &stage.source_id, issued.selected)?;
            anyhow::ensure!(
                current.package.trusted_keys == issued.package.trusted_keys
                    && current.package.asset_url == issued.package.asset_url
                    && current.package.declared_sha256 == stage.archive_sha256
                    && current.package.declared_bytes == stage.archive_bytes,
                Refusal::Conflict
            );
            anyhow::ensure!(
                !book.installs.contains_key(ID),
                PrivateInstallRefusal::LegacyOwner
            );
            anyhow::ensure!(
                exact_receipt(&tx)? == prepared.raw_receipt,
                PrivateInstallRefusal::Receipt
            );
            anyhow::ensure!(
                custody_unchanged(&tx, ID, VERSION, &prepared.custody.bytes)?,
                CustodyApprovalRefusal::InvalidCustody
            );
            let revoked: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM qa_official_task_revoked
                               WHERE plugin_id=?1 AND version=?2)",
                params![ID, VERSION],
                |row| row.get(0),
            )?;
            anyhow::ensure!(!revoked, PrivateInstallRefusal::Revoked);
            let created = tx.execute(
                "INSERT INTO qa_official_task_private_install
                 (plugin_id, version, revision, receipt_sha256, package_sha256,
                  entry_sha256, permissions_sha256, enabled, runtime_authorized)
                 VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, 0, 0)
                 ON CONFLICT(plugin_id) DO NOTHING",
                params![
                    ID,
                    VERSION,
                    prepared.receipt_sha256,
                    stage.archive_sha256,
                    stage.module_sha256,
                    stage.permissions_sha256
                ],
            )?;
            anyhow::ensure!(created == 1, PrivateInstallRefusal::Revision);
            tx.commit()?;
            Ok(())
        })
        .ok_or(Refusal::Storage)?
}

fn init(store: &FileStore) {
    store
        .with_sqlite(|conn| conn.execute_batch(SCHEMA))
        .unwrap()
        .unwrap();
}

fn approve_fixture(registry: &Registry<'_>, request: &VerifyOfficialTaskInput) -> (String, String) {
    let review = registry
        .review_official_task_custody(SOURCE, request.clone())
        .unwrap();
    registry
        .approve_official_task_custody(SOURCE, approval_request(request.clone(), &review), ACTOR)
        .unwrap();
    let raw = registry.store.with_sqlite(exact_receipt).unwrap().unwrap();
    (receipt_pin(&raw), review.staged.binding.permissions_sha256)
}

type PrivateRow = (i64, bool, bool, String, String, String, String);

fn saved(store: &FileStore) -> Option<PrivateRow> {
    store
        .with_sqlite(|conn| {
            conn.query_row(
                "SELECT revision, enabled, runtime_authorized, receipt_sha256,
                        package_sha256, entry_sha256, permissions_sha256
                 FROM qa_official_task_private_install WHERE plugin_id=?1 AND version=?2",
                params![ID, VERSION],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .optional()
        })
        .unwrap()
        .unwrap()
}

#[test]
fn private_install_receipt_is_inert_across_connections_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_owned();
    let one = FileStore::open(path.clone()).unwrap();
    let two = FileStore::open(path.clone()).unwrap();
    init(&one);
    let first = Registry::with_artifacts(&one, &path).unwrap();
    let second = Registry::new(&two).unwrap();
    let (request, _) = stage_fixture(&first);
    let (receipt, permissions) = approve_fixture(&first, &request);
    let old_book = serde_json::to_vec(&first.load_book().unwrap().unwrap()).unwrap();
    let wrong = "f".repeat(64);
    assert!(matches!(
        prepare(&first, request.clone(), &wrong, &permissions)
            .err()
            .unwrap()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::Receipt)
    ));
    assert!(matches!(
        prepare(&first, request.clone(), &receipt, &wrong)
            .err()
            .unwrap()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::FixtureOnly)
    ));
    let prepared = prepare(&first, request.clone(), &receipt, &permissions).unwrap();
    let loser = prepare(&second, request.clone(), &receipt, &permissions).unwrap();
    let wrong_revision = prepare(&first, request.clone(), &receipt, &permissions).unwrap();
    assert!(matches!(
        commit(&first, wrong_revision, 1)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::Revision)
    ));
    assert!(saved(&one).is_none());
    let module_sha = prepared.custody.review.staged.binding.module_sha256.clone();
    commit(&first, prepared, 0).unwrap();
    assert!(matches!(
        commit(&second, loser, 0)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::Revision)
    ));
    let row = (
        1,
        false,
        false,
        receipt,
        request.archive_sha256.clone(),
        module_sha,
        permissions,
    );
    assert_eq!(saved(&one), Some(row.clone()));
    assert!(first.list_installs().unwrap().is_empty());
    assert_eq!(
        old_book,
        serde_json::to_vec(&first.load_book().unwrap().unwrap()).unwrap()
    );
    assert!(crate::plugin_package::artifacts::ArtifactStore::new(&path)
        .read_archive(&request.archive_sha256, PackageKind::ScheduledTask)
        .is_err());
    drop(one);
    drop(two);
    assert_eq!(saved(&FileStore::open(path).unwrap()), Some(row));
}

#[test]
fn private_install_rejects_revoked_changed_snapshot_or_lost_signer_during_cas() {
    for change in ["revoked", "new-snapshot", "signer-removed"] {
        let dir = tempfile::tempdir().unwrap();
        let one = FileStore::open(dir.path().to_owned()).unwrap();
        let two = FileStore::open(dir.path().to_owned()).unwrap();
        init(&one);
        let first = Registry::new(&one).unwrap();
        let other = Registry::new(&two).unwrap();
        let (request, archive) = stage_fixture(&first);
        let (receipt, permissions) = approve_fixture(&first, &request);
        let prepared = prepare(&first, request.clone(), &receipt, &permissions).unwrap();
        match change {
            "revoked" => {
                two.with_sqlite(|conn| {
                    conn.execute(
                        "INSERT INTO qa_official_task_revoked VALUES (?1, ?2)",
                        params![ID, VERSION],
                    )
                })
                .unwrap()
                .unwrap();
            }
            "new-snapshot" => {
                refresh(
                    &other,
                    request.expected_source_revision,
                    feed(ID, 901, &[release(ID, TAG, VERSION, &archive)]),
                );
            }
            "signer-removed" => {
                other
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
            }
            _ => unreachable!(),
        }
        let error = commit(&first, prepared, 0).unwrap_err();
        if change == "revoked" {
            assert_eq!(
                error.downcast_ref::<PrivateInstallRefusal>(),
                Some(&PrivateInstallRefusal::Revoked)
            );
        } else {
            assert!(matches!(
                error.downcast_ref::<Refusal>(),
                Some(Refusal::Conflict | Refusal::NotInstallable | Refusal::SnapshotMissing)
            ));
        }
        assert!(saved(&two).is_none());
        assert_eq!(
            receipt_pin(&one.with_sqlite(exact_receipt).unwrap().unwrap()),
            receipt
        );
        assert!(first.list_installs().unwrap().is_empty());
    }
}

#[test]
fn private_install_cannot_consume_a_real_legacy_approval() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    init(&store);
    let registry = Registry::with_artifacts(&store, dir.path()).unwrap();
    let (request, archive) = stage_fixture(&registry);
    let source = registry
        .save_source(
            "qa-legacy".to_owned(),
            SourceInput {
                url: "https://plugins.example.test/catalog.json".to_owned(),
                trusted_keys: vec![public_key_input("task-ci-key")],
                signature_format: Some(SourceSignatureFormat::A2aTaskV1),
                expected_revision: 0,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    let pending = registry
        .prepare_refresh(
            "qa-legacy",
            RefreshInput {
                expected_revision: source.revision,
            },
        )
        .unwrap();
    let module_sha = hex::encode(Sha256::digest(
        crate::plugin_package::center::tests::embedded_task_script(ID, VERSION),
    ));
    let legacy_catalog = json!({
        "schemaVersion": 2,
        "plugins": [{
            "id": ID, "category": "scheduled_task",
            "releases": [{
                "version": VERSION,
                "asset": {
                    "url": "https://plugins.example.test/task.zip",
                    "size": archive.len(),
                    "sha256": request.archive_sha256,
                    "module_sha256": module_sha,
                    "target": "task-script"
                }
            }]
        }]
    });
    let source = registry
        .record_refresh(
            pending,
            &serde_json::to_vec(&legacy_catalog).unwrap(),
            ACTOR.to_owned(),
        )
        .unwrap();
    let target = registry
        .prepare_verify(
            source.id.clone(),
            VerifyInput {
                plugin_id: ID.to_owned(),
                version: VERSION.to_owned(),
                expected_source_revision: source.revision,
                expected_snapshot_revision: source.snapshot.unwrap().revision,
            },
        )
        .unwrap();
    let preview = registry
        .record_verify(target, &archive, ACTOR.to_owned())
        .unwrap();
    assert!(preview.installable());
    let legacy = registry
        .approve(
            ID.to_owned(),
            ApproveInput {
                source_id: source.id,
                version: VERSION.to_owned(),
                expected_install_revision: 0,
                expected_preview_revision: preview.preview_revision,
                acknowledge_unsigned: false,
                confirm_permission_change: false,
            },
            ACTOR.to_owned(),
        )
        .unwrap();
    assert_eq!(legacy.state, PluginState::Approved);
    assert!(!legacy.enabled());
    let permissions = preview.permissions_digest.unwrap();
    let arbitrary_pin = "0".repeat(64);
    assert!(matches!(
        prepare(&registry, request.clone(), &arbitrary_pin, &permissions)
            .err()
            .unwrap()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::Receipt)
    ));
    let (receipt, permissions) = approve_fixture(&registry, &request);
    let prepared = prepare(&registry, request, &receipt, &permissions).unwrap();
    assert!(matches!(
        commit(&registry, prepared, 0)
            .unwrap_err()
            .downcast::<PrivateInstallRefusal>(),
        Ok(PrivateInstallRefusal::LegacyOwner)
    ));
    assert!(saved(&store).is_none());
    let global = registry.list_installs().unwrap();
    assert_eq!(global.len(), 1);
    assert_eq!(global[0].state, PluginState::Approved);
    assert!(!global[0].enabled());
}
