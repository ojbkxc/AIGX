//! Compile-time opt-in, built-in administrator self-test only.
//! This worker does not load plugins or read user input, credentials or files.
use anyhow::{anyhow, ensure, Context, Result};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io::{Read, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(crate) mod grant;

#[cfg(all(test, feature = "sqlite-kv"))]
pub(crate) mod codearts_controller_fixture;

#[cfg(test)]
mod codearts_relay;

#[cfg(all(test, target_os = "linux"))]
mod codearts_peer;

#[cfg(all(test, feature = "sqlite-kv"))]
mod codearts_grant;

const MAX_FRAME: usize = 192;
const ARG: &str = "--internal-aigx-plugin-trial-v1";
const VERSION: u8 = 1;
const FIXTURE: &str = "builtin-fixture-v1";
static TRIAL: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    protocol: u8,
    fixture: String,
    nonce: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Event {
    Ready,
    Heartbeat,
    FixtureText,
    Done,
}
const EVENTS: [Event; 4] = [
    Event::Ready,
    Event::Heartbeat,
    Event::FixtureText,
    Event::Done,
];

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    protocol: u8,
    nonce: u64,
    event: Event,
}

#[derive(Serialize)]
pub(crate) struct Summary {
    pub(crate) fixture: &'static str,
    pub(crate) protocol: u8,
    pub(crate) heartbeats: u8,
    pub(crate) output: &'static str,
    pub(crate) terminated: bool,
}

pub(crate) fn worker_mode() -> bool {
    let mut args = std::env::args_os().skip(1);
    args.next().is_some_and(|arg| arg == ARG) && args.next().is_none()
}

pub(crate) fn enabled() -> bool {
    std::env::var_os("AIGX_ENABLE_BUILTIN_PLUGIN_TRIAL").is_some_and(|value| value == "1")
}

fn frame_size(prefix: [u8; 4]) -> Result<usize> {
    let length = u32::from_be_bytes(prefix) as usize;
    ensure!(
        (1..=MAX_FRAME).contains(&length),
        "invalid trial frame size"
    );
    Ok(length)
}

fn encode(item: &impl Serialize) -> Result<Vec<u8>> {
    let mut frame = vec![0; 4];
    serde_json::to_writer(&mut frame, item)?;
    let length = u32::try_from(frame.len() - 4)?;
    let prefix = length.to_be_bytes();
    frame_size(prefix)?;
    frame[..4].copy_from_slice(&prefix);
    Ok(frame)
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    ensure!(
        bytes.first() == Some(&b'{'),
        "trial frame must be a JSON object"
    );
    serde_json::from_slice(bytes).map_err(|_| anyhow!("malformed trial frame"))
}

fn process_worker(mut input: impl Read, mut output: impl Write) -> Result<()> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix)?;
    let mut bytes = [0; MAX_FRAME];
    let length = frame_size(prefix)?;
    input.read_exact(&mut bytes[..length])?;
    ensure!(input.read(&mut [0; 1])? == 0, "trailing trial input");
    let request: Request = decode(&bytes[..length])?;
    ensure!(
        request.protocol == VERSION && request.fixture == FIXTURE,
        "unknown trial protocol or fixture"
    );
    for event in EVENTS {
        output.write_all(&encode(&Reply {
            protocol: VERSION,
            nonce: request.nonce,
            event,
        })?)?;
    }
    output.flush()?;
    Ok(())
}

pub(crate) fn run_worker() -> Result<()> {
    process_worker(std::io::stdin().lock(), std::io::stdout().lock())
}

async fn recv(mut input: impl AsyncRead + Unpin) -> Result<Reply> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix).await?;
    let mut bytes = [0; MAX_FRAME];
    let length = frame_size(prefix)?;
    input.read_exact(&mut bytes[..length]).await?;
    decode(&bytes[..length])
}

// Split out validation so malformed, reordered, replayed and extra frames
// can be tested without a child. No result escapes unless all frames match.
async fn read_replies(mut output: impl AsyncRead + Unpin, nonce: u64) -> Result<Summary> {
    for expected in EVENTS {
        let reply = recv(&mut output).await?;
        ensure!(
            reply
                == Reply {
                    protocol: VERSION,
                    nonce,
                    event: expected
                },
            "invalid trial reply"
        );
    }
    ensure!(output.read(&mut [0; 1]).await? == 0, "trailing trial reply");
    Ok(Summary {
        fixture: FIXTURE,
        protocol: VERSION,
        heartbeats: 1,
        output: "builtin fixture completed",
        terminated: true,
    })
}

async fn send_request(mut input: impl AsyncWrite + Unpin, nonce: u64) -> Result<()> {
    let request = Request {
        protocol: VERSION,
        fixture: FIXTURE.into(),
        nonce,
    };
    input.write_all(&encode(&request)?).await?;
    input.shutdown().await?;
    Ok(())
}

fn spawn_worker() -> Result<tokio::process::Child> {
    use std::process::Stdio;
    // Linux procfs names the already-running installation, with no caller path.
    tokio::process::Command::new("/proc/self/exe")
        .arg(ARG)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("could not start built-in trial")
}

#[cfg(test)]
pub(crate) async fn run_mounted_fixture_child() -> Result<Summary> {
    use std::process::Stdio;
    // Only the network-isolated test harness mounts this exact executable.
    let child = tokio::process::Command::new("/aigx-fixture-worker")
        .arg(ARG)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    finish(child).await
}

async fn finish(mut child: tokio::process::Child) -> Result<Summary> {
    use std::time::Duration;
    let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
        crate::plugin_runtime::supervisor::reap_trial_worker(&mut child).await?;
        anyhow::bail!("trial stdio unavailable");
    };
    // Owned worker only, unique across attempts; no caller-supplied values.
    let nonce: u64 = rand::random();
    let result = tokio::time::timeout(Duration::from_secs(2), async {
        send_request(input, nonce).await?;
        let summary = read_replies(output, nonce).await?;
        ensure!(child.wait().await?.success(), "trial worker failed");
        Ok::<_, anyhow::Error>(summary)
    })
    .await;
    match result {
        Ok(Ok(value)) => Ok(value),
        Err(_) | Ok(Err(_)) => {
            // Explicitly reap after errors. kill_on_drop covers route cancellation.
            crate::plugin_runtime::supervisor::reap_trial_worker(&mut child).await?;
            Err(anyhow!("built-in trial did not complete"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn verifies_exact_protocol_and_terminal() {
        let request = encode(&Request {
            protocol: VERSION,
            fixture: FIXTURE.into(),
            nonce: 17,
        })
        .unwrap();
        let mut output = Vec::new();
        process_worker(request.as_slice(), &mut output).unwrap();
        let summary = read_replies(output.as_slice(), 17).await.unwrap();
        assert_eq!(summary.heartbeats, 1);
        assert!(summary.terminated);
        assert!(read_replies(output.as_slice(), 18).await.is_err());
        assert!(read_replies(&output[..output.len() - 1], 17).await.is_err());
        let mut extra = output;
        extra.push(0);
        assert!(read_replies(extra.as_slice(), 17).await.is_err());
        let mut pipelined = request;
        pipelined.push(0);
        assert!(process_worker(pipelined.as_slice(), Vec::new()).is_err());
    }
}
