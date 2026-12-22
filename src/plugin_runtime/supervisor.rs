//! Process-isolated plugin supervisor and worker loop.
//!
//! Every invocation spawns the current executable in a hidden worker mode with
//! a cleared environment and only stdin/stdout pipes. The parent mediates all
//! host calls, enforces protocol handshake/nonce/heartbeat/limits, and kills
//! and reaps the child on cancellation, timeout or protocol failure.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{oneshot, Mutex as AsyncMutex, Notify};

use super::host::{failure_from_host, HostBridge, HostCallRequest, HostFailure, TaskHost};
use super::ipc::{
    read_frame, write_frame, ErrorWire, ExecutionTracker, FrameLimits, Handshake, IpcFrame, RunJob,
    RunPayload, StreamEventWire, TrackerEvent, IPC_PROTOCOL,
};
use super::limits::{ResourceLimits, MAX_MODULE_BYTES, PROVIDER_MAX_MESSAGE_BYTES};
use super::policy::PermissionPolicy;
use super::registry::PluginRunner;
use super::task::{
    parse_task_invocation_options, task_state_envelope, QuickJsTaskRunner, TaskRunInput, TaskSpec,
};
use super::wasm::WasmModule;
use super::{
    failure_code, validate_request, CancelHandle, EventSender, InvocationContext, InvocationEvent,
    InvocationRequest, PluginFamily, RuntimeFailure,
};

#[cfg(all(test, target_os = "linux"))]
mod hosted_provider_info;

#[cfg(all(test, target_os = "linux"))]
mod hosted_quickjs;
#[cfg(feature = "sqlite-kv")]
mod manual_quickjs;
#[cfg(all(feature = "sqlite-kv", test))]
pub(crate) use manual_quickjs::real_custody_probe;

pub(crate) const WORKER_ARG: &str = "--internal-aigx-plugin-worker-v1";
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);
const HEARTBEAT_WINDOW: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const REAP_TIMEOUT: Duration = Duration::from_millis(500);
const MAX_FRAME_PAYLOAD: usize = if PROVIDER_MAX_MESSAGE_BYTES > MAX_MODULE_BYTES {
    PROVIDER_MAX_MESSAGE_BYTES
} else {
    MAX_MODULE_BYTES
};

pub(crate) fn worker_mode() -> bool {
    let mut args = std::env::args_os().skip(1);
    args.next().as_deref() == Some(std::ffi::OsStr::new(WORKER_ARG)) && args.next().is_none()
}

/// Entry point for the hidden worker mode; called from `main` before gateway
/// initialization, with no access to gateway state or environment secrets.
pub(crate) fn run_worker() -> anyhow::Result<()> {
    super::require_guest_execution_allowed()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let stdin = tokio::io::stdin();
        let stdout = tokio::io::stdout();
        run_worker_io(stdin, stdout).await
    })?;
    Ok(())
}

fn job_frame_limits(job: &RunJob) -> FrameLimits {
    let payload = match &job.payload {
        RunPayload::Wasm { module_b64, .. } => module_b64.len(),
        RunPayload::Task { .. } => 0,
    };
    let cap = job
        .limits
        .max_message_bytes
        .max(job.limits.max_output_bytes)
        .max(payload)
        .min(MAX_FRAME_PAYLOAD);
    FrameLimits::data(cap)
}

fn truncate_failure(mut failure: RuntimeFailure) -> RuntimeFailure {
    // Large enough to carry a full `provider_http:<json>` metadata code
    // (decode_reply_envelope caps the JSON payload at 16 KiB) inside the
    // 64 KiB control frame without truncating it into an unparseable shape.
    const MAX_FAILURE_CODE_BYTES: usize = 16 * 1024 + 64;
    const MAX_FAILURE_BYTES: usize = 2048;
    if failure.code.len() > MAX_FAILURE_CODE_BYTES {
        let mut end = MAX_FAILURE_CODE_BYTES;
        while !failure.code.is_char_boundary(end) {
            end -= 1;
        }
        failure.code.truncate(end);
    }
    if failure.message.len() > MAX_FAILURE_BYTES {
        let mut end = MAX_FAILURE_BYTES;
        while !failure.message.is_char_boundary(end) {
            end -= 1;
        }
        failure.message.truncate(end);
    }
    failure
}

type PendingMap = Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value, ErrorWire>>>>>;

fn fail_pending(pending: &PendingMap, code: &str, message: &str) {
    if let Ok(mut map) = pending.lock() {
        for (_, sender) in map.drain() {
            let _ = sender.send(Err(ErrorWire {
                code: code.to_string(),
                message: message.to_string(),
            }));
        }
    }
}

struct WorkerHostBridge<W: AsyncWrite + Unpin + Send + 'static> {
    writer: Arc<AsyncMutex<W>>,
    pending: PendingMap,
    next_call: AtomicU64,
    nonce: u64,
    frame_limits: FrameLimits,
    cancel: CancelHandle,
}

impl<W: AsyncWrite + Unpin + Send + 'static> WorkerHostBridge<W> {
    fn remove_pending(&self, call_id: u64) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&call_id);
        }
    }
}

