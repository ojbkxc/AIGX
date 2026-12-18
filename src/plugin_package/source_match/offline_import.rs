//! Import an original into an explicitly provisioned, offline Linux store.
//! No publisher authentication, credential custody, serving or execution.
use std::{
    ffi::OsString,
    io::{self, IsTerminal, Read},
    os::fd::OwnedFd,
    path::Path,
    time::Duration,
};

use anyhow::{anyhow, ensure, Result};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use rustix::{
    fs::{self, AtFlags, FileType, FlockOperation, Mode, OFlags},
    io::Errno,
    process::{geteuid, getuid},
};

use super::{retention, verify};

pub(crate) mod check;
#[cfg(test)]
mod sealed_module;

const LEAF: &str = "aigx-plugin-custody";
const DATABASE: &str = "originals.sqlite3";
const PATH: &str = "/var/lib/aigx-plugin-custody/originals.sqlite3";
const SIDECARS: [&str; 3] = [
    "originals.sqlite3-journal",
    "originals.sqlite3-wal",
    "originals.sqlite3-shm",
];
const APP_ID: i64 = 0x414F4353;
const MAX_DB_BYTES: i64 = 64 * 1024 * 1024;

fn read_bundle(mut input: impl Read) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut header = [0; 8];
    input.read_exact(&mut header)?;
    let catalog_len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let archive_len = u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as usize;
    ensure!((1..=crate::plugin_catalog::MAX_CATALOG_BYTES).contains(&catalog_len));
    ensure!((1..=retention::MAX_ZIP as usize).contains(&archive_len));
    let mut catalog = vec![0; catalog_len];
    let mut archive = vec![0; archive_len];
    input.read_exact(&mut catalog)?;
    input.read_exact(&mut archive)?;
    ensure!(input.read(&mut [0; 1])? == 0);
    Ok((catalog, archive))
}

fn dir_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW
}

fn trusted_ancestor(fd: &OwnedFd) -> Result<()> {
    let stat = fs::fstat(fd)?;
    ensure!(stat.st_uid == 0 && stat.st_mode & 0o022 == 0);
    Ok(())
}

fn verify_private_directory(fd: &OwnedFd, uid: u32) -> Result<()> {
    let stat = fs::fstat(fd)?;
    ensure!(stat.st_uid == uid && stat.st_mode & 0o7777 == 0o700);
    Ok(())
}

fn custody_directory(uid: u32) -> Result<OwnedFd> {
    let root = fs::open("/", dir_flags(), Mode::empty())?;
    trusted_ancestor(&root)?;
    let var = fs::openat(&root, "var", dir_flags(), Mode::empty())?;
    trusted_ancestor(&var)?;
    let lib = fs::openat(&var, "lib", dir_flags(), Mode::empty())?;
    trusted_ancestor(&lib)?;
    let leaf = fs::openat(&lib, LEAF, dir_flags(), Mode::empty())?;
    verify_private_directory(&leaf, uid)?;
    Ok(leaf)
}

fn absent_sidecars(directory: &OwnedFd) -> Result<()> {
    for sidecar in SIDECARS {
        ensure!(matches!(
            fs::statat(directory, sidecar, AtFlags::SYMLINK_NOFOLLOW),
            Err(Errno::NOENT)
        ));
    }
    Ok(())
}

fn open_store(directory: &OwnedFd, path: &Path, uid: u32) -> Result<(OwnedFd, bool)> {
    absent_sidecars(directory)?;
    let flags = OFlags::RDWR | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let (file, created) = match fs::openat(
        directory,
        DATABASE,
        flags | OFlags::CREATE | OFlags::EXCL,
        Mode::RUSR | Mode::WUSR,
    ) {
        Ok(file) => (file, true),
        Err(Errno::EXIST) => {
            let existing = fs::statat(directory, DATABASE, AtFlags::SYMLINK_NOFOLLOW)?;
            ensure!(FileType::from_raw_mode(existing.st_mode) == FileType::RegularFile);
            (
                fs::openat(directory, DATABASE, flags, Mode::empty())?,
                false,
            )
        }
        Err(error) => return Err(error.into()),
    };
    checked_db_file(
        directory,
        path,
        uid,
        &file,
        FlockOperation::NonBlockingLockExclusive,
    )?;
    Ok((file, created))
}

fn checked_db_file(
    directory: &OwnedFd,
    path: &Path,
    uid: u32,
    file: &OwnedFd,
    lock: FlockOperation,
) -> Result<()> {
    let stat = fs::fstat(file)?;
    ensure!(
        FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
            && stat.st_uid == uid
            && stat.st_mode & 0o7777 == 0o600
            && stat.st_nlink == 1
            && (0..=MAX_DB_BYTES).contains(&stat.st_size)
    );
    fs::flock(file, lock)?;
    absent_sidecars(directory)?;
    let named = fs::statat(fs::CWD, path, AtFlags::SYMLINK_NOFOLLOW)?;
    ensure!((named.st_dev, named.st_ino) == (stat.st_dev, stat.st_ino));
    Ok(())
}

fn retain_at(
    directory: &OwnedFd,
    path: &Path,
    uid: u32,
    exact: &super::Match,
    archive: &[u8],
) -> Result<retention::Outcome> {
    let (_locked, created) = open_store(directory, path, uid)?;
    // The named path is pinned against other UIDs by the immutable ancestry
    // and the private custody directory. A hostile operator UID is out of scope.
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    )?;
    conn.busy_timeout(Duration::from_secs(2))?;
    let actual: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    ensure!(if created {
        actual == 0
    } else {
        actual == APP_ID
    });
    let journal: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    ensure!(journal == "delete");
    conn.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;",
    )?;
    if created {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        retention::init(&tx)?;
        tx.pragma_update(None, "application_id", APP_ID)?;
        tx.commit()?;
        fs::fsync(directory)?;
    }
    retention::retain(&mut conn, exact, archive)
}

