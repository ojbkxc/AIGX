//! Content-addressed storage for approved plugin package bytes.
//!
//! Verified archives and extracted modules are persisted under
//! `data_dir/plugin-artifacts/{archives,modules}/<sha256>.bin`. Files are
//! written atomically (temporary file plus rename), paths are restricted to
//! validated lowercase 64-character hex digests, symlinks are rejected and
//! every read recomputes the SHA-256 digest before returning bytes.
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use sha2::{Digest, Sha256};

use super::{PackageKind, MAX_WASM_BYTES, TASK_SCRIPT_MAX_BYTES};

const ARTIFACTS_DIR: &str = "plugin-artifacts";
const ARCHIVES_DIR: &str = "archives";
const MODULES_DIR: &str = "modules";

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, thiserror::Error)]
pub(crate) enum ArtifactError {
    #[error("invalid artifact digest")]
    InvalidDigest,
    #[error("artifact is empty or exceeds size limits")]
    TooLarge,
    #[error("artifact is missing or unreadable")]
    Missing,
    #[error("artifact path is not a regular file or directory")]
    UnsafePath,
    #[error("artifact bytes do not match the stored digest")]
    DigestMismatch,
    #[error("artifact size does not match the approved record")]
    LengthMismatch,
    #[error("artifact storage operation failed")]
    Io,
}

pub(crate) fn module_limit(kind: PackageKind) -> usize {
    match kind {
        PackageKind::ProviderWasm | PackageKind::LocalCollector => MAX_WASM_BYTES as usize,
        PackageKind::ScheduledTask => TASK_SCRIPT_MAX_BYTES,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn map_io(error: std::io::Error) -> ArtifactError {
    if error.kind() == std::io::ErrorKind::NotFound {
        ArtifactError::Missing
    } else {
        ArtifactError::Io
    }
}

fn ensure_real_directory(path: &Path, create: bool) -> Result<(), ArtifactError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                Err(ArtifactError::UnsafePath)
            } else {
                Ok(())
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Err(ArtifactError::Missing);
            }
            fs::create_dir(path).map_err(|_| ArtifactError::Io)?;
            let meta = fs::symlink_metadata(path).map_err(|_| ArtifactError::Io)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                Err(ArtifactError::UnsafePath)
            } else {
                Ok(())
            }
        }
        Err(_) => Err(ArtifactError::Io),
    }
}

fn read_bounded_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>, ArtifactError> {
    let meta = fs::symlink_metadata(path).map_err(map_io)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(ArtifactError::UnsafePath);
    }
    if meta.len() > max_bytes as u64 {
        return Err(ArtifactError::TooLarge);
    }
    let file = File::open(path).map_err(map_io)?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ArtifactError::Io)?;
    if bytes.len() > max_bytes {
        return Err(ArtifactError::TooLarge);
    }
    Ok(bytes)
}

#[derive(Clone, Debug)]
pub(crate) struct ArtifactStore {
    root: PathBuf,
}

impl ArtifactStore {
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            root: data_dir.join(ARTIFACTS_DIR),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_root(root: PathBuf) -> Self {
        Self { root }
    }

    #[cfg(test)]
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    fn content_dir(&self, subdir: &str) -> PathBuf {
        self.root.join(subdir)
    }

    fn ensure_content_dir(&self, subdir: &str) -> Result<PathBuf, ArtifactError> {
        if let Some(parent) = self.root.parent() {
            ensure_real_directory(parent, false)?;
        }
        ensure_real_directory(&self.root, true)?;
        let dir = self.content_dir(subdir);
        ensure_real_directory(&dir, true)?;
        Ok(dir)
    }

    fn existing_content_dir(&self, subdir: &str) -> Result<PathBuf, ArtifactError> {
        if let Some(parent) = self.root.parent() {
            ensure_real_directory(parent, false)?;
        }
        ensure_real_directory(&self.root, false)?;
        let dir = self.content_dir(subdir);
        ensure_real_directory(&dir, false)?;
        Ok(dir)
    }

