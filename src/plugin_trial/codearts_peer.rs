//! Fixed Linux CodeArts peer identity. Not a readiness or worker-exit attestation.
use std::{
    fs, io,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::Path,
    time::Duration,
};
use tokio::net::UnixStream;

const ROOT: &str = "/";
const RUN: &str = "/run";
const DIRECTORY: &str = "/run/aigx-codearts-preview";
const SOCKET: &str = "/run/aigx-codearts-preview/relay.sock";
const CONNECT_BUDGET: Duration = Duration::from_millis(500);

fn refused() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "CodeArts relay peer refused",
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Stamp {
    dev: u64,
    ino: u64,
    uid: u32,
    gid: u32,
    mode: u32,
}

impl From<fs::Metadata> for Stamp {
    fn from(m: fs::Metadata) -> Self {
        Self {
            dev: m.dev(),
            ino: m.ino(),
            uid: m.uid(),
            gid: m.gid(),
            mode: m.mode(),
        }
    }
}

fn root_directory(path: &Path) -> io::Result<Stamp> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || meta.uid() != 0 || meta.mode() & 0o022 != 0 {
        return Err(refused());
    }
    Ok(meta.into())
}

fn relay_directory(path: &Path, uid: u32, gid: u32) -> io::Result<Stamp> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir()
        || meta.uid() != uid
        || meta.gid() != gid
        || !matches!(meta.mode() & 0o7777, 0o750 | 0o2750)
    {
        return Err(refused());
    }
    Ok(meta.into())
}

fn socket_stamp(path: &Path, uid: u32, gid: u32) -> io::Result<Stamp> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.file_type().is_socket()
        || meta.uid() != uid
        || meta.gid() != gid
        || meta.mode() & 0o7777 != 0o660
    {
        return Err(refused());
    }
    Ok(meta.into())
}

fn snapshot(uid: u32, gid: u32) -> io::Result<[Stamp; 4]> {
    Ok([
        root_directory(Path::new(ROOT))?,
        root_directory(Path::new(RUN))?,
        relay_directory(Path::new(DIRECTORY), uid, gid)?,
        socket_stamp(Path::new(SOCKET), uid, gid)?,
    ])
}

fn allowed_identity(relay: u32, group: u32, own: u32) -> bool {
    relay != 0 && group != 0 && own != 0 && relay != own
}

pub(super) struct VerifiedPeer(UnixStream);
impl VerifiedPeer {
    pub(super) fn into_stream(self) -> UnixStream {
        self.0
    }
}

/// Requires a stable local /run and an operator-provisioned relay account not
/// shared by unrelated workloads. Access group is not the peer's primary GID.
/// The listener must bind under the dedicated UID itself (not a root socket).
pub(super) async fn connect_verified(uid: u32, gid: u32) -> io::Result<VerifiedPeer> {
    let (a, _b) = UnixStream::pair()?;
    if !allowed_identity(uid, gid, a.peer_cred()?.uid()) {
        return Err(refused());
    }
    tokio::time::timeout(CONNECT_BUDGET, async {
        let before = tokio::task::spawn_blocking(move || snapshot(uid, gid))
            .await
            .map_err(|_| refused())??;
        let stream = UnixStream::connect(SOCKET).await?;
        let peer = stream.peer_cred()?;
        if peer.uid() != uid || !peer.pid().is_some_and(|pid| pid > 0) {
            return Err(refused());
        }
        let after = tokio::task::spawn_blocking(move || snapshot(uid, gid))
            .await
            .map_err(|_| refused())??;
        if before != after {
            return Err(refused());
        }
        Ok(VerifiedPeer(stream))
    })
    .await
    .map_err(|_| {
        io::Error::new(
            io::ErrorKind::TimedOut,
            "CodeArts relay peer check timed out",
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::{
        fs::{symlink, PermissionsExt},
        net::UnixListener,
    };

    #[test]
    fn identity_refuses_root_or_shared_runtime() {
        assert!(allowed_identity(1200, 1300, 1400));
        assert!(!allowed_identity(0, 1300, 1400));
        assert!(!allowed_identity(1200, 0, 1400));
        assert!(!allowed_identity(1200, 1300, 0));
        assert!(!allowed_identity(1200, 1300, 1200));
    }

    #[test]
    fn socket_modes_symlinks_and_replacement_are_discriminated() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o750))?;
        let path = dir.path().join("relay.sock");
        let replaced = dir.path().join("second.sock");
        let _listener = UnixListener::bind(&path)?;
        let metadata = fs::symlink_metadata(&path)?;
        let (uid, gid) = (metadata.uid(), metadata.gid());
        assert!(relay_directory(dir.path(), uid, gid).is_ok());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o660))?;
        let first = socket_stamp(&path, uid, gid)?;
        let alias = dir.path().join("alias.sock");
        symlink(&path, &alias)?;
        assert!(socket_stamp(&alias, uid, gid).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666))?;
        assert!(socket_stamp(&path, uid, gid).is_err());
        let _later = UnixListener::bind(&replaced)?;
        fs::set_permissions(&replaced, fs::Permissions::from_mode(0o660))?;
        fs::rename(&replaced, &path)?;
        assert_ne!(first, socket_stamp(&path, uid, gid)?);
        Ok(())
    }

    #[tokio::test]
    async fn refusal_of_own_uid_precedes_fixed_socket_lookup() -> io::Result<()> {
        let (a, _b) = UnixStream::pair()?;
        let uid = a.peer_cred()?.uid();
        assert!(matches!(connect_verified(uid, 1300).await, Err(error)
            if error.kind() == io::ErrorKind::PermissionDenied));
        // Unwrapping a boundary object itself does not attest liveness or readiness.
        drop(VerifiedPeer(a).into_stream());
        Ok(())
    }
}
