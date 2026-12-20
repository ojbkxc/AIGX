//! Length-prefixed, bounded JSON frames between AIGX and plugin workers.
//!
//! Every frame is `u32 big-endian length || JSON object`. Workers run in a
//! separate OS process with only stdin/stdout connected, so both peers enforce
//! protocol version, nonce correlation, heartbeat silence and terminal state.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::limits::{ResourceLimits, MAX_MODULE_BYTES, TASK_SCRIPT_MAX_BYTES};
use super::policy::PermissionPolicy;
use super::{failure_code, PluginFamily, RuntimeFailure};

pub const IPC_PROTOCOL: u16 = 1;
pub const MAX_CONTROL_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_HARD_FRAME_BYTES: usize = 256 * 1024 * 1024;
pub const MIB: usize = 1024 * 1024;

/// Per-direction frame bound. `control` is for handshake/heartbeat/events;
/// `data` allows base64-encoded module + params within the plugin message cap.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FrameLimits {
    pub max_frame_bytes: usize,
}

impl FrameLimits {
    pub fn control() -> Self {
        Self {
            max_frame_bytes: MAX_CONTROL_FRAME_BYTES,
        }
    }

    pub fn data(max_payload_bytes: usize) -> Self {
        // JSON metadata + two base64 payloads can approach 3x the raw payload.
        let max = max_payload_bytes
            .saturating_mul(3)
            .saturating_add(MIB)
            .clamp(MIB, MAX_HARD_FRAME_BYTES);
        Self {
            max_frame_bytes: max,
        }
    }

