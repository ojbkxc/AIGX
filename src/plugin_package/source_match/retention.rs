//! Private owner-side original ZIP retention. No byte-returning API or runner.
//! The caller must supply a separately owned SQLite database connection.
use super::Match;
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};

const TARGET: &str = "wasm32-unknown-unknown";
pub(super) const MAX_ZIP: i64 = 8 * 1024 * 1024;
const MAX_ROWS: i64 = 16;
const MAX_BYTES: i64 = 32 * 1024 * 1024;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS originals_v1 (
    id TEXT NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
    version TEXT NOT NULL CHECK(length(version) BETWEEN 1 AND 128),
    target TEXT NOT NULL CHECK(target = 'wasm32-unknown-unknown'),
    catalog_sha BLOB NOT NULL CHECK(length(catalog_sha) = 32),
    archive_sha BLOB NOT NULL CHECK(length(archive_sha) = 32),
    archive_size INTEGER NOT NULL CHECK(archive_size BETWEEN 1 AND 8388608),
    original BLOB NOT NULL CHECK(length(original) = archive_size),
    PRIMARY KEY(id, version, target)
) STRICT, WITHOUT ROWID;";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    Retained,
    AlreadyRetained,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(super) enum Refusal {
    #[error("archive does not match the verified source inputs")]
    Invalid,
    #[error("a different archive or source is already pinned to the release")]
    Conflict,
    #[error("retention capacity reached")]
    Capacity,
    #[error("retained archive failed integrity validation")]
    Corrupt,
}

pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn read_pinned(
    conn: &Connection,
    id: &str,
    version: &str,
    catalog: [u8; 32],
    archive: [u8; 32],
) -> Result<Vec<u8>> {
    ensure!(
        crate::plugin_package::valid_id(id) && crate::plugin_package::valid_version(version),
        Refusal::Invalid
    );
    conn.query_row(
        "SELECT original FROM originals_v1
         WHERE id = ?1 AND version = ?2 AND target = ?3
          AND typeof(catalog_sha) = 'blob' AND typeof(archive_sha) = 'blob'
          AND catalog_sha = ?4 AND archive_sha = ?5
          AND typeof(original) = 'blob' AND typeof(archive_size) = 'integer'
          AND archive_size BETWEEN 1 AND ?6 AND length(original) = archive_size",
        params![id, version, TARGET, &catalog[..], &archive[..], MAX_ZIP],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(|| Refusal::Invalid.into())
}

fn room(rows: i64, bytes: i64, next: i64) -> bool {
    (0..MAX_ROWS).contains(&rows)
        && (1..=MAX_ZIP).contains(&next)
        && (0..=MAX_BYTES - next).contains(&bytes)
}

/// exact is obtained by verifying the same upload's raw catalog and ZIP.
/// A replay is acknowledged only after rehashing the original stored bytes.
pub(super) fn retain(conn: &mut Connection, exact: &Match, original: &[u8]) -> Result<Outcome> {
    let size = i64::try_from(original.len()).map_err(|_| Refusal::Invalid)?;
    ensure!(
        (1..=MAX_ZIP).contains(&size)
            && exact.archive_bytes == size as u64
            && exact.target == TARGET
            && crate::plugin_package::valid_id(&exact.id)
            && crate::plugin_package::valid_version(&exact.version),
        Refusal::Invalid
    );
    let catalog = crate::plugin_package::parse_expected_digest(&exact.catalog_sha256)
        .ok_or(Refusal::Invalid)?;
    let archive = crate::plugin_package::parse_expected_digest(&exact.archive_sha256)
        .ok_or(Refusal::Invalid)?;
    ensure!(
        <[u8; 32]>::from(Sha256::digest(original)) == archive,
        Refusal::Invalid
    );

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous: Option<(Vec<u8>, Vec<u8>, i64, i64)> = tx
        .query_row(
            "SELECT catalog_sha, archive_sha, archive_size, length(original)
         FROM originals_v1 WHERE id = ?1 AND version = ?2 AND target = ?3",
            params![exact.id, exact.version, TARGET],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if let Some((catalog_before, archive_before, size_before, actual_size)) = previous {
        ensure!(
            (1..=MAX_ZIP).contains(&size_before) && actual_size == size_before,
            Refusal::Corrupt
        );
        ensure!(
            catalog_before.as_slice() == &catalog[..]
                && archive_before.as_slice() == &archive[..]
                && size_before == size,
            Refusal::Conflict
        );
        let stored: Vec<u8> = tx.query_row(
            "SELECT original FROM originals_v1 WHERE id = ?1 AND version = ?2 AND target = ?3",
            params![exact.id, exact.version, TARGET],
            |row| row.get(0),
        )?;
        ensure!(
            stored.len() == original.len() && <[u8; 32]>::from(Sha256::digest(&stored)) == archive,
            Refusal::Corrupt
        );
        return Ok(Outcome::AlreadyRetained);
    }
    let (rows, bytes): (i64, i64) = tx.query_row(
        "SELECT count(*), coalesce(sum(archive_size), 0) FROM originals_v1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    ensure!(room(rows, bytes, size), Refusal::Capacity);
    tx.execute(
        "INSERT INTO originals_v1 (id, version, target, catalog_sha, archive_sha, archive_size, original)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![exact.id, exact.version, TARGET, &catalog[..], &archive[..], size, original],
    )?;
    tx.commit()?;
    Ok(Outcome::Retained)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::source_match::{
        tests::{catalog, package},
        verify,
    };
    use std::{path::Path, time::Duration};

    fn connection(path: &Path) -> Connection {
        let db = Connection::open(path).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;")
            .unwrap();
        db
    }

    fn count(db: &Connection) -> i64 {
        db.query_row("SELECT count(*) FROM originals_v1", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn preserves_exact_original_bytes_and_detects_corrupt_replay() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("originals.sqlite3");
        let original = package("fixture", "1.0.0");
        let source = catalog(&original, original.len());
        let exact = verify(
            &source,
            &original,
            Sha256::digest(&source).into(),
            "fixture",
            "1.0.0",
        )
        .unwrap();
        let mut db = connection(&path);
        init(&db).unwrap();
        let mut altered = original.clone();
        altered[0] ^= 1;
        let err = retain(&mut db, &exact, &altered).unwrap_err();
        assert_eq!(err.downcast_ref::<Refusal>(), Some(&Refusal::Invalid));
        assert_eq!(count(&db), 0);
        assert_eq!(
            retain(&mut db, &exact, &original).unwrap(),
            Outcome::Retained
        );
        drop(db);
        let mut db = connection(&path);
        let byte_proof: Vec<u8> = db
            .query_row("SELECT original FROM originals_v1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(byte_proof, original);
        assert_eq!(
            retain(&mut db, &exact, &original).unwrap(),
            Outcome::AlreadyRetained
        );
        db.execute(
            "UPDATE originals_v1 SET original = zeroblob(archive_size)",
            [],
        )
        .unwrap();
        let err = retain(&mut db, &exact, &original).unwrap_err();
        assert_eq!(err.downcast_ref::<Refusal>(), Some(&Refusal::Corrupt));
        assert_eq!(count(&db), 1);
    }

    #[test]
    fn independent_connections_cannot_pin_two_sources_to_one_release() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("originals.sqlite3");
        init(&connection(&path)).unwrap();
        let original = package("fixture", "1.0.0");
        let one = catalog(&original, original.len());
        let mut two = one.clone();
        two.push(b'\n');
        let barrier = std::sync::Barrier::new(2);
        let attempt = |catalog: &[u8]| {
            let exact = verify(
                catalog,
                &original,
                Sha256::digest(catalog).into(),
                "fixture",
                "1.0.0",
            )
            .unwrap();
            let mut db = connection(&path);
            barrier.wait();
            retain(&mut db, &exact, &original)
        };
        let outcomes = std::thread::scope(|scope| {
            let a = scope.spawn(|| attempt(&one));
            let b = scope.spawn(|| attempt(&two));
            [a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(
            outcomes
                .iter()
                .filter(|x| matches!(x, Ok(Outcome::Retained)))
                .count(),
            1
        );
        assert_eq!(
            outcomes
                .iter()
                .filter(
                    |x| x.as_ref().err().and_then(|e| e.downcast_ref::<Refusal>())
                        == Some(&Refusal::Conflict)
                )
                .count(),
            1
        );
        assert_eq!(count(&connection(&path)), 1);
    }

    #[test]
    fn logical_limits_include_the_pending_insert() {
        assert!(room(MAX_ROWS - 1, MAX_BYTES - MAX_ZIP, MAX_ZIP));
        assert!(!room(MAX_ROWS, 0, 1));
        assert!(!room(0, MAX_BYTES - MAX_ZIP + 1, MAX_ZIP));
        assert!(!room(0, 0, MAX_ZIP + 1));
        assert!(!room(0, 0, 0));
    }
}