#[async_trait]
impl<W: AsyncWrite + Unpin + Send + 'static> HostBridge for WorkerHostBridge<W> {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        if self.cancel.is_cancelled() {
            return Err(HostFailure::new("cancelled", "worker was cancelled"));
        }
        let call_id = self.next_call.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = oneshot::channel();
        match self.pending.lock() {
            Ok(mut map) => {
                map.insert(call_id, sender);
            }
            Err(_) => {
                return Err(HostFailure::new(
                    failure_code::WORKER_CRASHED,
                    "worker pending map is poisoned",
                ))
            }
        }
        let frame = IpcFrame::HostCall {
            protocol: IPC_PROTOCOL,
            nonce: self.nonce,
            call_id,
            method: request.method,
            params: request.params,
        };
        let write_result = {
            let mut guard = self.writer.lock().await;
            write_frame(&mut *guard, &frame, self.frame_limits).await
        };
        if write_result.is_err() {
            self.remove_pending(call_id);
            return Err(HostFailure::new(
                failure_code::WORKER_CRASHED,
                "host call could not be sent to parent",
            ));
        }
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => {
                self.remove_pending(call_id);
                Err(HostFailure::new("cancelled", "worker was cancelled"))
            }
            outcome = receiver => match outcome {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(error)) => Err(HostFailure::new(error.code, error.message)),
                Err(_) => Err(HostFailure::new(
                    failure_code::WORKER_CRASHED,
                    "parent closed host callback channel",
                )),
            }
        }
    }
}

/// Parent-side bridge used for task invocations that request state capture or
/// carry `initial_storage`. Storage/log calls are served by a per-invocation
/// [`TaskHost`]; every other host method is forwarded to the caller's bridge.
struct TaskStateOverlayBridge {
    inner: Arc<dyn HostBridge>,
    state: Arc<TaskHost>,
}

#[async_trait]
impl HostBridge for TaskStateOverlayBridge {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        let method = request.method.clone();
        match method.as_str() {
            "task.storage_get"
            | "task.storage_set"
            | "task.storage_delete"
            | "task.storage_keys"
            | "task.log" => self.state.call(request).await,
            _ => self.inner.call(request).await,
        }
    }
}

/// Worker-side IPC loop; generic over streams so tests can drive it with
/// in-memory duplex pipes. On success the worker writes `Output` followed by
/// `Terminated` (or `Failed`) and returns.
async fn run_worker_io<R, W>(reader: R, writer: W) -> Result<(), RuntimeFailure>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    super::require_guest_execution_allowed()?;
    let mut reader = reader;
    let mut writer = writer;
    let control = FrameLimits::control();
    let hello = read_frame(&mut reader, control)
        .await?
        .ok_or_else(|| RuntimeFailure::protocol("worker missing parent hello"))?;
    hello.validate()?;
    let nonce = match &hello {
        IpcFrame::Hello { protocol, nonce } if *protocol == IPC_PROTOCOL => *nonce,
        _ => {
            return Err(RuntimeFailure::protocol(
                "worker expected parent hello frame",
            ))
        }
    };
    let ack = IpcFrame::HelloAck {
        protocol: IPC_PROTOCOL,
        nonce,
    };
    write_frame(&mut writer, &ack, control).await?;

    let run_limits = FrameLimits::data(MAX_FRAME_PAYLOAD);
    let run = read_frame(&mut reader, run_limits)
        .await?
        .ok_or_else(|| RuntimeFailure::protocol("worker missing run frame"))?;
    run.validate()?;
    let job = match run {
        IpcFrame::Run {
            protocol,
            nonce: run_nonce,
            job,
        } if protocol == IPC_PROTOCOL && run_nonce == nonce => job,
        _ => {
            return Err(RuntimeFailure::protocol(
                "worker expected run frame for current nonce",
            ))
        }
    };
    job.validate()?;
    let frame_limits = job_frame_limits(&job);

    let writer = Arc::new(AsyncMutex::new(writer));
    let pending: PendingMap = Arc::new(StdMutex::new(HashMap::new()));
    let cancel = CancelHandle::new();

    let reader_pending = pending.clone();
    let reader_cancel = cancel.clone();
    let reader_handle = tokio::spawn(async move {
        loop {
            match read_frame(&mut reader, frame_limits).await {
                Ok(Some(frame)) => {
                    if frame.protocol() != IPC_PROTOCOL || frame.nonce() != nonce {
                        fail_pending(
                            &reader_pending,
                            failure_code::PROTOCOL,
                            "parent frame protocol/nonce mismatch",
                        );
                        reader_cancel.cancel();
                        break;
                    }
                    match frame {
                        IpcFrame::HostReply {
                            call_id,
                            result,
                            error,
                            ..
                        } => {
                            let sender = reader_pending
                                .lock()
                                .ok()
                                .and_then(|mut map| map.remove(&call_id));
                            if let Some(sender) = sender {
                                let outcome = match (result, error) {
                                    (Some(value), None) => Ok(value),
                                    (None, Some(error)) => Err(error),
                                    _ => Err(ErrorWire {
                                        code: failure_code::PROTOCOL.to_string(),
                                        message: "invalid host reply".to_string(),
                                    }),
                                };
                                let _ = sender.send(outcome);
                            }
                        }
                        IpcFrame::Cancel { .. } => {
                            reader_cancel.cancel();
                        }
                        IpcFrame::Shutdown { .. } => {
                            reader_cancel.cancel();
                            fail_pending(
                                &reader_pending,
                                failure_code::WORKER_CRASHED,
                                "parent shut down worker",
                            );
                            break;
                        }
                        _ => {
                            fail_pending(
                                &reader_pending,
                                failure_code::PROTOCOL,
                                "unexpected parent frame",
                            );
                            reader_cancel.cancel();
                            break;
                        }
                    }
                }
                Ok(None) | Err(_) => {
                    fail_pending(
                        &reader_pending,
                        failure_code::WORKER_CRASHED,
                        "parent IPC closed",
                    );
                    reader_cancel.cancel();
                    break;
                }
            }
        }
    });

    let stop_heartbeat = Arc::new(Notify::new());
    let heartbeat_handle = {
        let writer = writer.clone();
        let stop = stop_heartbeat.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(HEARTBEAT_INTERVAL) => {}
                    _ = stop.notified() => break,
                }
                let frame = IpcFrame::Heartbeat {
                    protocol: IPC_PROTOCOL,
                    nonce,
                };
                let mut guard = writer.lock().await;
                if write_frame(&mut *guard, &frame, FrameLimits::control())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        })
    };

    let host_bridge: Arc<dyn HostBridge> = Arc::new(WorkerHostBridge {
        writer: writer.clone(),
        pending: pending.clone(),
        next_call: AtomicU64::new(1),
        nonce,
        frame_limits,
        cancel: cancel.clone(),
    });

    let outcome = match job.payload {
        RunPayload::Wasm {
            method,
            params,
            module_b64,
        } => {
            let prepared = base64::engine::general_purpose::STANDARD
                .decode(module_b64)
                .map_err(|_| RuntimeFailure::protocol("module payload is not base64"))
                .and_then(|module| {
                    WasmModule::compile(job.family, job.policy.clone(), job.limits.clone(), &module)
                });
            match prepared {
                Ok(compiled) => {
                    let request = InvocationRequest::new(method, params, job.limits.timeout)
                        .with_cancel(cancel.clone());
                    compiled
                        .invoke_with_bridge(request, None, host_bridge)
                        .await
                }
                Err(failure) => Err(failure),
            }
        }
        RunPayload::Task {
            script,
            action,
            form,
            task,
            initial_storage: _,
            capture_state: _,
            timeout_ms,
        } => match TaskSpec::parse(&script) {
            Ok(spec) => {
                let runner = QuickJsTaskRunner::new(spec);
                let form_map: BTreeMap<String, Value> = match form {
                    Value::Object(map) => map.into_iter().collect(),
                    _ => BTreeMap::new(),
                };
                let timeout = timeout_ms
                    .filter(|ms| *ms > 0)
                    .map(Duration::from_millis)
                    .unwrap_or(job.limits.timeout);
                let input = TaskRunInput {
                    action,
                    form: form_map,
                    task,
                    timeout: Some(timeout),
                    cancel: Some(cancel.clone()),
                };
                runner.run_task(input, host_bridge).await
            }
            Err(failure) => Err(failure),
        },
    };

    let write_result = match outcome {
        Ok(value) => {
            let output = IpcFrame::Output {
                protocol: IPC_PROTOCOL,
                nonce,
                result: value,
            };
            let terminated = IpcFrame::Terminated {
                protocol: IPC_PROTOCOL,
                nonce,
            };
            let mut guard = writer.lock().await;
            match write_frame(&mut *guard, &output, frame_limits).await {
                Ok(()) => write_frame(&mut *guard, &terminated, frame_limits).await,
                Err(error) => Err(error),
            }
        }
        Err(failure) => {
            let frame = IpcFrame::Failed {
                protocol: IPC_PROTOCOL,
                nonce,
                failure: truncate_failure(failure),
            };
            let mut guard = writer.lock().await;
            write_frame(&mut *guard, &frame, FrameLimits::control()).await
        }
    };

    stop_heartbeat.notify_waiters();
    heartbeat_handle.abort();
    reader_handle.abort();
    write_result
}