    pub fn with_max(max_frame_bytes: usize) -> Self {
        Self {
            max_frame_bytes: max_frame_bytes.clamp(1, MAX_HARD_FRAME_BYTES),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorWire {
    pub code: String,
    pub message: String,
}

fn deserialize_present_value<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

impl ErrorWire {
    pub fn from_failure(failure: &RuntimeFailure) -> Self {
        Self {
            code: failure.code.clone(),
            message: failure.message.clone(),
        }
    }

    pub fn into_failure(self) -> RuntimeFailure {
        RuntimeFailure::new(self.code, self.message, false)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamEventWire {
    Head { value: Value },
    Chunk { data_b64: String },
    Usage { value: Value },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RunPayload {
    Wasm {
        method: String,
        params: Value,
        module_b64: String,
    },
    Task {
        script: String,
        action: Option<String>,
        form: Value,
        task: Value,
        initial_storage: std::collections::BTreeMap<String, String>,
        /// Return the `aigx_task_state` envelope (v3.7.4 task state capture).
        #[serde(default)]
        capture_state: bool,
        /// Per-job timeout override in milliseconds (1..=300000).
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
}

impl RunPayload {
    pub fn operation_name(&self) -> &str {
        match self {
            Self::Wasm { method, .. } => method.as_str(),
            Self::Task { action, .. } => action.as_deref().unwrap_or("onSchedule"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunJob {
    pub family: PluginFamily,
    pub policy: PermissionPolicy,
    pub limits: ResourceLimits,
    pub payload: RunPayload,
}

impl RunJob {
    pub fn validate(&self) -> Result<(), RuntimeFailure> {
        if self.policy.family != self.family {
            return Err(RuntimeFailure::protocol(
                "run job policy family does not match job family",
            ));
        }
        self.limits.validate().map_err(RuntimeFailure::protocol)?;
        match &self.payload {
            RunPayload::Wasm {
                method,
                params,
                module_b64,
            } => {
                if !self.family.is_wasm() {
                    return Err(RuntimeFailure::protocol(
                        "Wasm payload used for non-Wasm plugin family",
                    ));
                }
                if method.is_empty() || method.len() > 128 {
                    return Err(RuntimeFailure::protocol("Wasm method is empty or too long"));
                }
                if module_b64.is_empty() || module_b64.len() > MAX_MODULE_BYTES.div_ceil(3) * 4 + 4
                {
                    return Err(RuntimeFailure::protocol(
                        "Wasm module payload is empty or exceeds 16 MiB",
                    ));
                }
                let param_bytes = serde_json::to_vec(params)
                    .map_err(|_| RuntimeFailure::protocol("params cannot be serialized"))?;
                if param_bytes.len() > self.limits.max_message_bytes {
                    return Err(RuntimeFailure::protocol(
                        "Wasm params exceed plugin message limit",
                    ));
                }
                Ok(())
            }
            RunPayload::Task {
                script,
                initial_storage,
                timeout_ms,
                ..
            } => {
                if self.family != PluginFamily::QuickJsTask {
                    return Err(RuntimeFailure::protocol(
                        "task payload used for non-task family",
                    ));
                }
                if script.is_empty() || script.len() > TASK_SCRIPT_MAX_BYTES {
                    return Err(RuntimeFailure::protocol(
                        "task script is empty or exceeds 256 KiB",
                    ));
                }
                super::task::validate_initial_storage_map(initial_storage)
                    .map_err(RuntimeFailure::protocol)?;
                if timeout_ms.is_some_and(|ms| !(1..=300_000).contains(&ms)) {
                    return Err(RuntimeFailure::protocol(
                        "task timeout_ms must be within 1..=300000",
                    ));
                }
                Ok(())
            }
        }
    }
}

/// Frames exchanged over worker stdin/stdout. All frames carry protocol+nonce
/// except during initial decode, where batch validation in [`ExecutionTracker`]
/// enforces correlation.
#[allow(clippy::large_enum_variant)] // RunJob carries the full permission/limit envelope.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum IpcFrame {
    Hello {
        protocol: u16,
        nonce: u64,
    },
    HelloAck {
        protocol: u16,
        nonce: u64,
    },
    Run {
        protocol: u16,
        nonce: u64,
        job: RunJob,
    },
    HostCall {
        protocol: u16,
        nonce: u64,
        call_id: u64,
        method: String,
        params: Value,
    },
    HostReply {
        protocol: u16,
        nonce: u64,
        call_id: u64,
        // `serde_json` decodes JSON `null` into `Option::None`, which would
        // make a legitimate `Value::Null` host result indistinguishable from
        // an omitted field and fail `validate()`. Deserialize any present
        // value (including `null`) as `Some(Value)`.
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_present_value"
        )]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<ErrorWire>,
    },
    Stream {
        protocol: u16,
        nonce: u64,
        event: StreamEventWire,
    },
    Heartbeat {
        protocol: u16,
        nonce: u64,
    },
    Output {
        protocol: u16,
        nonce: u64,
        result: Value,
    },
    Terminated {
        protocol: u16,
        nonce: u64,
    },
    Failed {
        protocol: u16,
        nonce: u64,
        failure: RuntimeFailure,
    },
    Cancel {
        protocol: u16,
        nonce: u64,
    },
    Shutdown {
        protocol: u16,
        nonce: u64,
    },
}

impl IpcFrame {
    pub fn protocol(&self) -> u16 {
        match self {
            Self::Hello { protocol, .. }
            | Self::HelloAck { protocol, .. }
            | Self::Run { protocol, .. }
            | Self::HostCall { protocol, .. }
            | Self::HostReply { protocol, .. }
            | Self::Stream { protocol, .. }
            | Self::Heartbeat { protocol, .. }
            | Self::Output { protocol, .. }
            | Self::Terminated { protocol, .. }
            | Self::Failed { protocol, .. }
            | Self::Cancel { protocol, .. }
            | Self::Shutdown { protocol, .. } => *protocol,
        }
    }

    pub fn nonce(&self) -> u64 {
        match self {
            Self::Hello { nonce, .. }
            | Self::HelloAck { nonce, .. }
            | Self::Run { nonce, .. }
            | Self::HostCall { nonce, .. }
            | Self::HostReply { nonce, .. }
            | Self::Stream { nonce, .. }
            | Self::Heartbeat { nonce, .. }
            | Self::Output { nonce, .. }
            | Self::Terminated { nonce, .. }
            | Self::Failed { nonce, .. }
            | Self::Cancel { nonce, .. }
            | Self::Shutdown { nonce, .. } => *nonce,
        }
    }

    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::Hello { .. } => "hello",
            Self::HelloAck { .. } => "hello_ack",
            Self::Run { .. } => "run",
            Self::HostCall { .. } => "host_call",
            Self::HostReply { .. } => "host_reply",
            Self::Stream { .. } => "stream",
            Self::Heartbeat { .. } => "heartbeat",
            Self::Output { .. } => "output",
            Self::Terminated { .. } => "terminated",
            Self::Failed { .. } => "failed",
            Self::Cancel { .. } => "cancel",
            Self::Shutdown { .. } => "shutdown",
        }
    }

    /// Structural validation independent of session state.
    pub fn validate(&self) -> Result<(), RuntimeFailure> {
        if self.protocol() != IPC_PROTOCOL {
            return Err(RuntimeFailure::protocol(format!(
                "unsupported worker IPC protocol {}",
                self.protocol()
            )));
        }
        match self {
            Self::HostCall { method, params, .. } => {
                if method.is_empty() || method.len() > 128 {
                    return Err(RuntimeFailure::protocol("host call method is invalid"));
                }
                if params.as_object().is_none() && !params.is_null() {
                    return Err(RuntimeFailure::protocol(
                        "host call params must be object or null",
                    ));
                }
            }
            Self::HostReply { result, error, .. } => {
                if result.is_some() == error.is_some() {
                    return Err(RuntimeFailure::protocol(
                        "host reply must carry exactly one of result or error",
                    ));
                }
                if error.as_ref().is_some_and(|error| {
                    error.code.is_empty() || error.code.len() > 64 || error.message.len() > 4096
                }) {
                    return Err(RuntimeFailure::protocol("host reply error is malformed"));
                }
            }
            Self::Failed { failure, .. } => {
                if failure.code.is_empty()
                    || failure.code.len() > 64
                    || failure.message.len() > 4096
                {
                    return Err(RuntimeFailure::protocol("failure payload is malformed"));
                }
            }
            Self::Run { job, .. } => job.validate()?,
            _ => {}
        }
        Ok(())
    }
}

/// Encode one frame body to `u32 BE length || JSON` without a prefix check.
pub fn encode_frame(frame: &IpcFrame, limits: FrameLimits) -> Result<Vec<u8>, RuntimeFailure> {
    frame.validate()?;
    let body = serde_json::to_vec(frame)
        .map_err(|_| RuntimeFailure::protocol("worker frame cannot be encoded"))?;
    if body.is_empty() || body.len() > limits.max_frame_bytes {
        return Err(RuntimeFailure::protocol(format!(
            "worker frame size {} exceeds limit {}",
            body.len(),
            limits.max_frame_bytes
        )));
    }
    if body.len() > MAX_HARD_FRAME_BYTES {
        return Err(RuntimeFailure::protocol("worker frame exceeds hard limit"));
    }
    let length = u32::try_from(body.len())
        .map_err(|_| RuntimeFailure::protocol("worker frame length overflow"))?;
    let mut out = Vec::with_capacity(body.len() + 4);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Decode one frame body (without the 4-byte prefix).
pub fn decode_frame_body(body: &[u8], limits: FrameLimits) -> Result<IpcFrame, RuntimeFailure> {
    if body.is_empty() || body.len() > limits.max_frame_bytes || body.len() > MAX_HARD_FRAME_BYTES {
        return Err(RuntimeFailure::protocol("worker frame size is invalid"));
    }
    if body.iter().copied().find(|b| !b.is_ascii_whitespace()) != Some(b'{') {
        return Err(RuntimeFailure::protocol(
            "worker frame body must be a JSON object",
        ));
    }
    let frame: IpcFrame = serde_json::from_slice(body).map_err(|_| {
        RuntimeFailure::protocol("worker frame JSON is malformed or has unknown fields")
    })?;
    frame.validate()?;
    Ok(frame)
}

/// Decode a complete prefix+body buffer (tests and fixtures).
pub fn decode_frame(bytes: &[u8], limits: FrameLimits) -> Result<IpcFrame, RuntimeFailure> {
    let (prefix, body) = bytes
        .split_first_chunk::<4>()
        .ok_or_else(|| RuntimeFailure::protocol("worker frame is truncated"))?;
    let declared = u32::from_be_bytes(*prefix) as usize;
    if declared == 0 || declared > limits.max_frame_bytes || declared > MAX_HARD_FRAME_BYTES {
        return Err(RuntimeFailure::protocol(
            "worker frame declared size is invalid",
        ));
    }
    if body.len() < declared {
        return Err(RuntimeFailure::protocol("worker frame is truncated"));
    }
    if body.len() > declared {
        return Err(RuntimeFailure::protocol("worker frame has trailing bytes"));
    }
    decode_frame_body(body, limits)
}

pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    frame: &IpcFrame,
    limits: FrameLimits,
) -> Result<(), RuntimeFailure> {
    let bytes = encode_frame(frame, limits)?;
    writer.write_all(&bytes).await.map_err(|_| {
        RuntimeFailure::new(
            failure_code::WORKER_CRASHED,
            "worker IPC write failed",
            true,
        )
    })?;
    writer.flush().await.map_err(|_| {
        RuntimeFailure::new(
            failure_code::WORKER_CRASHED,
            "worker IPC flush failed",
            true,
        )
    })?;
    Ok(())
}

/// Read one frame; returns `Ok(None)` on clean EOF before any prefix byte.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    limits: FrameLimits,
) -> Result<Option<IpcFrame>, RuntimeFailure> {
    let mut prefix = [0u8; 4];
    let first = reader.read(&mut prefix[..1]).await.map_err(|_| {
        RuntimeFailure::new(failure_code::WORKER_CRASHED, "worker IPC read failed", true)
    })?;
    if first == 0 {
        return Ok(None);
    }
    reader
        .read_exact(&mut prefix[1..])
        .await
        .map_err(|_| RuntimeFailure::protocol("worker frame prefix truncated"))?;
    let declared = u32::from_be_bytes(prefix) as usize;
    if declared == 0 || declared > limits.max_frame_bytes || declared > MAX_HARD_FRAME_BYTES {
        return Err(RuntimeFailure::protocol(
            "worker frame declared size is invalid",
        ));
    }
    let mut body = vec![0u8; declared];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|_| RuntimeFailure::protocol("worker frame body truncated"))?;
    decode_frame_body(&body, limits).map(Some)
}

/// Parent-side handshake state. The nonce is generated by the parent and must
/// be echoed exactly by the worker's first frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Handshake {
    nonce: u64,
}

impl Handshake {
    pub fn new(nonce: u64) -> Self {
        Self { nonce }
    }

    pub fn nonce(&self) -> u64 {
        self.nonce
    }

    pub fn hello(&self) -> IpcFrame {
        IpcFrame::Hello {
            protocol: IPC_PROTOCOL,
            nonce: self.nonce,
        }
    }

    pub fn accept(&self, frame: &IpcFrame) -> Result<(), RuntimeFailure> {
        frame.validate()?;
        match frame {
            IpcFrame::HelloAck { protocol, nonce } => {
                if *protocol != IPC_PROTOCOL || *nonce != self.nonce {
                    return Err(RuntimeFailure::protocol(
                        "worker handshake ack does not match protocol/nonce",
                    ));
                }
                Ok(())
            }
            other => Err(RuntimeFailure::protocol(format!(
                "expected worker hello_ack, got {}",
                other.kind_name()
            ))),
        }
    }
}

/// Worker-side handshake validation for the initial parent hello.
pub fn accept_parent_hello(expected_nonce: u64, frame: &IpcFrame) -> Result<(), RuntimeFailure> {
    frame.validate()?;
    match frame {
        IpcFrame::Hello { protocol, nonce } => {
            if *protocol != IPC_PROTOCOL || *nonce != expected_nonce {
                return Err(RuntimeFailure::protocol(
                    "parent hello protocol/nonce mismatch",
                ));
            }
            Ok(())
        }
        other => Err(RuntimeFailure::protocol(format!(
            "expected parent hello, got {}",
            other.kind_name()
        ))),
    }
}

/// Parent-side lifecycle state machine for one worker invocation.
///
/// Valid normal sequence: `[Heartbeat|HostCall|HostReply|Stream]*`, `Output`,
/// `Terminated`. `Failed` may happen before `Output`; anything after a terminal
/// frame is a protocol violation.
#[derive(Debug)]
pub struct ExecutionTracker {
    nonce: u64,
    started: Instant,
    last_activity: Instant,
    max_silence: Duration,
    max_host_calls: u32,
    host_calls: u32,
    pending_host_calls: BTreeSet<u64>,
    output: Option<Value>,
    terminal: bool,
}

#[derive(Debug, PartialEq)]
pub enum TrackerEvent {
    Heartbeat,
    HostCall {
        call_id: u64,
        method: String,
        params: Value,
    },
    Stream(StreamEventWire),
    Output(Value),
    Terminated(Value),
    Failed(RuntimeFailure),
}

impl ExecutionTracker {
    pub fn new(nonce: u64, max_silence: Duration, max_host_calls: u32, now: Instant) -> Self {
        Self {
            nonce,
            started: now,
            last_activity: now,
            max_silence,
            max_host_calls,
            host_calls: 0,
            pending_host_calls: BTreeSet::new(),
            output: None,
            terminal: false,
        }
    }

    pub fn is_terminal(&self) -> bool {
        self.terminal
    }

    pub fn elapsed(&self, now: Instant) -> Duration {
        now.saturating_duration_since(self.started)
    }

    pub fn check_heartbeat(&self, now: Instant) -> Result<(), RuntimeFailure> {
        if !self.terminal && now.saturating_duration_since(self.last_activity) > self.max_silence {
            return Err(RuntimeFailure::new(
                failure_code::TIMEOUT,
                "worker heartbeat silence exceeded",
                true,
            ));
        }
        Ok(())
    }

    pub fn on_heartbeat(&mut self, now: Instant) {
        self.last_activity = now;
    }

    /// Mark a parent-sent host reply as handled so the pending call set stays
    /// accurate before the worker emits `Output`/`Terminated`.
    pub fn on_host_reply_sent(&mut self, call_id: u64) -> Result<(), RuntimeFailure> {
        if self.pending_host_calls.remove(&call_id) {
            Ok(())
        } else {
            Err(RuntimeFailure::protocol(
                "host reply does not match a pending host call",
            ))
        }
    }

    pub fn on_frame(
        &mut self,
        frame: &IpcFrame,
        now: Instant,
    ) -> Result<TrackerEvent, RuntimeFailure> {
        frame.validate()?;
        if frame.protocol() != IPC_PROTOCOL || frame.nonce() != self.nonce {
            return Err(RuntimeFailure::protocol(
                "worker frame protocol/nonce mismatch",
            ));
        }
        if self.terminal {
            return Err(RuntimeFailure::protocol(format!(
                "worker sent {} after terminal frame",
                frame.kind_name()
            )));
        }
        self.last_activity = now;
        match frame {
            IpcFrame::Heartbeat { .. } => Ok(TrackerEvent::Heartbeat),
            IpcFrame::HostCall {
                call_id,
                method,
                params,
                ..
            } => {
                if self.output.is_some() {
                    return Err(RuntimeFailure::protocol(
                        "host call sent after final output",
                    ));
                }
                if *call_id == 0 || !self.pending_host_calls.insert(*call_id) {
                    return Err(RuntimeFailure::protocol("duplicate or zero host call id"));
                }
                self.host_calls = self.host_calls.saturating_add(1);
                if self.host_calls > self.max_host_calls {
                    return Err(RuntimeFailure::new(
                        failure_code::HOST_CALL,
                        "plugin exceeded host call limit",
                        false,
                    ));
                }
                Ok(TrackerEvent::HostCall {
                    call_id: *call_id,
                    method: method.clone(),
                    params: params.clone(),
                })
            }
            IpcFrame::HostReply { .. } => Err(RuntimeFailure::protocol(
                "host_reply is a parent-to-worker frame",
            )),
            IpcFrame::Stream { event, .. } => {
                if self.output.is_some() {
                    return Err(RuntimeFailure::protocol("stream event after output"));
                }
                Ok(TrackerEvent::Stream(event.clone()))
            }
            IpcFrame::Output { result, .. } => {
                if self.output.is_some() {
                    return Err(RuntimeFailure::protocol("duplicate output frame"));
                }
                self.output = Some(result.clone());
                Ok(TrackerEvent::Output(result.clone()))
            }
            IpcFrame::Terminated { .. } => {
                let output = self.output.take().ok_or_else(|| {
                    RuntimeFailure::protocol("terminated frame arrived before output")
                })?;
                if !self.pending_host_calls.is_empty() {
                    return Err(RuntimeFailure::protocol(
                        "terminated frame arrived with pending host calls",
                    ));
                }
                self.output = Some(output.clone());
                self.terminal = true;
                Ok(TrackerEvent::Terminated(output))
            }
            IpcFrame::Failed { failure, .. } => {
                if self.output.is_some() {
                    return Err(RuntimeFailure::protocol(
                        "failed frame arrived after final output",
                    ));
                }
                if !self.pending_host_calls.is_empty() {
                    return Err(RuntimeFailure::protocol(
                        "failed frame arrived with pending host calls",
                    ));
                }
                self.terminal = true;
                Ok(TrackerEvent::Failed(failure.clone()))
            }
            other => Err(RuntimeFailure::protocol(format!(
                "unexpected worker frame type {}",
                other.kind_name()
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    fn hello(nonce: u64) -> IpcFrame {
        IpcFrame::Hello {
            protocol: IPC_PROTOCOL,
            nonce,
        }
    }

    fn hello_ack(nonce: u64) -> IpcFrame {
        IpcFrame::HelloAck {
            protocol: IPC_PROTOCOL,
            nonce,
        }
    }

    fn heartbeat(nonce: u64) -> IpcFrame {
        IpcFrame::Heartbeat {
            protocol: IPC_PROTOCOL,
            nonce,
        }
    }

    #[test]
    fn frame_roundtrip_and_size_bounds() {
        let limits = FrameLimits::control();
        let frame = IpcFrame::HostCall {
            protocol: IPC_PROTOCOL,
            nonce: 7,
            call_id: 1,
            method: "clock.now".into(),
            params: json!({}),
        };
        let bytes = encode_frame(&frame, limits).unwrap();
        assert_eq!(decode_frame(&bytes, limits).unwrap(), frame);
        // trailing bytes
        let mut extra = bytes.clone();
        extra.push(0);
        assert!(decode_frame(&extra, limits).is_err());
        // truncated body
        assert!(decode_frame(&bytes[..bytes.len() - 1], limits).is_err());
        // oversized declared prefix
        let too_big = u32::try_from(limits.max_frame_bytes + 1)
            .unwrap()
            .to_be_bytes();
        assert!(decode_frame(&too_big, limits).is_err());
        // zero declared prefix
        assert!(decode_frame(&[0, 0, 0, 0], limits).is_err());
        // non-object body
        let body = b"[1,2,3]";
        let mut non_object = (body.len() as u32).to_be_bytes().to_vec();
        non_object.extend_from_slice(body);
        assert!(decode_frame(&non_object, limits).is_err());
        // unknown field rejection
        let body = br#"{"protocol":1,"nonce":1,"type":"heartbeat","extra":true}"#;
        let mut unknown = (body.len() as u32).to_be_bytes().to_vec();
        unknown.extend_from_slice(body);
        assert!(decode_frame(&unknown, limits).is_err());
        // wrong protocol
        let bad = IpcFrame::Heartbeat {
            protocol: 2,
            nonce: 7,
        };
        assert!(encode_frame(&bad, limits).is_err());
    }

    #[test]
    fn frame_limits_scale_for_data_and_clamp() {
        let small = FrameLimits::data(16 * MIB);
        assert!(small.max_frame_bytes >= 16 * MIB);
        let huge = FrameLimits::data(usize::MAX);
        assert_eq!(huge.max_frame_bytes, MAX_HARD_FRAME_BYTES);
        let clamped = FrameLimits::with_max(usize::MAX);
        assert_eq!(clamped.max_frame_bytes, MAX_HARD_FRAME_BYTES);
    }

    #[tokio::test]
    async fn async_frame_io_handles_eof_truncation_and_oversize() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        let limits = FrameLimits::control();
        let frame = hello(9);
        let writer = tokio::spawn(async move {
            write_frame(&mut client, &frame, limits).await.unwrap();
            drop(client);
        });
        assert_eq!(
            read_frame(&mut server, limits).await.unwrap(),
            Some(hello(9))
        );
        assert_eq!(read_frame(&mut server, limits).await.unwrap(), None);
        writer.await.unwrap();

        let (mut a, mut b) = tokio::io::duplex(64);
        let oversize = u32::try_from(limits.max_frame_bytes + 1).unwrap();
        tokio::spawn(async move {
            a.write_all(&oversize.to_be_bytes()).await.unwrap();
        });
        assert!(read_frame(&mut b, limits).await.is_err());

        let (mut a, mut b) = tokio::io::duplex(64);
        tokio::spawn(async move {
            a.write_all(&[1, 2]).await.unwrap();
            drop(a);
        });
        assert!(read_frame(&mut b, limits).await.is_err());
    }

    #[test]
    fn handshake_requires_exact_nonce_protocol_and_kind() {
        let handshake = Handshake::new(0x5a5a);
        assert_eq!(
            handshake.hello(),
            IpcFrame::Hello {
                protocol: IPC_PROTOCOL,
                nonce: 0x5a5a
            }
        );
        assert!(handshake.accept(&hello_ack(0x5a5a)).is_ok());
        assert!(handshake.accept(&hello_ack(0x5a5b)).is_err());
        assert!(handshake.accept(&hello(0x5a5a)).is_err());
        assert!(handshake
            .accept(&IpcFrame::HelloAck {
                protocol: 2,
                nonce: 0x5a5a
            })
            .is_err());
        assert!(accept_parent_hello(0x5a5a, &hello(0x5a5a)).is_ok());
        assert!(accept_parent_hello(0x5a5a, &hello_ack(0x5a5a)).is_err());
    }

    #[test]
    fn tracker_enforces_ordering_terminal_and_host_call_replies() {
        let start = Instant::now();
        let mut tracker = ExecutionTracker::new(3, Duration::from_secs(5), 2, start);
        let now = start + Duration::from_millis(10);
        assert!(matches!(
            tracker.on_frame(&heartbeat(3), now).unwrap(),
            TrackerEvent::Heartbeat
        ));
        let call = IpcFrame::HostCall {
            protocol: IPC_PROTOCOL,
            nonce: 3,
            call_id: 1,
            method: "clock.now".into(),
            params: json!({}),
        };
        assert!(matches!(
            tracker.on_frame(&call, now).unwrap(),
            TrackerEvent::HostCall { call_id: 1, .. }
        ));
        // duplicate call id
        assert!(tracker.on_frame(&call, now).is_err());
        // Worker must never send a parent-only host_reply frame; it is also not
        // a valid reply for a pending call.
        let bad_reply = IpcFrame::HostReply {
            protocol: IPC_PROTOCOL,
            nonce: 3,
            call_id: 1,
            result: Some(json!(1)),
            error: None,
        };
        assert!(tracker.on_frame(&bad_reply, now).is_err());
        assert!(tracker.on_host_reply_sent(1).is_ok());
        assert!(tracker.on_host_reply_sent(1).is_err());
        // terminate before output rejected
        let terminated = IpcFrame::Terminated {
            protocol: IPC_PROTOCOL,
            nonce: 3,
        };
        assert!(tracker.on_frame(&terminated, now).is_err());
        let output = IpcFrame::Output {
            protocol: IPC_PROTOCOL,
            nonce: 3,
            result: json!({"ok": true}),
        };
        assert!(matches!(
            tracker.on_frame(&output, now).unwrap(),
            TrackerEvent::Output(_)
        ));
        // second output rejected
        assert!(tracker.on_frame(&output, now).is_err());
        // stream after output rejected
        let stream = IpcFrame::Stream {
            protocol: IPC_PROTOCOL,
            nonce: 3,
            event: StreamEventWire::Head {
                value: json!({"status": 200}),
            },
        };
        assert!(tracker.on_frame(&stream, now).is_err());
        assert!(matches!(
            tracker.on_frame(&terminated, now).unwrap(),
            TrackerEvent::Terminated(_)
        ));
        assert!(tracker.is_terminal());
        // anything after terminal rejected
        assert!(tracker.on_frame(&heartbeat(3), now).is_err());
        // wrong nonce rejected on a fresh tracker
        let mut fresh = ExecutionTracker::new(4, Duration::from_secs(5), 2, start);
        assert!(fresh.on_frame(&heartbeat(3), start).is_err());
        assert!(fresh
            .on_frame(
                &IpcFrame::Failed {
                    protocol: IPC_PROTOCOL,
                    nonce: 4,
                    failure: RuntimeFailure::protocol("fixture test failure")
                },
                start
            )
            .is_ok());
        assert!(fresh.is_terminal());
    }

    #[test]
    fn tracker_limits_host_calls_and_detects_heartbeat_silence() {
        let start = Instant::now();
        let mut tracker = ExecutionTracker::new(1, Duration::from_secs(2), 1, start);
        let call = |id| IpcFrame::HostCall {
            protocol: IPC_PROTOCOL,
            nonce: 1,
            call_id: id,
            method: "clock.now".into(),
            params: json!({}),
        };
        assert!(tracker.on_frame(&call(1), start).is_ok());
        assert!(tracker.on_host_reply_sent(1).is_ok());
        let err = tracker.on_frame(&call(2), start).unwrap_err();
        assert_eq!(err.code, failure_code::HOST_CALL);
        assert!(tracker
            .check_heartbeat(start + Duration::from_millis(500))
            .is_ok());
        tracker.on_heartbeat(start + Duration::from_secs(1));
        assert!(tracker
            .check_heartbeat(start + Duration::from_millis(2500))
            .is_ok());
        assert!(tracker
            .check_heartbeat(start + Duration::from_millis(4000))
            .is_err());
    }

    #[test]
    fn run_job_validation_rejects_mismatched_family_and_oversize_payloads() {
        let policy = PermissionPolicy::empty(PluginFamily::AgentWasm);
        let limits = ResourceLimits::provider(None, false);
        let job = RunJob {
            family: PluginFamily::AgentWasm,
            policy,
            limits,
            payload: RunPayload::Wasm {
                method: "ping".into(),
                params: json!({}),
                module_b64: "AGFzbQEAAAA=".into(),
            },
        };
        assert!(job.validate().is_ok());
        let mut bad = job.clone();
        bad.family = PluginFamily::QuickJsTask;
        assert!(bad.validate().is_err());
        let mut bad = job.clone();
        if let RunPayload::Wasm { module_b64, .. } = &mut bad.payload {
            *module_b64 = "A".repeat(MAX_MODULE_BYTES.div_ceil(3) * 4 + 10);
        }
        assert!(bad.validate().is_err());
    }
}
