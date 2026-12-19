//! Explicit local operator maintenance, before any server or worker process is started.
use std::{
    ffi::{OsStr, OsString},
    io::{self, IsTerminal, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{ensure, Result};
use rusqlite::OpenFlags;
use rustix::{
    fs::{self as fd_fs, AtFlags, FileType, FlockOperation, Mode, OFlags},
    process::{geteuid, getuid},
};
use serde::Deserialize;

use super::super::load_custody;
use super::{
    authoritative_receipt, authority_book, canonical_sha256, initialize_authority, target,
    Connection, CustodyReceiptInput, TransactionBehavior, VerifyOfficialTaskInput,
};
use crate::plugin_package::center::official_task::staging::{verify_binding, StagedOfficialTask};

const DB_NAME: &str = "aigx.db";
const INPUT_LIMIT: u64 = 8192;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthorityInput {
    source_id: String,
    candidate: VerifyOfficialTaskInput,
    expected_instance_id: String,
    expected_receipt_sha256: String,
    expected_stage_sha256: String,
    expected_permissions_sha256: String,
    expected_approval_revision: u64,
    confirm_authority_bootstrap: bool,
}

fn read_input(reader: impl Read) -> Result<AuthorityInput> {
    let mut data = Vec::new();
    reader.take(INPUT_LIMIT + 1).read_to_end(&mut data)?;
    ensure!((1..=INPUT_LIMIT as usize).contains(&data.len()));
    let input: AuthorityInput = serde_json::from_slice(&data)?;
    validate_input(&input)?;
    Ok(input)
}

fn validate_input(input: &AuthorityInput) -> Result<()> {
    ensure!(
        input.confirm_authority_bootstrap
            && input.expected_approval_revision == 1
            && crate::plugin_package::center::canonical_uuid(&input.expected_instance_id)
            && canonical_sha256(&input.expected_receipt_sha256)
            && canonical_sha256(&input.expected_stage_sha256)
            && canonical_sha256(&input.expected_permissions_sha256)
    );
    Ok(())
}

fn apply(conn: &mut Connection, input: AuthorityInput, actor: &str) -> Result<bool> {
    validate_input(&input)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let book = authority_book(&tx)?;
    ensure!(book.instance_id == input.expected_instance_id);
    let selection = input.candidate;
    let issued = target(&book, &input.source_id, selection)?;
    let selector = CustodyReceiptInput {
        plugin_id: issued.package.plugin_id.clone(),
        version: issued.package.version.clone(),
    };
    ensure!(!book.installs.contains_key(&selector.plugin_id));
    let receipt = authoritative_receipt(&tx, &book.instance_id, Some(&input.source_id), &selector)?;
    ensure!(
        receipt.revocation_revision == 0
            && receipt.approval.approval_revision == input.expected_approval_revision
            && receipt.receipt_sha256 == input.expected_receipt_sha256
            && receipt.approval.stage_sha256 == input.expected_stage_sha256
            && receipt.approval.binding.permissions_sha256 == input.expected_permissions_sha256
    );
    // Maintenance has deliberately acquired a bounded local write transaction.
    // Repeat complete original ZIP/entry/publisher verification here; do not
    // stage, download, copy out, install or authorize any code.
    let bytes = load_custody(&tx, &selector.plugin_id, &selector.version)?;
    let staged: StagedOfficialTask = serde_json::from_str(&bytes.evidence_json)?;
    let reverified = verify_binding(&issued, &bytes.archive)?;
    ensure!(
        staged.evidence_sha256()? == input.expected_stage_sha256
            && staged.binding == receipt.approval.binding
            && reverified.binding == staged.binding
            && reverified.module == bytes.module
    );
    let initialized = initialize_authority(&tx, &book.instance_id, actor)?;
    tx.commit()?;
    Ok(initialized)
}

fn maintain(path: &Path, uid: u32, input: AuthorityInput) -> Result<bool> {
    let canonical = path.canonicalize()?;
    ensure!(
        path.is_absolute() && canonical == path && path.file_name() == Some(OsStr::new(DB_NAME))
    );
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("no database directory"))?;
    // Keep SQLite's named sidecars inside a real private directory. All
    // ancestors must be owned by root/operator, and cannot be writable by
    // other users unless a root-owned sticky parent protects child ownership.
    for ancestor in parent.ancestors() {
        let m = ancestor.symlink_metadata()?;
        ensure!(
            m.is_dir()
                && (m.uid() == 0 || m.uid() == uid)
                && (m.mode() & 0o022 == 0 || m.uid() == 0 && m.mode() & 0o1000 != 0)
        );
    }
    let directory = parent.symlink_metadata()?;
    ensure!(directory.uid() == uid && directory.mode() & 0o077 == 0);
    let existing = path.symlink_metadata()?;
    ensure!(
        existing.is_file()
            && existing.uid() == uid
            && existing.mode() & 0o077 == 0
            && existing.nlink() == 1
    );
    let file = fd_fs::open(
        path,
        OFlags::RDWR | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW,
        Mode::empty(),
    )?;
    let metadata = fd_fs::fstat(&file)?;
    ensure!(
        FileType::from_raw_mode(metadata.st_mode) == FileType::RegularFile
            && metadata.st_uid == uid
            && metadata.st_mode & 0o077 == 0
            && metadata.st_nlink == 1
    );
    fd_fs::flock(&file, FlockOperation::NonBlockingLockExclusive)?;
    for name in ["aigx.db-wal", "aigx.db-shm", "aigx.db-journal"] {
        ensure!(matches!(
            parent.join(name).symlink_metadata(),
            Err(error) if error.kind() == io::ErrorKind::NotFound
        ));
    }
    let named = fd_fs::statat(fd_fs::CWD, path, AtFlags::SYMLINK_NOFOLLOW)?;
    ensure!((named.st_dev, named.st_ino) == (metadata.st_dev, metadata.st_ino));
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    )?;
    conn.busy_timeout(Duration::ZERO)?;
    let lock_mode: String =
        conn.query_row("PRAGMA locking_mode=EXCLUSIVE", [], |row| row.get(0))?;
    ensure!(lock_mode == "exclusive");
    conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;")?;
    apply(&mut conn, input, &format!("offline-uid-{uid}"))
}