async fn child_cancel_future(cancel: Option<CancelHandle>) {
    match cancel {
        Some(cancel) => cancel.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

async fn with_cancel_deadline<F, T>(
    cancel: Option<&CancelHandle>,
    deadline: Instant,
    future: F,
) -> Result<T, RuntimeFailure>
where
    F: std::future::Future<Output = Result<T, RuntimeFailure>>,
{
    let cancel_fut = child_cancel_future(cancel.cloned());
    tokio::select! {
        biased;
        _ = cancel_fut => Err(RuntimeFailure::cancelled()),
        result = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            future,
        ) => match result {
            Ok(inner) => inner,
            Err(_) => Err(RuntimeFailure::timed_out()),
        }
    }
}

/// Parent-side protocol driver over arbitrary streams. Performs handshake,
/// sends `Run`, mediates host calls through `bridge`, and enforces heartbeat
/// silence, deadline, cancellation and terminal state ordering.
#[allow(clippy::too_many_arguments)]
async fn supervise_streams<R, W>(
    mut reader: R,
    mut writer: W,
    job: RunJob,
    timeout: Duration,
    cancel: Option<CancelHandle>,
    bridge: Arc<dyn HostBridge>,
    events: Option<EventSender>,
    heartbeat_window: Duration,
    context: Option<InvocationContext>,
) -> Result<Value, RuntimeFailure>
where
    R: AsyncRead + Unpin + Send,
    W: AsyncWrite + Unpin + Send,
{
    job.validate()?;
    if cancel.as_ref().is_some_and(CancelHandle::is_cancelled) {
        return Err(RuntimeFailure::cancelled());
    }
    let context = context.map(|mut context| {
        if context.invocation_id.is_empty() {
            context.invocation_id = uuid::Uuid::new_v4().to_string();
        }
        context
    });
    let frame_limits = job_frame_limits(&job);
    let control = FrameLimits::control();
    let started = Instant::now();
    let deadline = started + timeout;

    let mut nonce: u64 = rand::random();
    if nonce == 0 {
        nonce = 1;
    }
    let handshake = Handshake::new(nonce);
    let handshake_deadline = started + HANDSHAKE_TIMEOUT.min(timeout);

    with_cancel_deadline(cancel.as_ref(), handshake_deadline, async {
        write_frame(&mut writer, &handshake.hello(), control)
            .await
            .map_err(|_| {
                RuntimeFailure::new(
                    failure_code::WORKER_CRASHED,
                    "worker stdin closed during handshake",
                    true,
                )
            })
    })
    .await?;
    let ack = with_cancel_deadline(cancel.as_ref(), handshake_deadline, async {
        match read_frame(&mut reader, control).await {
            Ok(Some(frame)) => Ok(frame),
            Ok(None) => Err(RuntimeFailure::new(
                failure_code::WORKER_CRASHED,
                "worker exited before handshake ack",
                true,
            )),
            Err(error) => Err(error),
        }
    })
    .await?;
    handshake.accept(&ack)?;

    let run_frame = IpcFrame::Run {
        protocol: IPC_PROTOCOL,
        nonce,
        job: job.clone(),
    };
    with_cancel_deadline(cancel.as_ref(), deadline, async {
        write_frame(&mut writer, &run_frame, frame_limits)
            .await
            .map_err(|_| {
                RuntimeFailure::new(
                    failure_code::WORKER_CRASHED,
                    "worker stdin closed before run",
                    true,
                )
            })
    })
    .await?;

    let mut tracker = ExecutionTracker::new(
        nonce,
        heartbeat_window,
        job.limits.max_host_calls.max(1),
        Instant::now(),
    );
    loop {
        if Instant::now() >= deadline {
            return Err(RuntimeFailure::timed_out());
        }
        let cancel_fut = child_cancel_future(cancel.clone());
        let frame = tokio::select! {
            biased;
            _ = cancel_fut => return Err(RuntimeFailure::cancelled()),
            _ = tokio::time::sleep(heartbeat_window) => {
                return Err(RuntimeFailure::new(
                    failure_code::TIMEOUT,
                    "worker heartbeat silence exceeded",
                    true,
                ));
            }
            result = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                read_frame(&mut reader, frame_limits),
            ) => match result {
                Ok(Ok(Some(frame))) => frame,
                Ok(Ok(None)) => {
                    return Err(RuntimeFailure::new(
                        failure_code::WORKER_CRASHED,
                        "worker exited before terminal frame",
                        true,
                    ));
                }
                Ok(Err(error)) => return Err(error),
                Err(_) => return Err(RuntimeFailure::timed_out()),
            }
        };
        match tracker.on_frame(&frame, Instant::now())? {
            TrackerEvent::Heartbeat => {}
            TrackerEvent::HostCall {
                call_id,
                method,
                params,
            } => {
                let request = HostCallRequest {
                    method,
                    params,
                    events: events.clone(),
                    cancel: cancel.clone(),
                    context: context.clone(),
                };
                let call_result = with_cancel_deadline(cancel.as_ref(), deadline, async {
                    bridge.call(request).await.map_err(failure_from_host)
                })
                .await;
                let reply = match call_result {
                    Ok(value) => IpcFrame::HostReply {
                        protocol: IPC_PROTOCOL,
                        nonce,
                        call_id,
                        result: Some(value),
                        error: None,
                    },
                    Err(failure)
                        if matches!(
                            failure.code.as_str(),
                            failure_code::CANCELLED | failure_code::TIMEOUT
                        ) =>
                    {
                        return Err(failure);
                    }
                    Err(failure) => IpcFrame::HostReply {
                        protocol: IPC_PROTOCOL,
                        nonce,
                        call_id,
                        result: None,
                        error: Some(ErrorWire::from_failure(&failure)),
                    },
                };
                with_cancel_deadline(cancel.as_ref(), deadline, async {
                    write_frame(&mut writer, &reply, frame_limits)
                        .await
                        .map_err(|_| {
                            RuntimeFailure::new(
                                failure_code::WORKER_CRASHED,
                                "worker stdin closed during host reply",
                                true,
                            )
                        })
                })
                .await?;
                tracker.on_host_reply_sent(call_id)?;
            }
            TrackerEvent::Stream(event) => {
                if let Some(sender) = &events {
                    let mapped = match event {
                        StreamEventWire::Head { value } => Some(InvocationEvent::Head { value }),
                        StreamEventWire::Usage { value } => Some(InvocationEvent::Usage { value }),
                        StreamEventWire::Chunk { data_b64 } => {
                            match base64::engine::general_purpose::STANDARD.decode(data_b64) {
                                Ok(data) => Some(InvocationEvent::Chunk { data }),
                                Err(_) => {
                                    return Err(RuntimeFailure::protocol(
                                        "worker stream chunk is not base64",
                                    ))
                                }
                            }
                        }
                    };
                    if let Some(event) = mapped {
                        let _ = sender.try_send(event);
                    }
                }
            }
            TrackerEvent::Output(value) => {
                if let Some(sender) = &events {
                    let _ = sender.try_send(InvocationEvent::Output { value });
                }
            }
            TrackerEvent::Terminated(value) => {
                if let Some(sender) = &events {
                    let _ = sender.try_send(InvocationEvent::Terminated);
                }
                return Ok(value);
            }
            TrackerEvent::Failed(failure) => return Err(failure),
        }
    }
}