    fn write_content(&self, subdir: &str, digest: &str, bytes: &[u8]) -> Result<(), ArtifactError> {
        if !valid_digest(digest) {
            return Err(ArtifactError::InvalidDigest);
        }
        let dir = self.ensure_content_dir(subdir)?;
        let target = dir.join(format!("{digest}.bin"));
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(ArtifactError::UnsafePath);
                }
                let existing = match read_bounded_file(&target, bytes.len()) {
                    Ok(existing) => existing,
                    Err(ArtifactError::TooLarge) => return Err(ArtifactError::DigestMismatch),
                    Err(error) => return Err(error),
                };
                if existing.len() != bytes.len() || sha256_hex(&existing) != digest {
                    return Err(ArtifactError::DigestMismatch);
                }
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(ArtifactError::Io),
        }
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp = dir.join(format!(".tmp-{digest}-{}-{sequence}", std::process::id()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|_| ArtifactError::Io)?;
        let write_result = (|| -> Result<(), ArtifactError> {
            file.write_all(bytes).map_err(|_| ArtifactError::Io)?;
            file.sync_all().map_err(|_| ArtifactError::Io)
        })();
        drop(file);
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp);
            return Err(error);
        }
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    let _ = fs::remove_file(&temp);
                    return Err(ArtifactError::UnsafePath);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => {
                let _ = fs::remove_file(&temp);
                return Err(ArtifactError::Io);
            }
        }
        if fs::rename(&temp, &target).is_err() {
            let _ = fs::remove_file(&temp);
            // A concurrent writer may have completed first; accept only exact bytes.
            let existing =
                read_bounded_file(&target, bytes.len()).map_err(|_| ArtifactError::Io)?;
            if existing.len() == bytes.len() && sha256_hex(&existing) == digest {
                return Ok(());
            }
            return Err(ArtifactError::DigestMismatch);
        }
        Ok(())
    }

    fn read_content(
        &self,
        subdir: &str,
        digest: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, ArtifactError> {
        if !valid_digest(digest) {
            return Err(ArtifactError::InvalidDigest);
        }
        let dir = self.existing_content_dir(subdir)?;
        let path = dir.join(format!("{digest}.bin"));
        let meta = fs::symlink_metadata(&path).map_err(map_io)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(ArtifactError::UnsafePath);
        }
        if meta.len() == 0 {
            return Err(ArtifactError::TooLarge);
        }
        if meta.len() > max_bytes as u64 {
            return Err(ArtifactError::TooLarge);
        }
        let bytes = read_bounded_file(&path, max_bytes)?;
        if bytes.is_empty() {
            return Err(ArtifactError::TooLarge);
        }
        if sha256_hex(&bytes) != digest {
            return Err(ArtifactError::DigestMismatch);
        }
        Ok(bytes)
    }

    pub(crate) fn put_archive(
        &self,
        bytes: &[u8],
        kind: PackageKind,
    ) -> Result<String, ArtifactError> {
        if bytes.is_empty() || bytes.len() > kind.max_bytes() {
            return Err(ArtifactError::TooLarge);
        }
        let digest = sha256_hex(bytes);
        self.write_content(ARCHIVES_DIR, &digest, bytes)?;
        Ok(digest)
    }

    pub(crate) fn put_module(
        &self,
        bytes: &[u8],
        kind: PackageKind,
    ) -> Result<String, ArtifactError> {
        let limit = module_limit(kind);
        if bytes.is_empty() || bytes.len() > limit {
            return Err(ArtifactError::TooLarge);
        }
        let digest = sha256_hex(bytes);
        self.write_content(MODULES_DIR, &digest, bytes)?;
        Ok(digest)
    }

    pub(crate) fn read_archive(
        &self,
        digest: &str,
        kind: PackageKind,
    ) -> Result<Vec<u8>, ArtifactError> {
        self.read_content(ARCHIVES_DIR, digest, kind.max_bytes())
    }

    pub(crate) fn read_module(
        &self,
        digest: &str,
        kind: PackageKind,
    ) -> Result<Vec<u8>, ArtifactError> {
        self.read_content(MODULES_DIR, digest, module_limit(kind))
    }

    pub(crate) fn verify_archive(
        &self,
        digest: &str,
        expected_bytes: u64,
        kind: PackageKind,
    ) -> Result<(), ArtifactError> {
        let bytes = self.read_archive(digest, kind)?;
        if bytes.len() as u64 != expected_bytes {
            return Err(ArtifactError::LengthMismatch);
        }
        Ok(())
    }

    pub(crate) fn verify_module(
        &self,
        digest: &str,
        expected_bytes: u64,
        kind: PackageKind,
    ) -> Result<(), ArtifactError> {
        let bytes = self.read_module(digest, kind)?;
        if bytes.len() as u64 != expected_bytes {
            return Err(ArtifactError::LengthMismatch);
        }
        Ok(())
    }
}

