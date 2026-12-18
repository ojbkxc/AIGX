//! Read-only offline digest verification. Not installation or execution.
use std::{
    ffi::OsString,
    io::{self, IsTerminal, Read, Write},
    os::fd::OwnedFd,
    path::Path,
    time::Duration,
};

use anyhow::{anyhow, ensure, Result};
use rusqlite::{Connection, OpenFlags};
use rustix::fs::{self, AtFlags, FileType, FlockOperation, Mode, OFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    absent_sidecars, checked_db_file, custody_directory, geteuid, getuid, retention, verify,
    APP_ID, DATABASE, PATH,
};
use crate::plugin_package::{self, Finding, Pack, PackageKind, MAX_WASM_BYTES, TARGET};

type Sha = [u8; 32];

struct Pins {
    catalog: Sha,
    archive: Sha,
    module: Sha,
}

#[derive(Serialize)]
struct Descriptor<'a> {
    id: &'a str,
    version: &'a str,
    target: &'static str,
    catalog_sha256: String,
    archive_sha256: String,
    archive_bytes: u64,
    module_sha256: String,
    module_bytes: u64,
    publisher_signature: &'static str,
    wasm_engine_validation: &'static str,
    runtime_authorized: bool,
}

fn read_catalog(input: impl Read) -> Result<Vec<u8>> {
    let mut catalog = Vec::new();
    input
        .take(crate::plugin_catalog::MAX_CATALOG_BYTES as u64 + 1)
        .read_to_end(&mut catalog)?;
    ensure!((1..=crate::plugin_catalog::MAX_CATALOG_BYTES).contains(&catalog.len()));
    Ok(catalog)
}

fn read_lock(directory: &OwnedFd, path: &Path, uid: u32) -> Result<OwnedFd> {
    absent_sidecars(directory)?;
    let existing = fs::statat(directory, DATABASE, AtFlags::SYMLINK_NOFOLLOW)?;
    ensure!(FileType::from_raw_mode(existing.st_mode) == FileType::RegularFile);
    let file = fs::openat(
        directory,
        DATABASE,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
        Mode::empty(),
    )?;
    checked_db_file(
        directory,
        path,
        uid,
        &file,
        FlockOperation::NonBlockingLockShared,
    )?;
    Ok(file)
}

fn check_at<'a>(
    directory: &OwnedFd,
    path: &Path,
    uid: u32,
    id: &'a str,
    version: &'a str,
    catalog: &[u8],
    pins: &Pins,
) -> Result<Descriptor<'a>> {
    check_with_module(
        directory,
        path,
        uid,
        (id, version),
        catalog,
        pins,
        (false, |descriptor, _: Option<&[u8]>| Ok(descriptor)),
    )
}

// The consumer borrows only the bytes whose independent pin just matched,
// while the original's read lock is still held. Metadata-only callers do not
// allocate a module buffer or receive any raw bytes.
fn check_with_module<'a, T>(
    directory: &OwnedFd,
    path: &Path,
    uid: u32,
    (id, version): (&'a str, &'a str),
    catalog: &[u8],
    pins: &Pins,
    (capture, consume): (
        bool,
        impl FnOnce(Descriptor<'a>, Option<&[u8]>) -> Result<T>,
    ),
) -> Result<T> {
    let _locked = read_lock(directory, path, uid)?;
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    )?;
    conn.busy_timeout(Duration::from_secs(2))?;
    conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let actual: i64 = conn.query_row("PRAGMA application_id", [], |r| r.get(0))?;
    ensure!(actual == APP_ID);
    let journal: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
    ensure!(journal == "delete");
    let original = retention::read_pinned(&conn, id, version, pins.catalog, pins.archive)?;
    let verified = verify(catalog, &original, pins.catalog, id, version)
        .map_err(|_| anyhow!("retained original did not verify"))?;
    ensure!(plugin_package::parse_expected_digest(&verified.archive_sha256) == Some(pins.archive));

    // The inspector checked this immutable archive and pack identity. Hash
    // the complete declared module separately through the ZIP reader's EOF.
    let kind = PackageKind::ProviderWasm;
    let mut zip = plugin_package::open_checked_archive(&original, kind.max_declared_bytes())
        .map_err(|_| anyhow!("retained archive layout refused"))?;
    let pack: Pack = plugin_package::read_manifest(
        &mut zip,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    )
    .map_err(|_| anyhow!("retained package refused"))?;
    let module_path = pack
        .entry
        .get(TARGET)
        .ok_or_else(|| anyhow!("retained WASM entry missing"))?;
    let module = zip.by_name(module_path)?;
    let declared = module.size();
    ensure!(!module.is_dir() && (8..=MAX_WASM_BYTES).contains(&declared));
    let mut bounded = module.take(MAX_WASM_BYTES + 1);
    let mut hash = Sha256::new();
    let mut actual_bytes = 0_u64;
    let mut buffer = [0_u8; 16 * 1024];
    let mut captured = capture.then(|| Vec::with_capacity(declared as usize));
    loop {
        let n = bounded.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        actual_bytes += n as u64;
        ensure!(actual_bytes <= declared);
        hash.update(&buffer[..n]);
        if let Some(bytes) = &mut captured {
            bytes.extend_from_slice(&buffer[..n]);
        }
    }
    let digest: Sha = hash.finalize().into();
    ensure!(actual_bytes == declared && digest == pins.module);
    consume(
        Descriptor {
            id,
            version,
            target: TARGET,
            catalog_sha256: verified.catalog_sha256,
            archive_sha256: verified.archive_sha256,
            archive_bytes: verified.archive_bytes,
            module_sha256: hex::encode(digest),
            module_bytes: actual_bytes,
            publisher_signature: "not_checked",
            wasm_engine_validation: "not_checked",
            runtime_authorized: false,
        },
        captured.as_deref(),
    )
}