pub(crate) fn run(mut args: impl Iterator<Item = OsString>) -> Result<()> {
    let usage = "usage: aigx --offline-init-private-official-task-authority /absolute/private/aigx.db < exact-authority.json";
    let path = PathBuf::from(args.next().ok_or_else(|| anyhow::anyhow!(usage))?);
    ensure!(
        args.next().is_none() && !io::stdin().is_terminal(),
        "{usage}"
    );
    let uid = geteuid().as_raw();
    ensure!(
        uid != 0 && uid == getuid().as_raw(),
        "offline maintenance requires the database's non-root owner"
    );
    let input = read_input(io::stdin().lock())
        .map_err(|_| anyhow::anyhow!("private custody authority refused: invalid confirmation"))?;
    let initialized = maintain(&path, uid, input).map_err(|_| {
        anyhow::anyhow!(
            "private custody authority refused: unavailable or exact evidence not current"
        )
    })?;
    if initialized {
        println!(
            "private custody authority initialized; install_enabled=false runtime_authorized=false"
        );
    } else {
        println!("private custody authority already initialized; install_enabled=false runtime_authorized=false");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        plugin_package::center::{
            official_task::{
                staging::approval::{
                    revocation::{CustodyReceiptInput, RevocationReason},
                    tests::{approval_request, stage_fixture, ID, VERSION},
                },
                tests::{ACTOR, SOURCE},
                RevokeOfficialTaskInput,
            },
            Registry,
        },
        storage::FileStore,
    };
    use serde_json::json;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn custody(registry: &Registry<'_>) -> AuthorityInput {
        let (candidate, _) = stage_fixture(registry);
        let review = registry
            .review_official_task_custody(SOURCE, candidate.clone())
            .unwrap();
        registry
            .approve_official_task_custody(
                SOURCE,
                approval_request(candidate.clone(), &review),
                ACTOR,
            )
            .unwrap();
        let receipt = registry
            .review_official_task_revocation(
                SOURCE,
                CustodyReceiptInput {
                    plugin_id: ID.to_owned(),
                    version: VERSION.to_owned(),
                },
            )
            .unwrap();
        AuthorityInput {
            source_id: SOURCE.to_owned(),
            candidate,
            expected_instance_id: registry.load_book().unwrap().unwrap().instance_id,
            expected_receipt_sha256: receipt.receipt_sha256,
            expected_stage_sha256: review.stage_sha256,
            expected_permissions_sha256: review.staged.binding.permissions_sha256,
            expected_approval_revision: 1,
            confirm_authority_bootstrap: true,
        }
    }

    fn framed(input: &AuthorityInput) -> Vec<u8> {
        let c = &input.candidate;
        json!({
            "source_id": input.source_id,
            "candidate": {
                "plugin_id": c.plugin_id, "version": c.version, "release_ref": c.release_ref,
                "archive_sha256": c.archive_sha256,
                "expected_source_revision": c.expected_source_revision,
                "expected_snapshot_revision": c.expected_snapshot_revision,
                "expected_catalog_sha256": c.expected_catalog_sha256,
            },
            "expected_instance_id": input.expected_instance_id,
            "expected_receipt_sha256": input.expected_receipt_sha256,
            "expected_stage_sha256": input.expected_stage_sha256,
            "expected_permissions_sha256": input.expected_permissions_sha256,
            "expected_approval_revision": input.expected_approval_revision,
            "confirm_authority_bootstrap": input.confirm_authority_bootstrap,
        })
        .to_string()
        .into_bytes()
    }

    fn no_authority(store: &FileStore) {
        assert!(!store
            .with_sqlite(|conn| super::super::super::revocation::table_exists(
                conn,
                super::super::super::revocation::AUTHORITY_TABLE
            ))
            .unwrap()
            .unwrap());
    }

    #[test]
    fn offline_exact_current_custody_initializes_one_existing_db_without_install() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let input = {
            let store = FileStore::open(path.clone()).unwrap();
            let registry = Registry::new(&store).unwrap();
            let input = custody(&registry);
            no_authority(&store);
            input
        };
        let db = path.join(DB_NAME);
        let uid = geteuid().as_raw();
        let mut unconfirmed = input.clone();
        unconfirmed.confirm_authority_bootstrap = false;
        assert!(read_input(framed(&unconfirmed).as_slice()).is_err());
        assert!(read_input([b'x'; INPUT_LIMIT as usize + 1].as_slice()).is_err());
        let input = read_input(framed(&input).as_slice()).unwrap();
        let mut wrong_instance = input.clone();
        wrong_instance.expected_instance_id = uuid::Uuid::new_v4().to_string();
        assert!(maintain(&db, uid, wrong_instance).is_err());
        let mut wrong_receipt = input.clone();
        wrong_receipt.expected_receipt_sha256 = "1".repeat(64);
        assert!(maintain(&db, uid, wrong_receipt).is_err());
        let alias_dir = tempfile::tempdir().unwrap();
        let alias = alias_dir.path().join(DB_NAME);
        symlink(&db, &alias).unwrap();
        assert!(maintain(&alias, uid, input.clone()).is_err());
        assert!(maintain(&db, uid, input.clone()).unwrap());
        assert!(!maintain(&db, uid, input).unwrap());
        let after = FileStore::open(path).unwrap();
        let registry = Registry::new(&after).unwrap();
        assert!(registry.list_installs().unwrap().is_empty());
        let totals = after
            .with_sqlite(|conn| {
                conn.query_row(
                    "SELECT (SELECT count(*) FROM plugin_official_task_install_authority_v1),
                            (SELECT count(*) FROM plugin_official_task_private_install_v1),
                            (SELECT count(*) FROM plugin_official_task_private_install_audit_v1)",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    },
                )
            })
            .unwrap()
            .unwrap();
        assert_eq!(totals, (1, 0, 0));
    }

    #[test]
    fn offline_authority_refuses_a_concurrent_writer_and_an_exact_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap();
        let store = FileStore::open(path.clone()).unwrap();
        let registry = Registry::new(&store).unwrap();
        let input = custody(&registry);
        let mut contender = Connection::open(path.join(DB_NAME)).unwrap();
        contender.busy_timeout(Duration::ZERO).unwrap();
        store
            .with_sqlite(|conn| {
                let held =
                    rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
                        .unwrap();
                let error = apply(&mut contender, input.clone(), ACTOR).unwrap_err();
                assert!(matches!(
                    error.downcast_ref::<rusqlite::Error>(),
                    Some(rusqlite::Error::SqliteFailure(code, _))
                        if code.code == rusqlite::ErrorCode::DatabaseBusy
                ));
                held.rollback().unwrap();
            })
            .unwrap();
        no_authority(&store);
        registry
            .revoke_official_task_custody(
                SOURCE,
                RevokeOfficialTaskInput {
                    receipt: CustodyReceiptInput {
                        plugin_id: ID.to_owned(),
                        version: VERSION.to_owned(),
                    },
                    expected_receipt_sha256: input.expected_receipt_sha256.clone(),
                    expected_approval_revision: 1,
                    expected_revocation_revision: 0,
                    confirm_revocation: true,
                    reason: RevocationReason::OperatorRequest,
                },
                ACTOR,
            )
            .unwrap();
        assert!(apply(&mut contender, input, ACTOR).is_err());
        no_authority(&store);
    }
}
