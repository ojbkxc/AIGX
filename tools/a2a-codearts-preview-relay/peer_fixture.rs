//! Explicit disposable Linux probe-only listener. No worker execution or grants.
use anyhow::{ensure, Context, Result};
use std::{
    ffi::OsStr,
    fs::{self, Metadata, Permissions},
    io::{self, Write},
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    time::timeout,
};

pub(super) const ARG: &str = "--ci-probe-peer-v1";
const DIR: &str = "/run/aigx-codearts-preview";
const SOCKET: &str = "/run/aigx-codearts-preview/relay.sock";
const LISTENER_UID: u32 = 65533;
const ACCESS_GID: u32 = 65534;
const WRONG_UID: u32 = 65532;
const CLIENT_UID: u32 = 65534;
const TOTAL: Duration = Duration::from_secs(25);
const FRAME_IO: Duration = Duration::from_secs(2);
const REQUEST_MAX: usize = 192;
const REPLY_MAX: usize = 1024;

fn identity(m: &Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}
fn expected_dir(path: &str, mode: Option<u32>) -> Result<Metadata> {
    let m = fs::symlink_metadata(path)?;
    ensure!(m.is_dir(), "directory type");
    if let Some(mode) = mode {
        ensure!(
            (m.uid(), m.gid(), m.mode() & 0o7777) == (LISTENER_UID, ACCESS_GID, mode),
            "leaf ownership or mode"
        );
    } else {
        ensure!(m.uid() == 0 && m.mode() & 0o022 == 0, "unsafe parent");
    }
    Ok(m)
}
fn endpoint() -> Result<Metadata> {
    let m = fs::symlink_metadata(SOCKET)?;
    ensure!(
        m.file_type().is_socket() && (m.uid(), m.gid()) == (LISTENER_UID, ACCESS_GID),
        "endpoint ownership or type"
    );
    Ok(m)
}
fn verify_endpoint(dir_id: (u64, u64), socket_id: (u64, u64)) -> Result<()> {
    let m = endpoint()?;
    ensure!(
        identity(&expected_dir(DIR, Some(0o750))?) == dir_id
            && identity(&m) == socket_id
            && m.mode() & 0o7777 == 0o660,
        "endpoint changed"
    );
    Ok(())
}
fn check_context() -> Result<()> {
    let args: Vec<_> = std::env::args_os().collect();
    ensure!(args.len() == 2 && args[1] == OsStr::new(ARG), "mode");
    ensure!(
        std::env::var("AIGX_CODEARTS_RELAY_PEER_FIXTURE_OCI").as_deref() == Ok("1"),
        "fixture opt-in"
    );
    let (local, _other) = UnixStream::pair()?;
    let cred = local.peer_cred()?;
    ensure!(
        (cred.uid(), cred.gid()) == (LISTENER_UID, ACCESS_GID),
        "dedicated listener UID or GID"
    );
    let mut links = fs::read_dir("/sys/class/net")?;
    ensure!(
        links
            .next()
            .transpose()?
            .is_some_and(|e| e.file_name() == "lo")
            && links.next().is_none(),
        "offline fixture only"
    );
    Ok(())
}
fn verify_caller(stream: &UnixStream, uid: u32) -> Result<()> {
    let cred = stream.peer_cred()?;
    ensure!(
        (cred.uid(), cred.gid()) == (uid, ACCESS_GID) && cred.pid().is_some_and(|pid| pid > 0),
        "unexpected peer or order"
    );
    Ok(())
}
async fn probe_nonce(stream: &mut UnixStream) -> Result<String> {
    let mut buf = Vec::with_capacity(REQUEST_MAX + 4);
    stream
        .take((REQUEST_MAX + 5) as u64)
        .read_to_end(&mut buf)
        .await?;
    ensure!((5..=REQUEST_MAX + 4).contains(&buf.len()), "request size");
    ensure!(
        u32::from_be_bytes(buf[..4].try_into()?) as usize == buf.len() - 4,
        "one request frame"
    );
    let n = std::str::from_utf8(&buf[4..])?
        .strip_prefix("{\"v\":1,\"probe\":\"codearts.provider.info\",\"nonce\":\"")
        .and_then(|s| s.strip_suffix("\"}"))
        .context("probe only")?;
    ensure!(
        n.len() == 32
            && n.bytes()
                .all(|x| x.is_ascii_digit() || (b'a'..=b'f').contains(&x)),
        "nonce format"
    );
    Ok(n.to_owned())
}
fn report(message: &str) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{message}")?;
    out.flush()?;
    Ok(())
}
async fn run() -> Result<()> {
    check_context()?;
    expected_dir("/", None)?;
    expected_dir("/run", None)?;
    let dir_id = identity(&expected_dir(DIR, Some(0o700))?);
    let listener = UnixListener::bind(SOCKET)?;
    let socket_id = identity(&endpoint()?);
    fs::set_permissions(SOCKET, Permissions::from_mode(0o660))?;
    ensure!(
        identity(&expected_dir(DIR, Some(0o700))?) == dir_id && identity(&endpoint()?) == socket_id,
        "socket publication raced"
    );
    fs::set_permissions(DIR, Permissions::from_mode(0o750))?;
    verify_endpoint(dir_id, socket_id)?;
    report("codearts-peer-probe-fixture-bound")?;

    let (wrong, _) = listener.accept().await?;
    verify_endpoint(dir_id, socket_id)?;
    verify_caller(&wrong, WRONG_UID)?;
    drop(wrong); // refuse before polling read; no success frame
    let (mut right, _) = listener.accept().await?;
    drop(listener);
    verify_endpoint(dir_id, socket_id)?;
    verify_caller(&right, CLIENT_UID)?;
    let nonce = timeout(FRAME_IO, probe_nonce(&mut right)).await??;
    verify_endpoint(dir_id, socket_id)?;
    let body = serde_json::to_vec(&serde_json::json!({
        "v":1, "probe":"codearts.provider.info", "nonce":nonce,
        "fixture":"separate-uid-no-worker-v1", "worker_started":false
    }))?;
    ensure!((1..=REPLY_MAX).contains(&body.len()), "reply size");
    timeout(FRAME_IO, async {
        right.write_all(&(body.len() as u32).to_be_bytes()).await?;
        right.write_all(&body).await?;
        right.shutdown().await
    })
    .await??;
    report("codearts-peer-probe-fixture-verified wrong_uid_refusals=1 probe_frames=1 child_start_attempts=0")?;
    // Do not unlink shared paths; the test supervisor reaps the entire fixture.
    Ok(())
}
pub(super) fn run_and_exit() -> ! {
    let outcome = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map(|rt| {
            let result = rt.block_on(async { timeout(TOTAL, run()).await });
            rt.shutdown_background();
            result
        });
    if matches!(outcome, Ok(Ok(Ok(())))) {
        std::process::exit(0);
    }
    eprintln!("CodeArts peer probe fixture failed");
    std::process::exit(1);
}