pub(crate) fn run(mut args: impl Iterator<Item = OsString>) -> Result<()> {
    let usage = || {
        anyhow!("usage: aigx --offline-check-plugin-original ID VERSION CATALOG_SHA256 ARCHIVE_SHA256 MODULE_SHA256 < raw-catalog.json")
    };
    let id = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(usage)?;
    let version = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(usage)?;
    let mut pin = || {
        args.next()
            .and_then(|s| s.into_string().ok())
            .and_then(|s| plugin_package::parse_expected_digest(&s))
            .ok_or_else(usage)
    };
    let pins = Pins {
        catalog: pin()?,
        archive: pin()?,
        module: pin()?,
    };
    ensure!(
        args.next().is_none()
            && !io::stdin().is_terminal()
            && plugin_package::valid_id(&id)
            && plugin_package::valid_version(&version),
        usage()
    );
    let uid = geteuid().as_raw();
    ensure!(
        uid != 0 && uid == getuid().as_raw(),
        "offline check requires its non-root custody user"
    );
    let catalog = read_catalog(io::stdin().lock())
        .map_err(|_| anyhow!("offline check refused: invalid catalog input"))?;
    ensure!(
        Sha::from(Sha256::digest(&catalog)) == pins.catalog,
        "offline check refused: catalog pin mismatch"
    );
    let descriptor = custody_directory(uid)
        .and_then(|directory| check_at(&directory, Path::new(PATH), uid, &id, &version, &catalog, &pins))
        .map_err(|_| anyhow!("offline check refused: retained original, package or module pin unavailable or mismatched"))?;
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &descriptor)?;
    writeln!(output)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::source_match::tests::{catalog, package};
    use std::{fs as stdfs, os::unix::fs::PermissionsExt};

    #[test]
    fn offline_check_requires_existing_exact_pinned_bytes_and_never_changes_db() -> Result<()> {
        let temp = tempfile::tempdir()?;
        stdfs::set_permissions(temp.path(), stdfs::Permissions::from_mode(0o700))?;
        let uid = geteuid().as_raw();
        let dir = fs::open(temp.path(), super::super::dir_flags(), Mode::empty())?;
        let path = temp.path().join(DATABASE);
        let zip = package("fixture", "1.0.0");
        let raw = catalog(&zip, zip.len());
        let make_pins = || Pins {
            catalog: Sha256::digest(&raw).into(),
            archive: Sha256::digest(&zip).into(),
            module: Sha256::digest(b"\0asm\x01\0\0\0").into(),
        };
        let pins = make_pins();
        let check =
            |pins: &Pins, raw: &[u8]| check_at(&dir, &path, uid, "fixture", "1.0.0", raw, pins);
        assert!(check(&pins, &raw).is_err());
        assert!(!path.exists());
        let source = verify(&raw, &zip, pins.catalog, "fixture", "1.0.0").unwrap();
        super::super::retain_at(&dir, &path, uid, &source, &zip)?;
        let before = stdfs::read(&path)?;
        let report = check(&pins, &raw)?;
        // Test-only boundary; the peer is synthetic, not authenticated by a launcher.
        use std::time::{Duration, Instant};
        use uuid::Uuid;

        type Peer = (Uuid, u32, u32);
        type Lease = (Peer, Uuid, Instant, Pins);
        let peer = (Uuid::new_v4(), 65_534, 65_534);
        let wrong_peer = (peer.0, peer.1, 65_533);
        let issue = |expires| (peer, Uuid::new_v4(), expires, make_pins());
        let deadline = || Instant::now() + Duration::from_secs(30);
        let prepare = |lease: &mut Option<Lease>,
                       actor: Peer,
                       token: Uuid,
                       catalog: &[u8]|
         -> Result<OwnedFd> {
            ensure!(lease.as_ref().is_some_and(|l| (l.0, l.1) == (actor, token)));
            // A matching attempt spends the lease, including when revalidation fails.
            let (_, _, expires, granted) = lease.take().ok_or_else(|| anyhow!("no lease"))?;
            ensure!(Instant::now() < expires);
            check_with_module(
                &dir,
                &path,
                uid,
                ("fixture", "1.0.0"),
                catalog,
                &granted,
                (true, |descriptor: Descriptor<'_>, bytes: Option<&[u8]>| {
                    ensure!(descriptor.id == "fixture" && descriptor.version == "1.0.0");
                    ensure!(descriptor.target == TARGET && descriptor.module_bytes == 8);
                    ensure!(Instant::now() < expires);
                    let fd = super::super::sealed_module::sealed_read_only(
                        bytes.ok_or_else(|| anyhow!("missing verified bytes"))?,
                        granted.module,
                    )?;
                    ensure!(Instant::now() < expires);
                    Ok(fd)
                }),
            )
        };

        let live = issue(deadline());
        let token = live.1;
        let mut lease = Some(live);
        assert!(prepare(&mut lease, wrong_peer, token, &raw).is_err());
        assert!(prepare(&mut lease, peer, Uuid::nil(), &raw).is_err());
        assert!(lease.is_some());
        let sealed = prepare(&mut lease, peer, token, &raw)?;
        assert!(prepare(&mut lease, peer, token, &raw).is_err());

        let stale = issue(deadline());
        let stale_token = stale.1;
        let mut lease = Some(stale);
        let mut changed = raw.clone();
        changed.push(b'\n');
        assert!(prepare(&mut lease, peer, stale_token, &changed).is_err());
        assert!(lease.is_none());
        assert!(prepare(&mut lease, peer, stale_token, &raw).is_err());

        let expired = issue(Instant::now());
        let expired_token = expired.1;
        let mut lease = Some(expired);
        assert!(prepare(&mut lease, peer, expired_token, &raw).is_err());
        assert!(lease.is_none());
        let mut sealed = stdfs::File::from(sealed);
        let mut delivered = Vec::new();
        sealed.read_to_end(&mut delivered)?;
        assert_eq!(delivered, b"\0asm\x01\0\0\0");
        assert!(sealed.write_all(b"x").is_err());
        let wrong = Pins {
            module: [0; 32],
            ..make_pins()
        };
        assert!(check_with_module(
            &dir,
            &path,
            uid,
            ("fixture", "1.0.0"),
            &raw,
            &wrong,
            (true, |_, _: Option<&[u8]>| -> Result<()> {
                panic!("wrong pin reached consumer")
            })
        )
        .is_err());
        assert_eq!(report.module_sha256, hex::encode(pins.module));
        assert_eq!(report.module_bytes, 8);
        let value = serde_json::to_value(report)?;
        assert_eq!(
            value.get("runtime_authorized"),
            Some(&serde_json::Value::Bool(false))
        );
        assert!(value.get("original").is_none() && value.get("module_path").is_none());
        for other in [
            Pins {
                catalog: [0; 32],
                ..make_pins()
            },
            Pins {
                archive: [0; 32],
                ..make_pins()
            },
            Pins {
                module: [0; 32],
                ..make_pins()
            },
        ] {
            assert!(check(&other, &raw).is_err());
        }
        let mut altered_catalog = raw.clone();
        altered_catalog.push(b'\n');
        assert!(check(&pins, &altered_catalog).is_err());
        assert_eq!(stdfs::read(&path)?, before);
        assert!(super::super::absent_sidecars(&dir).is_ok());
        let conn = Connection::open(&path)?;
        conn.execute(
            "UPDATE originals_v1 SET original=zeroblob(archive_size)",
            [],
        )?;
        drop(conn);
        assert!(check(&pins, &raw).is_err());
        Ok(())
    }
}