// Keep the bounded read path and digest recomputation together; callers can
// rely on `read_*`/`verify_*` never returning unverified bytes.

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn sha(bytes: &[u8]) -> String {
        sha256_hex(bytes)
    }

    #[test]
    fn archives_and_modules_are_content_addressed_and_verified() {
        let dir = tempfile::tempdir().unwrap();
        let store = ArtifactStore::new(dir.path());
        let archive = b"approved-archive-fixture";
        let module = b"\0asm\x01\0\0\0";
        let archive_digest = store
            .put_archive(archive, PackageKind::ProviderWasm)
            .unwrap();
        let module_digest = store.put_module(module, PackageKind::ProviderWasm).unwrap();
        assert_eq!(archive_digest, sha(archive));
        assert_eq!(module_digest, sha(module));
        assert!(valid_digest(&archive_digest));
        assert!(store
            .root()
            .join("archives")
            .join(format!("{archive_digest}.bin"))
            .is_file());
        assert!(store
            .root()
            .join("modules")
            .join(format!("{module_digest}.bin"))
            .is_file());
        assert_eq!(
            store
                .read_archive(&archive_digest, PackageKind::ProviderWasm)
                .unwrap(),
            archive
        );
        assert_eq!(
            store
                .read_module(&module_digest, PackageKind::ProviderWasm)
                .unwrap(),
            module
        );
        store
            .verify_archive(
                &archive_digest,
                archive.len() as u64,
                PackageKind::ProviderWasm,
            )
            .unwrap();
        store
            .verify_module(
                &module_digest,
                module.len() as u64,
                PackageKind::ProviderWasm,
            )
            .unwrap();
        assert!(matches!(
            store.verify_archive(
                &archive_digest,
                archive.len() as u64 + 1,
                PackageKind::ProviderWasm
            ),
            Err(ArtifactError::LengthMismatch)
        ));
        // Idempotent rewrite of identical content.
        assert_eq!(
            store
                .put_archive(archive, PackageKind::ProviderWasm)
                .unwrap(),
            archive_digest
        );
    }

    #[test]
    fn tampered_or_missing_artifacts_are_rejected_on_read() {
        let dir = tempfile::tempdir().unwrap();
        let store = ArtifactStore::new(dir.path());
        let archive = b"approved-archive-fixture";
        let module = b"\0asm\x01\0\0\0";
        let archive_digest = store
            .put_archive(archive, PackageKind::ProviderWasm)
            .unwrap();
        let module_digest = store.put_module(module, PackageKind::ProviderWasm).unwrap();
        let module_path = store
            .root()
            .join("modules")
            .join(format!("{module_digest}.bin"));
        fs::write(&module_path, b"tampered-module!!!!").unwrap();
        assert!(matches!(
            store.read_module(&module_digest, PackageKind::ProviderWasm),
            Err(ArtifactError::DigestMismatch)
        ));
        assert!(matches!(
            store.verify_module(
                &module_digest,
                module.len() as u64,
                PackageKind::ProviderWasm
            ),
            Err(ArtifactError::DigestMismatch)
        ));
        // Writes refuse to overwrite a corrupt existing content file.
        assert!(matches!(
            store.put_module(module, PackageKind::ProviderWasm),
            Err(ArtifactError::DigestMismatch)
        ));
        // Truncated archive is detected as a digest mismatch.
        let archive_path = store
            .root()
            .join("archives")
            .join(format!("{archive_digest}.bin"));
        fs::write(&archive_path, &archive[..archive.len() - 1]).unwrap();
        assert!(matches!(
            store.read_archive(&archive_digest, PackageKind::ProviderWasm),
            Err(ArtifactError::DigestMismatch)
        ));
        let missing = sha(b"never-stored");
        assert!(matches!(
            store.read_archive(&missing, PackageKind::ProviderWasm),
            Err(ArtifactError::Missing)
        ));
        assert!(matches!(
            store.read_module(&missing, PackageKind::ProviderWasm),
            Err(ArtifactError::Missing)
        ));
    }

    #[test]
    fn digests_limits_and_unsafe_paths_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let store = ArtifactStore::new(dir.path());
        let bytes = b"fixture";
        let uppercase = "A".repeat(64);
        assert!(matches!(
            store.read_archive(&uppercase, PackageKind::ProviderWasm),
            Err(ArtifactError::InvalidDigest)
        ));
        assert!(matches!(
            store.read_module("../escape", PackageKind::ProviderWasm),
            Err(ArtifactError::InvalidDigest)
        ));
        let over_task_limit = vec![0_u8; module_limit(PackageKind::ScheduledTask) + 1];
        let stored = store
            .put_module(&over_task_limit, PackageKind::ProviderWasm)
            .unwrap();
        assert!(matches!(
            store.read_module(&stored, PackageKind::ScheduledTask),
            Err(ArtifactError::TooLarge)
        ));
        assert!(matches!(
            store.put_module(&over_task_limit, PackageKind::ScheduledTask),
            Err(ArtifactError::TooLarge)
        ));
        // A non-directory where `archives` belongs is rejected without writing.
        let blocked = tempfile::tempdir().unwrap();
        let blocked_store = ArtifactStore::with_root(blocked.path().join("plugin-artifacts"));
        fs::create_dir_all(blocked_store.root()).unwrap();
        fs::write(blocked_store.root().join("archives"), b"not a directory").unwrap();
        assert!(matches!(
            blocked_store.put_archive(bytes, PackageKind::ProviderWasm),
            Err(ArtifactError::UnsafePath)
        ));
        // A symlinked root is rejected.
        #[cfg(unix)]
        {
            let target = tempfile::tempdir().unwrap();
            let link_parent = tempfile::tempdir().unwrap();
            let link = link_parent.path().join("plugin-artifacts");
            std::os::unix::fs::symlink(target.path(), &link).unwrap();
            let symlink_store = ArtifactStore::with_root(link);
            assert!(matches!(
                symlink_store.put_archive(bytes, PackageKind::ProviderWasm),
                Err(ArtifactError::UnsafePath)
            ));
        }
    }
}