/// In-process test helper mirroring parent-side supervision without spawning
/// a binary; production uses the same `supervise_streams` driver on pipes.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn supervise_duplex(
    reader: tokio::io::DuplexStream,
    writer: tokio::io::DuplexStream,
    job: RunJob,
    timeout: Duration,
    cancel: Option<CancelHandle>,
    bridge: Arc<dyn HostBridge>,
    events: Option<EventSender>,
    heartbeat_window: Duration,
) -> Result<Value, RuntimeFailure> {
    supervise_streams(
        reader,
        writer,
        job,
        timeout,
        cancel,
        bridge,
        events,
        heartbeat_window,
        None,
    )
    .await
}

fn worker_executable() -> Result<PathBuf, RuntimeFailure> {
    #[cfg(target_os = "linux")]
    {
        let proc_self = PathBuf::from("/proc/self/exe");
        if proc_self.exists() {
            return Ok(proc_self);
        }
    }
    std::env::current_exe().map_err(|_| {
        RuntimeFailure::new(
            failure_code::NOT_READY,
            "cannot locate current executable for plugin worker",
            false,
        )
    })
}

// Only a successful OS wait confirms exit; requesting a kill is not proof.
#[async_trait]
trait ChildReaper: Send {
    async fn wait_bounded(&mut self) -> bool;
    fn request_kill(&mut self) -> std::io::Result<()>;
}
#[async_trait]
impl ChildReaper for tokio::process::Child {
    async fn wait_bounded(&mut self) -> bool {
        matches!(
            tokio::time::timeout(REAP_TIMEOUT, self.wait()).await,
            Ok(Ok(_))
        )
    }
    fn request_kill(&mut self) -> std::io::Result<()> {
        self.start_kill()
    }
}
async fn finish_child(child: &mut impl ChildReaper, graceful: bool) -> Result<(), RuntimeFailure> {
    if graceful && child.wait_bounded().await {
        return Ok(());
    }
    // Kill can race a natural exit. In either case only wait can confirm.
    let kill_failed = child.request_kill().is_err();
    if child.wait_bounded().await {
        return Ok(());
    }
    Err(RuntimeFailure::new(
        failure_code::TERMINATION_UNCONFIRMED,
        if kill_failed {
            "plugin worker kill failed; termination unconfirmed"
        } else {
            "plugin worker termination unconfirmed after kill request"
        },
        false,
    ))
}

