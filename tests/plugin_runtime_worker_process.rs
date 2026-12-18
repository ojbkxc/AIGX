//! Real process-isolation acceptance for `--internal-aigx-plugin-worker-v1`.
//!
//! Spawns the actual `aigx` binary with a cleared environment, performs the
//! bounded IPC handshake and runs a synthetic QuickJS task to prove that the
//! worker dispatch, QuickJS sandbox and stdin/stdout frames work end to end.

use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time::{timeout, Instant};

const WORKER_ARG: &str = "--internal-aigx-plugin-worker-v1";

async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &Value) {
    let body = serde_json::to_vec(frame).expect("encode frame");
    let length = u32::try_from(body.len()).expect("frame length");
    writer.write_all(&length.to_be_bytes()).await.unwrap();
    writer.write_all(&body).await.unwrap();
    writer.flush().await.unwrap();
}

async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Value, String> {
    let mut prefix = [0u8; 4];
    reader
        .read_exact(&mut prefix)
        .await
        .map_err(|error| format!("frame prefix: {error}"))?;
    let length = u32::from_be_bytes(prefix) as usize;
    if length == 0 || length > 256 * 1024 * 1024 {
        return Err(format!("invalid frame length {length}"));
    }
    let mut body = vec![0u8; length];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|error| format!("frame body: {error}"))?;
    serde_json::from_slice(&body).map_err(|error| format!("frame JSON: {error}"))
}

async fn spawn_worker() -> (Child, ChildStdin, ChildStdout) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_aigx"))
        .arg(WORKER_ARG)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn aigx worker");
    let stdin = child.stdin.take().expect("worker stdin");
    let stdout = child.stdout.take().expect("worker stdout");
    (child, stdin, stdout)
}

async fn wait_child(mut child: Child) -> std::process::ExitStatus {
    timeout(Duration::from_secs(10), child.wait())
        .await
        .expect("worker exit timeout")
        .expect("worker wait")
}

#[tokio::test]
async fn worker_process_handshake_and_quickjs_task_roundtrip() {
    let (child, mut stdin, mut stdout) = spawn_worker().await;
    let nonce = 0x51a7u64;
    write_frame(
        &mut stdin,
        &json!({"type": "hello", "protocol": 1, "nonce": nonce}),
    )
    .await;

    let ack = timeout(Duration::from_secs(5), read_frame(&mut stdout))
        .await
        .expect("hello_ack timeout")
        .expect("hello_ack frame");
    assert_eq!(ack["type"], json!("hello_ack"));
    assert_eq!(ack["protocol"], json!(1));
    assert_eq!(ack["nonce"], json!(nonce));

    let script = "/* @agent2api-task-plugin\n{\
        \"id\":\"worker-task\",\"name\":\"Worker Task\",\"version\":\"1.0.0\",\
        \"defaultTimeout\":5,\"permissions\":{\"domains\":[],\"notify\":false}}\n*/\n\
        export async function onSchedule(ctx) { return { ok: true, form: ctx.form.value }; }";
    let run = json!({
        "type": "run",
        "protocol": 1,
        "nonce": nonce,
        "job": {
            "family": "quickjs_task",
            "policy": {
                "family": "quickjs_task",
                "capabilities": [],
                "origins": [],
                "task_domains": [],
                "allowed_roots": [],
                "notify": false,
                "captcha": false,
                "memory_mib": 32,
                "concurrency": 1
            },
            "limits": {
                "memory_bytes": 32 * 1024 * 1024usize,
                "tables": 0,
                "table_elements": 0,
                "stack_bytes": 512 * 1024usize,
                "fuel": 0,
                "timeout": {"secs": 5, "nanos": 0},
                "max_message_bytes": 2 * 1024 * 1024usize,
                "max_host_call_bytes": 2 * 1024 * 1024usize,
                "max_host_calls": 1024,
                "max_output_bytes": 2 * 1024 * 1024usize,
                "max_concurrency": 1
            },
            "payload": {
                "kind": "task",
                "script": script,
                "action": null,
                "form": {"value": "from-form"},
                "task": {"id": "job-1"},
                "initial_storage": {}
            }
        }
    });
    write_frame(&mut stdin, &run).await;

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut output: Option<Value> = None;
    let mut terminated = false;
    while !terminated {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let frame = timeout(remaining, read_frame(&mut stdout))
            .await
            .expect("worker terminal frame timeout")
            .expect("worker frame");
        match frame["type"].as_str() {
            Some("heartbeat") => {}
            Some("output") => {
                output = Some(frame["result"].clone());
            }
            Some("terminated") => {
                terminated = true;
            }
            Some("failed") => panic!("worker reported failure: {frame}"),
            other => panic!("unexpected worker frame {other:?}: {frame}"),
        }
    }
    assert_eq!(output, Some(json!({"ok": true, "form": "from-form"})));

    drop(stdin);
    let status = wait_child(child).await;
    assert!(status.success(), "worker exit status: {status}");
}

#[tokio::test]
async fn worker_process_rejects_bad_handshake_protocol() {
    let (child, mut stdin, mut stdout) = spawn_worker().await;
    write_frame(
        &mut stdin,
        &json!({"type": "hello", "protocol": 2, "nonce": 7}),
    )
    .await;
    drop(stdin);
    // Worker must never emit hello_ack for a mismatched protocol.
    let mut prefix = [0u8; 4];
    let result = timeout(Duration::from_secs(5), stdout.read_exact(&mut prefix))
        .await
        .expect("worker exit timeout");
    assert!(result.is_err(), "worker unexpectedly wrote a frame");
    let status = wait_child(child).await;
    assert!(!status.success(), "bad handshake should exit non-zero");
}
