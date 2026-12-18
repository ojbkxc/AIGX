//! Experimental test-only supervisor relay. No AIGX routes or grants.
#[cfg(target_os = "linux")]
mod peer_fixture;

#[cfg(target_os = "linux")]
mod linux {
    use anyhow::{ensure, Context, Result};
    use serde::Deserialize;
    use std::{process::Stdio, time::Duration};
    use tokio::{
        io::{self, AsyncRead, AsyncReadExt, AsyncWriteExt},
        process::{Child, Command},
        time::{timeout, timeout_at, Instant},
    };

    const WORKER: &str = "/codearts-worker";
    const REQUEST_LIMIT: usize = 192;
    const REPLY_LIMIT: usize = 1024;
    // Experimental CI cold-start budget, including Wasmtime compilation.
    const TOTAL: Duration = Duration::from_secs(12);
    const REAP_GRACE: Duration = Duration::from_millis(500);

    async fn read_one(input: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>> {
        let mut frame = Vec::with_capacity(4 + limit);
        input
            .take((5 + limit) as u64)
            .read_to_end(&mut frame)
            .await?;
        ensure!((5..=4 + limit).contains(&frame.len()), "frame size");
        let size = u32::from_be_bytes(frame[..4].try_into()?) as usize;
        ensure!(size == frame.len() - 4, "frame length");
        Ok(frame)
    }

    fn request_nonce(frame: &[u8]) -> Result<&str> {
        let nonce = std::str::from_utf8(&frame[4..])?
            .strip_prefix("{\"v\":1,\"nonce\":\"")
            .and_then(|rest| rest.strip_suffix("\"}"))
            .context("request fields")?;
        ensure!(
            nonce.len() == 32
                && nonce
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "nonce"
        );
        Ok(nonce)
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Reply {
        v: u8,
        nonce: String,
        provider: String,
        label: String,
        advertised_capabilities: u16,
    }

    fn check_reply(frame: &[u8], nonce: &str) -> Result<()> {
        let r: Reply = serde_json::from_slice(&frame[4..])?;
        ensure!(
            r.v == 1 && r.nonce == nonce && r.provider == "codearts",
            "reply identity"
        );
        ensure!(
            !r.label.trim().is_empty()
                && r.label.len() <= 256
                && !r.label.chars().any(char::is_control),
            "reply label"
        );
        ensure!(r.advertised_capabilities <= 128, "reply capability count");
        Ok(())
    }

    fn check_fixture() -> Result<()> {
        ensure!(std::env::args_os().len() == 1, "no args");
        ensure!(
            std::env::var("AIGX_CODEARTS_RELAY_FIXTURE_OCI").as_deref() == Ok("1"),
            "opt-in required"
        );
        let mut interfaces = std::fs::read_dir("/sys/class/net")?;
        ensure!(
            interfaces
                .next()
                .transpose()?
                .is_some_and(|e| e.file_name() == "lo")
                && interfaces.next().is_none(),
            "network isolation required"
        );
        let m = std::fs::symlink_metadata(WORKER)?;
        ensure!(
            m.is_file() && m.permissions().readonly(),
            "worker must be a regular read-only fixture"
        );
        Ok(())
    }

    async fn exchange(child: &mut Child, request: &[u8], nonce: &str) -> Result<Vec<u8>> {
        let mut tx = child.stdin.take().context("worker stdin")?;
        tx.write_all(request).await?;
        tx.shutdown().await?;
        drop(tx);
        let reply = read_one(child.stdout.take().context("worker stdout")?, REPLY_LIMIT).await?;
        check_reply(&reply, nonce)?;
        ensure!(child.wait().await?.success(), "worker failed");
        Ok(reply)
    }

    async fn run() -> Result<()> {
        let deadline = Instant::now() + TOTAL;
        check_fixture()?;
        let request = timeout_at(deadline, read_one(io::stdin(), REQUEST_LIMIT)).await??;
        let nonce = request_nonce(&request)?;
        ensure!(Instant::now() < deadline, "deadline before spawn");
        // The fixture supervisor must close unrelated inherited descriptors and
        // enforce a hard process-tree deadline independently of this relay.
        let mut child = Command::new(WORKER)
            .current_dir("/")
            .env_clear()
            .env("AIGX_PINNED_DISCOVERY_OCI", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let reply = match timeout_at(deadline, exchange(&mut child, &request, nonce)).await {
            Ok(Ok(reply)) => reply,
            failure => {
                if failure.is_err() {
                    eprintln!("CodeArts relay fixture deadline reached before worker completion");
                }
                let _ = child.start_kill();
                ensure!(
                    matches!(timeout(REAP_GRACE, child.wait()).await, Ok(Ok(_))),
                    "reap requires supervisor"
                );
                anyhow::bail!("worker did not complete successfully");
            }
        };
        ensure!(Instant::now() < deadline, "deadline after child exit");
        timeout_at(deadline, async {
            let mut out = io::stdout();
            out.write_all(&reply).await?;
            out.flush().await
        })
        .await??;
        Ok(())
    }

    pub(super) fn run_and_exit() -> ! {
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map(|rt| {
                let result = rt.block_on(run());
                // A blocking stdin helper may otherwise keep the runtime alive
                // after an incomplete request crosses its wall deadline.
                rt.shutdown_background();
                result
            });
        if matches!(result, Ok(Ok(()))) {
            std::process::exit(0);
        }
        eprintln!("CodeArts relay fixture failed");
        std::process::exit(1);
    }
}

#[cfg(target_os = "linux")]
fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(peer_fixture::ARG)) {
        peer_fixture::run_and_exit();
    }
    linux::run_and_exit();
}

#[cfg(not(target_os = "linux"))]
fn main() {
    std::process::exit(1);
}