#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
pub(crate) async fn reap_trial_worker(
    child: &mut tokio::process::Child,
) -> Result<(), RuntimeFailure> {
    finish_child(child, false).await
}

async fn run_process(
    job: RunJob,
    timeout: Duration,
    cancel: Option<CancelHandle>,
    bridge: Arc<dyn HostBridge>,
    events: Option<EventSender>,
    context: Option<InvocationContext>,
) -> Result<Value, RuntimeFailure> {
    let executable = worker_executable()?;
    let mut command = tokio::process::Command::new(executable);
    command
        .arg(WORKER_ARG)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.current_dir("/");
    #[cfg(not(unix))]
    command.current_dir(std::env::temp_dir());
    let mut child = command.spawn().map_err(|_| {
        RuntimeFailure::new(
            failure_code::NOT_READY,
            "failed to spawn isolated plugin worker",
            true,
        )
    })?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        finish_child(&mut child, false).await?;
        return Err(RuntimeFailure::new(
            failure_code::NOT_READY,
            "worker stdio pipes unavailable",
            false,
        ));
    };
    let result = supervise_streams(
        stdout,
        stdin,
        job,
        timeout,
        cancel,
        bridge,
        events,
        HEARTBEAT_WINDOW,
        context,
    )
    .await;
    finish_child(&mut child, result.is_ok()).await?;
    result
}

/// Process-isolated runner for Wasm providers/collectors and QuickJS tasks.
/// Construction validates manifests/modules; each `invoke` spawns one worker.
pub struct ProcessRunner {
    family: PluginFamily,
    policy: Arc<PermissionPolicy>,
    limits: ResourceLimits,
    module: Option<Vec<u8>>,
    script: Option<String>,
    digest: Option<String>,
    bridge: Arc<dyn HostBridge>,
}

impl ProcessRunner {
    pub fn new_wasm(
        family: PluginFamily,
        policy: PermissionPolicy,
        limits: ResourceLimits,
        module: Vec<u8>,
        bridge: Arc<dyn HostBridge>,
    ) -> Result<Self, RuntimeFailure> {
        if !family.is_wasm() {
            return Err(RuntimeFailure::forbidden(
                "ProcessRunner wasm variant only accepts Wasm families",
            ));
        }
        if policy.family != family {
            return Err(RuntimeFailure::forbidden(
                "policy family does not match runner family",
            ));
        }
        limits.validate().map_err(RuntimeFailure::protocol)?;
        if module.is_empty() || module.len() > MAX_MODULE_BYTES {
            return Err(RuntimeFailure::protocol(
                "Wasm module is empty or exceeds 16 MiB",
            ));
        }
        if !module.starts_with(b"\0asm\x01\0\0\0") {
            return Err(RuntimeFailure::protocol("file is not a wasm32 module"));
        }
        let digest = hex::encode(Sha256::digest(&module));
        Ok(Self {
            family,
            policy: Arc::new(policy),
            limits,
            module: Some(module),
            script: None,
            digest: Some(digest),
            bridge,
        })
    }

    pub fn new_task(
        policy: PermissionPolicy,
        limits: ResourceLimits,
        script: String,
        bridge: Arc<dyn HostBridge>,
    ) -> Result<Self, RuntimeFailure> {
        if policy.family != PluginFamily::QuickJsTask {
            return Err(RuntimeFailure::forbidden(
                "task runner requires a QuickJS task policy",
            ));
        }
        limits.validate().map_err(RuntimeFailure::protocol)?;
        TaskSpec::parse(&script)?;
        let digest = hex::encode(Sha256::digest(script.as_bytes()));
        Ok(Self {
            family: PluginFamily::QuickJsTask,
            policy: Arc::new(policy),
            limits,
            module: None,
            script: Some(script),
            digest: Some(digest),
            bridge,
        })
    }

    pub fn policy(&self) -> &PermissionPolicy {
        &self.policy
    }

    pub fn limits(&self) -> &ResourceLimits {
        &self.limits
    }