pub(crate) fn run(mut args: impl Iterator<Item = OsString>) -> Result<()> {
    let usage = || {
        anyhow!(
            "usage: aigx --offline-import-plugin-original ID VERSION CATALOG_SHA256 < framed-input"
        )
    };
    let id = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(usage)?;
    let version = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(usage)?;
    let pin = args
        .next()
        .and_then(|s| s.into_string().ok())
        .and_then(|s| crate::plugin_package::parse_expected_digest(&s))
        .ok_or_else(usage)?;
    ensure!(args.next().is_none() && !io::stdin().is_terminal(), usage());
    let uid = geteuid().as_raw();
    ensure!(
        uid != 0 && uid == getuid().as_raw(),
        "offline import requires its non-root custody user"
    );
    let (catalog, archive) = read_bundle(io::stdin().lock())
        .map_err(|_| anyhow!("offline import refused: invalid input framing"))?;
    let exact = verify(&catalog, &archive, pin, &id, &version)
        .map_err(|_| anyhow!("offline import refused: catalog and original did not match"))?;
    let result = custody_directory(uid)
        .and_then(|directory| retain_at(&directory, Path::new(PATH), uid, &exact, &archive));
    match result {
        Ok(retention::Outcome::Retained) => println!("offline original retained"),
        Ok(retention::Outcome::AlreadyRetained) => println!("offline original already retained"),
        Err(error)
            if error.downcast_ref::<retention::Refusal>()
                == Some(&retention::Refusal::Conflict) =>
        {
            return Err(anyhow!(
                "offline import refused: different evidence already retained for release"
            ));
        }
        Err(_) => {
            return Err(anyhow!(
                "offline import refused: custody store unavailable or invalid"
            ))
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        fs as stdfs,
        os::unix::fs::{symlink, PermissionsExt},
    };

    fn fixture(path: &Path) -> (OwnedFd, u32) {
        stdfs::set_permissions(path, stdfs::Permissions::from_mode(0o700)).unwrap();
        let fd = fs::open(path, dir_flags(), Mode::empty()).unwrap();
        let uid = geteuid().as_raw();
        verify_private_directory(&fd, uid).unwrap();
        (fd, uid)
    }

    #[test]
    fn offline_import_reopens_original_and_does_not_replace_conflicting_pin() {
        let dir = tempfile::tempdir().unwrap();
        let (fd, uid) = fixture(dir.path());
        let path = dir.path().join(DATABASE);
        let archive = super::super::tests::package("fixture", "1.0.0");
        let mut catalog = super::super::tests::catalog(&archive, archive.len());
        let first = verify(
            &catalog,
            &archive,
            Sha256::digest(&catalog).into(),
            "fixture",
            "1.0.0",
        )
        .unwrap();
        assert_eq!(
            retain_at(&fd, &path, uid, &first, &archive).unwrap(),
            retention::Outcome::Retained
        );
        catalog.push(b'\n');
        let changed = verify(
            &catalog,
            &archive,
            Sha256::digest(&catalog).into(),
            "fixture",
            "1.0.0",
        )
        .unwrap();
        assert_eq!(
            retain_at(&fd, &path, uid, &changed, &archive)
                .unwrap_err()
                .downcast_ref::<retention::Refusal>(),
            Some(&retention::Refusal::Conflict)
        );
        assert_eq!(
            retain_at(&fd, &path, uid, &first, &archive).unwrap(),
            retention::Outcome::AlreadyRetained
        );
    }

    #[test]
    fn offline_import_refuses_symlink_hardlink_unsafe_mode_and_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let (fd, uid) = fixture(root);
        let path = root.join(DATABASE);
        let target = root.join("untouched");
        stdfs::write(&target, b"sentinel").unwrap();
        stdfs::set_permissions(&target, stdfs::Permissions::from_mode(0o600)).unwrap();
        for sidecar in SIDECARS {
            let path_to_sidecar = root.join(sidecar);
            symlink(&target, &path_to_sidecar).unwrap();
            assert!(open_store(&fd, &path, uid).is_err());
            assert!(!path.exists());
            stdfs::remove_file(path_to_sidecar).unwrap();
        }
        symlink(&target, &path).unwrap();
        assert!(open_store(&fd, &path, uid).is_err());
        stdfs::remove_file(&path).unwrap();
        stdfs::hard_link(&target, &path).unwrap();
        assert!(open_store(&fd, &path, uid).is_err());
        assert_eq!(stdfs::read(&target).unwrap(), b"sentinel");
        stdfs::remove_file(&path).unwrap();
        stdfs::write(&path, b"unrelated").unwrap();
        stdfs::set_permissions(&path, stdfs::Permissions::from_mode(0o644)).unwrap();
        assert!(open_store(&fd, &path, uid).is_err());
        assert_eq!(stdfs::read(&path).unwrap(), b"unrelated");
        let alias = root.join("alias-dir");
        symlink(root, &alias).unwrap();
        assert!(fs::open(alias, dir_flags(), Mode::empty()).is_err());
    }

    #[test]
    fn frame_bounds_and_exact_eof() {
        let framed = [0, 0, 0, 1, 0, 0, 0, 1, b'a', b'b'];
        let (catalog, archive) = read_bundle(&framed[..]).unwrap();
        assert_eq!((catalog, archive), (vec![b'a'], vec![b'b']));
        assert!(read_bundle(&framed[..9]).is_err());
        let mut extra = framed.to_vec();
        extra.push(0);
        assert!(read_bundle(&extra[..]).is_err());
        assert!(read_bundle(&[255; 8][..]).is_err());
    }
}
