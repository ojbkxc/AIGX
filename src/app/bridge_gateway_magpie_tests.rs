//! One fixed, test-only exchange with the host relay for the offline Magpie probe.
use crate::bridge::{ChatChunk, ChatChunkStream, ChatDelta, FinishReason, UsageStats};
use anyhow::{ensure, Context};
use futures::{stream, StreamExt};
use serde::Deserialize;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    time::Duration,
};
use tokio::time::{self, Instant};

const DIRECTORY: &str = "/magpie-fixture-ipc";
const LIMIT: usize = 192;
const PREFIX: usize = 4;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    v: u8,
    nonce: String,
    text: String,
    finish_reason: String,
    usage: ReplyUsage,
    mock_fetches: u8,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
}

fn require_absent(path: &Path) -> anyhow::Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
        Ok(_) => anyhow::bail!("Magpie fixture IPC was not fresh"),
    }
}

fn publish_request(dir: &Path, nonce: &str) -> anyhow::Result<()> {
    let staging = dir.join("request.pending");
    let request = dir.join("request.bin");
    require_absent(&request)?;
    let message = format!(r#"{{"v":1,"nonce":"{nonce}","input":"ping"}}"#);
    ensure!(message.len() <= LIMIT);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o644)
        .open(&staging)?;
    file.write_all(&(message.len() as u32).to_be_bytes())?;
    file.write_all(message.as_bytes())?;
    drop(file);
    // Publish atomically without replacing any existing request.
    fs::hard_link(&staging, &request)?;
    fs::remove_file(staging)?;
    Ok(())
}

fn parse_reply(frame: &[u8], nonce: &str) -> anyhow::Result<Reply> {
    ensure!(
        frame.len() > PREFIX && frame.len() <= PREFIX + LIMIT,
        "invalid reply length"
    );
    let size = u32::from_be_bytes(frame[..PREFIX].try_into()?) as usize;
    ensure!(size == frame.len() - PREFIX, "invalid reply frame");
    let value: Reply =
        serde_json::from_slice(&frame[PREFIX..]).context("invalid Magpie reply JSON")?;
    ensure!(
        value.v == 1 && value.nonce == nonce && value.mock_fetches == 1,
        "invalid probe identity or call count"
    );
    ensure!(
        value.text == "ok" && value.finish_reason == "stop",
        "invalid probe result"
    );
    let usage = &value.usage;
    ensure!(
        (
            usage.prompt_tokens,
            usage.completion_tokens,
            usage.total_tokens
        ) == (2, 1, 3),
        "invalid probe usage"
    );
    Ok(value)
}

async fn await_reply(path: &Path, nonce: &str) -> anyhow::Result<Reply> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        ensure!(
            Instant::now() < deadline,
            "offline Magpie fixture reply timed out"
        );
        match fs::symlink_metadata(path) {
            Ok(metadata) => {
                // Only the trusted relay writes this mount. Bun does not see it.
                ensure!(
                    metadata.is_file() && metadata.len() <= (PREFIX + LIMIT) as u64,
                    "invalid reply file"
                );
                let mut frame = Vec::with_capacity(PREFIX + LIMIT);
                File::open(path)?
                    .take((PREFIX + LIMIT + 1) as u64)
                    .read_to_end(&mut frame)?;
                return parse_reply(&frame, nonce);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                time::sleep_until((Instant::now() + Duration::from_millis(20)).min(deadline)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub(super) fn truncated_mode() -> bool {
    Path::new(DIRECTORY).join("truncated-mode").is_file()
}

pub(super) fn assert_truncated_reply() -> anyhow::Result<()> {
    let mut frame = Vec::new();
    File::open(Path::new(DIRECTORY).join("reply.bin"))?
        .take((PREFIX + LIMIT + 1) as u64)
        .read_to_end(&mut frame)?;
    ensure!(frame.len() > PREFIX && frame.len() < PREFIX + LIMIT);
    let declared = u32::from_be_bytes(frame[..PREFIX].try_into()?) as usize;
    ensure!(
        declared == frame.len() - PREFIX + 1,
        "fixture reply was not exactly one byte short"
    );
    Ok(())
}

pub(super) async fn fixture_stream(model: &str) -> anyhow::Result<ChatChunkStream> {
    super::require_network_isolation()?;
    let dir = Path::new(DIRECTORY);
    ensure!(
        fs::symlink_metadata(dir)?.is_dir(),
        "invalid Magpie fixture mount"
    );
    let reply_path = dir.join("reply.bin");
    require_absent(&reply_path)?;
    let nonce = format!("{:016x}", rand::random::<u64>());
    publish_request(dir, &nonce)?;
    let reply = await_reply(&reply_path, &nonce).await?;
    let finish_reason = match reply.finish_reason.as_str() {
        "stop" => FinishReason::Stop,
        _ => anyhow::bail!("unrecognized probe finish"),
    };
    let usage = UsageStats {
        prompt_tokens: reply.usage.prompt_tokens,
        completion_tokens: reply.usage.completion_tokens,
        total_tokens: reply.usage.total_tokens,
        ..Default::default()
    };
    let id = format!("fixture-magpie-{nonce}");
    let chunks = [
        Ok(ChatChunk {
            id: id.clone(),
            model: model.to_owned(),
            delta: ChatDelta {
                content: Some(reply.text),
                ..Default::default()
            },
            finish_reason: None,
            usage: None,
        }),
        Ok(ChatChunk {
            id,
            model: model.to_owned(),
            delta: ChatDelta::default(),
            finish_reason: Some(finish_reason),
            usage: Some(usage),
        }),
    ];
    Ok(stream::iter(chunks).boxed())
}