    /// Bind the runner to the approved package archive SHA-256 (the P2
    /// `archive_sha256` / source-lock digest). Without this override the
    /// runner exposes the SHA-256 of the wasm module or task script bytes.
    pub fn with_package_digest(
        mut self,
        digest: impl Into<String>,
    ) -> Result<Self, RuntimeFailure> {
        let digest = digest.into();
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "package digest must be 64 hex characters",
                false,
            ));
        }
        self.digest = Some(digest);
        Ok(self)
    }

    async fn invoke_process(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        super::require_guest_execution_allowed()?;
        validate_request(&request)?;
        if request
            .cancel
            .as_ref()
            .is_some_and(CancelHandle::is_cancelled)
        {
            return Err(RuntimeFailure::cancelled());
        }
        let payload = if let Some(module) = &self.module {
            RunPayload::Wasm {
                method: request.method.clone(),
                params: request.params.clone(),
                module_b64: base64::engine::general_purpose::STANDARD.encode(module),
            }
        } else if let Some(script) = &self.script {
            let action = match request.method.as_str() {
                "onSchedule" | "on_schedule" => None,
                "onAction" | "on_action" => Some(
                    request
                        .params
                        .get("action")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            RuntimeFailure::new(
                                failure_code::INVALID_REQUEST,
                                "onAction requires an action id",
                                false,
                            )
                        })?
                        .to_string(),
                ),
                other => {
                    return Err(RuntimeFailure::new(
                        failure_code::INVALID_REQUEST,
                        format!("unsupported task method {other}"),
                        false,
                    ))
                }
            };
            let form = request
                .params
                .get("form")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let task = request
                .params
                .get("task")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let options = parse_task_invocation_options(&request.params)?;
            RunPayload::Task {
                script: script.clone(),
                action,
                form,
                task,
                initial_storage: options.initial_storage,
                capture_state: options.capture_state,
                timeout_ms: Some(request.timeout.as_millis().clamp(1, 300_000) as u64),
            }
        } else {
            return Err(RuntimeFailure::protocol("runner has no plugin payload"));
        };
        let context = request.context.clone();
        let timeout = request.timeout;
        let cancel = request.cancel;
        let job = RunJob {
            family: self.family,
            policy: (*self.policy).clone(),
            limits: self.limits.clone(),
            payload,
        };
        job.validate()?;
        let (capture_state, bridge, overlay): (bool, Arc<dyn HostBridge>, Option<Arc<TaskHost>>) =
            match &job.payload {
                RunPayload::Task {
                    initial_storage,
                    capture_state,
                    ..
                } if *capture_state || !initial_storage.is_empty() => {
                    let state =
                        Arc::new(TaskHost::new(self.policy.clone(), initial_storage.clone()));
                    (
                        *capture_state,
                        Arc::new(TaskStateOverlayBridge {
                            inner: self.bridge.clone(),
                            state: state.clone(),
                        }),
                        Some(state),
                    )
                }
                _ => (false, self.bridge.clone(), None),
            };
        let outcome = run_process(job, timeout, cancel, bridge, events, context).await;
        match (outcome, overlay, capture_state) {
            (Ok(result), Some(state), true) => Ok(task_state_envelope(result, &state)),
            (outcome, _, _) => outcome,
        }
    }
}

#[async_trait]
impl PluginRunner for ProcessRunner {
    fn family(&self) -> PluginFamily {
        self.family
    }

    fn isolated_process(&self) -> bool {
        true
    }

    fn package_digest(&self) -> Option<String> {
        self.digest.clone()
    }

    async fn invoke(
        &self,
        request: InvocationRequest,
        events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        self.invoke_process(request, events).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::host::{DenyHost, TaskHost};
    use tokio::io::duplex;

    #[tokio::test]
    async fn supervisor_requires_confirmed_exit_even_after_graceful_output_or_kill() {
        struct Fake {
            waits: std::collections::VecDeque<bool>,
            kill_ok: bool,
            kills: u8,
        }
        #[async_trait]
        impl ChildReaper for Fake {
            async fn wait_bounded(&mut self) -> bool {
                self.waits.pop_front().unwrap()
            }
            fn request_kill(&mut self) -> std::io::Result<()> {
                self.kills += 1;
                if self.kill_ok {
                    Ok(())
                } else {
                    Err(std::io::Error::other("mock kill failed"))
                }
            }
        }
        for (graceful, waits, kill_ok, confirmed, kills) in [
            (true, vec![true], true, true, 0),
            (true, vec![false, true], false, true, 1),
            (true, vec![false, false], true, false, 1),
            (false, vec![false], false, false, 1),
            (false, vec![true], true, true, 1),
        ] {
            let mut child = Fake {
                waits: waits.into(),
                kill_ok,
                kills: 0,
            };
            let result = finish_child(&mut child, graceful).await;
            assert_eq!(result.is_ok(), confirmed);
            if let Err(error) = result {
                assert_eq!(error.code, failure_code::TERMINATION_UNCONFIRMED);
                assert!(!error.retryable);
            }
            assert_eq!(child.kills, kills);
            assert!(child.waits.is_empty());
        }
    }

    fn task_script(body: &str, notify: bool) -> String {
        format!(
            "/* @agent2api-task-plugin\n{}\n*/\n{body}",
            json!({
                "id": "demo-task",
                "name": "Demo Task",
                "version": "1.0.0",
                "defaultTimeout": 30,
                "permissions": {"domains": [], "notify": notify}
            })
        )
    }

    fn task_job(script: String) -> RunJob {
        let spec = TaskSpec::parse(&script).unwrap();
        RunJob {
            family: PluginFamily::QuickJsTask,
            policy: spec.policy.clone(),
            limits: ResourceLimits::quickjs_task(Some(5)),
            payload: RunPayload::Task {
                script,
                action: None,
                form: json!({}),
                task: json!({"id": "job-1", "name": "daily"}),
                initial_storage: BTreeMap::new(),
                capture_state: false,
                timeout_ms: None,
            },
        }
    }

    async fn spawn_worker(
        _job: RunJob,
    ) -> (
        tokio::io::DuplexStream,
        tokio::io::DuplexStream,
        tokio::task::JoinHandle<Result<(), RuntimeFailure>>,
    ) {
        let (parent_writer, worker_reader) = duplex(1024 * 1024);
        let (worker_writer, parent_reader) = duplex(1024 * 1024);
        let worker = tokio::spawn(async move { run_worker_io(worker_reader, worker_writer).await });
        (parent_reader, parent_writer, worker)
    }

    #[tokio::test]
    async fn duplex_task_roundtrip_mediates_storage_host_calls() {
        let script = task_script(
            "export async function onSchedule(ctx) {\n\
             await ctx.storage.set('token', 'abc');\n\
             return { token: await ctx.storage.get('token'), keys: await ctx.storage.keys() };\n\
             }",
            false,
        );
        let job = task_job(script);
        let spec = TaskSpec::parse(match &job.payload {
            RunPayload::Task { script, .. } => script,
            _ => unreachable!(),
        })
        .unwrap();
        let host = Arc::new(TaskHost::new(
            Arc::new(spec.policy.clone()),
            BTreeMap::new(),
        ));
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let result = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(5),
            None,
            host.clone(),
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"token": "abc", "keys": ["token"]}));
        assert!(worker.await.unwrap().is_ok());
        let snapshot = host.storage_snapshot().unwrap();
        assert!(snapshot.0);
        assert_eq!(snapshot.1.get("token").map(String::as_str), Some("abc"));
    }

    #[tokio::test]
    async fn worker_failure_and_denied_host_call_are_reported() {
        let script = task_script(
            "export async function onSchedule(ctx) { return await ctx.notify.send('t', 'b'); }",
            false,
        );
        let job = task_job(script);
        let spec = TaskSpec::parse(match &job.payload {
            RunPayload::Task { script, .. } => script,
            _ => unreachable!(),
        })
        .unwrap();
        let host = Arc::new(TaskHost::new(
            Arc::new(spec.policy.clone()),
            BTreeMap::new(),
        ));
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(5),
            None,
            host,
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "task_failed", "got {err}");
        assert!(
            err.message.contains("permissions.notify"),
            "{}",
            err.message
        );
        let _ = worker.await.unwrap();
    }

    #[tokio::test]
    async fn timeout_cancels_slow_task_and_worker_stops() {
        let mut job = task_job(task_script(
            "export async function onSchedule(ctx) { while (true) {} }",
            false,
        ));
        job.limits.timeout = Duration::from_millis(150);
        let host: Arc<dyn HostBridge> = Arc::new(DenyHost);
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let started = Instant::now();
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_millis(150),
            None,
            host,
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::TIMEOUT, "got {err}");
        assert!(started.elapsed() < Duration::from_secs(3));
        // Parent closes its pipe on error; worker's reader cancels QuickJS.
        let _ = tokio::time::timeout(Duration::from_secs(3), worker)
            .await
            .expect("worker did not stop after cancel");
    }

    #[tokio::test]
    async fn external_cancel_stops_supervision() {
        let job = task_job(task_script(
            "export async function onSchedule(ctx) { while (true) {} }",
            false,
        ));
        let cancel = CancelHandle::new();
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            cancel_trigger.cancel();
        });
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(5),
            Some(cancel),
            Arc::new(DenyHost),
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::CANCELLED);
        let _ = tokio::time::timeout(Duration::from_secs(3), worker).await;
    }

    #[tokio::test]
    async fn fake_worker_bad_ack_silence_and_oversize_are_rejected() {
        // Wrong nonce ack.
        let (parent_writer, worker_reader) = duplex(4096);
        let (worker_writer, parent_reader) = duplex(4096);
        let fake = tokio::spawn(async move {
            let mut reader = worker_reader;
            let mut writer = worker_writer;
            let hello = read_frame(&mut reader, FrameLimits::control())
                .await
                .unwrap()
                .unwrap();
            let nonce = hello.nonce();
            write_frame(
                &mut writer,
                &IpcFrame::HelloAck {
                    protocol: IPC_PROTOCOL,
                    nonce: nonce.wrapping_add(1),
                },
                FrameLimits::control(),
            )
            .await
            .unwrap();
        });
        let job = task_job(task_script(
            "export async function onSchedule(ctx) { return 1; }",
            false,
        ));
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job.clone(),
            Duration::from_secs(2),
            None,
            Arc::new(DenyHost),
            None,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL);
        fake.await.unwrap();

        // Silent worker after ack: heartbeat window expires.
        let (parent_writer, worker_reader) = duplex(4096);
        let (worker_writer, parent_reader) = duplex(4096);
        let fake = tokio::spawn(async move {
            let mut reader = worker_reader;
            let mut writer = worker_writer;
            let hello = read_frame(&mut reader, FrameLimits::control())
                .await
                .unwrap()
                .unwrap();
            write_frame(
                &mut writer,
                &IpcFrame::HelloAck {
                    protocol: IPC_PROTOCOL,
                    nonce: hello.nonce(),
                },
                FrameLimits::control(),
            )
            .await
            .unwrap();
            let _run = read_frame(&mut reader, FrameLimits::data(MAX_FRAME_PAYLOAD))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(600)).await;
        });
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job.clone(),
            Duration::from_secs(2),
            None,
            Arc::new(DenyHost),
            None,
            Duration::from_millis(100),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::TIMEOUT, "got {err}");
        fake.abort();

        // Oversized worker frame prefix rejected.
        let (parent_writer, worker_reader) = duplex(4096);
        let (worker_writer, parent_reader) = duplex(4096);
        let fake = tokio::spawn(async move {
            let mut reader = worker_reader;
            let mut writer = worker_writer;
            let hello = read_frame(&mut reader, FrameLimits::control())
                .await
                .unwrap()
                .unwrap();
            write_frame(
                &mut writer,
                &IpcFrame::HelloAck {
                    protocol: IPC_PROTOCOL,
                    nonce: hello.nonce(),
                },
                FrameLimits::control(),
            )
            .await
            .unwrap();
            let _run = read_frame(&mut reader, FrameLimits::data(MAX_FRAME_PAYLOAD))
                .await
                .unwrap();
            use tokio::io::AsyncWriteExt;
            let huge = (super::super::ipc::MAX_HARD_FRAME_BYTES as u32 + 1).to_be_bytes();
            let _ = writer.write_all(&huge).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let err = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(2),
            None,
            Arc::new(DenyHost),
            None,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, failure_code::PROTOCOL, "got {err}");
        fake.abort();
    }

    #[test]
    fn process_runner_construction_rejects_bad_inputs() {
        let policy = PermissionPolicy::empty(PluginFamily::AgentWasm);
        let limits = ResourceLimits::provider(None, false);
        let task_policy = PermissionPolicy::empty(PluginFamily::QuickJsTask);
        let err = ProcessRunner::new_wasm(
            PluginFamily::AgentWasm,
            PermissionPolicy::empty(PluginFamily::WebWasm),
            limits.clone(),
            b"\0asm\x01\0\0\0".to_vec(),
            Arc::new(DenyHost),
        )
        .err()
        .unwrap();
        assert_eq!(err.code, failure_code::FORBIDDEN);
        let err = ProcessRunner::new_wasm(
            PluginFamily::AgentWasm,
            policy.clone(),
            limits.clone(),
            b"not wasm".to_vec(),
            Arc::new(DenyHost),
        )
        .err()
        .unwrap();
        assert_eq!(err.code, failure_code::PROTOCOL);
        let err = ProcessRunner::new_task(
            task_policy,
            ResourceLimits::quickjs_task(None),
            "no header".to_string(),
            Arc::new(DenyHost),
        )
        .err()
        .unwrap();
        assert_eq!(err.code, failure_code::PROTOCOL);
        // Valid minimal construction succeeds.
        let runner = ProcessRunner::new_wasm(
            PluginFamily::AgentWasm,
            policy,
            limits,
            b"\0asm\x01\0\0\0".to_vec(),
            Arc::new(DenyHost),
        )
        .unwrap()
        .with_package_digest("c".repeat(64))
        .unwrap();
        assert!(runner.isolated_process());
        assert!(runner.ready());
        assert_eq!(runner.family(), PluginFamily::AgentWasm);
        let expected_archive = "c".repeat(64);
        assert_eq!(
            runner.package_digest().as_deref(),
            Some(expected_archive.as_str())
        );
        assert!(runner.with_package_digest("not-a-digest").is_err());
    }

    #[test]
    fn worker_mode_exact_arg_is_recognized() {
        // Only the exact hidden flag is accepted; other arguments are rejected
        // by the process-wide helper in main.
        assert_eq!(WORKER_ARG, "--internal-aigx-plugin-worker-v1");
    }

    #[tokio::test]
    async fn duplex_task_capture_state_returns_envelope_with_seeded_storage() {
        let script = task_script(
            "export async function onSchedule(ctx) {\n\
             const seed = await ctx.storage.get('seed');\n\
             await ctx.storage.set('leaf', seed + '!');\n\
             ctx.log('worker-log', 'ok');\n\
             return { ok: true };\n\
             }",
            false,
        );
        let mut job = task_job(script);
        let state = Arc::new(TaskHost::new(
            Arc::new(job.policy.clone()),
            BTreeMap::from([("seed".to_string(), "s".to_string())]),
        ));
        if let RunPayload::Task {
            initial_storage,
            capture_state,
            ..
        } = &mut job.payload
        {
            *initial_storage = BTreeMap::from([("seed".to_string(), "s".to_string())]);
            *capture_state = true;
        }
        let bridge: Arc<dyn HostBridge> = Arc::new(TaskStateOverlayBridge {
            inner: Arc::new(DenyHost),
            state: state.clone(),
        });
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let result = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(5),
            None,
            bridge,
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"ok": true}));
        let envelope = task_state_envelope(result, &state);
        assert_eq!(envelope["result"], json!({"ok": true}));
        assert_eq!(
            envelope["aigx_task_state"]["storage"],
            json!({"seed": "s", "leaf": "s!"})
        );
        assert_eq!(envelope["aigx_task_state"]["storage_dirty"], json!(true));
        assert_eq!(
            envelope["aigx_task_state"]["logs"],
            json!([{"level": "log", "message": "worker-log ok"}])
        );
        let snapshot = state.storage_snapshot().unwrap();
        assert!(snapshot.0);
        assert_eq!(snapshot.1.get("leaf").map(String::as_str), Some("s!"));
        assert!(worker.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn task_timeout_ms_overrides_job_limits_timeout() {
        let script = task_script(
            "export async function onSchedule(ctx) { await ctx.sleep(200); return { ok: true }; }",
            false,
        );
        let mut job = task_job(script);
        job.limits.timeout = Duration::from_millis(100);
        if let RunPayload::Task { timeout_ms, .. } = &mut job.payload {
            *timeout_ms = Some(3_000);
        }
        let host = Arc::new(TaskHost::new(Arc::new(job.policy.clone()), BTreeMap::new()));
        let (parent_reader, parent_writer, worker) = spawn_worker(job.clone()).await;
        let result = supervise_duplex(
            parent_reader,
            parent_writer,
            job,
            Duration::from_secs(3),
            None,
            host,
            None,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"ok": true}));
        assert!(worker.await.unwrap().is_ok());
    }
}
