//! Host-call mediation. Workers never touch files, sockets or credentials
//! directly: every request is re-authorized here against the validated policy.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};

use super::policy::{PermissionPolicy, PolicyError};
use super::{failure_code, EventSender, InvocationContext, InvocationEvent, RuntimeFailure};

pub const MAX_LOG_BYTES: usize = 64 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PROVIDER_STREAM_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_STORAGE_KEYS: usize = 256;
pub const MAX_STORAGE_BYTES: usize = 256 * 1024;
pub const MAX_HTTP_HANDLES: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostFailure {
    pub code: String,
    pub message: String,
}

impl HostFailure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(failure_code::FORBIDDEN, message)
    }

    pub fn bad_params(message: impl Into<String>) -> Self {
        Self::new("bad_params", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new("too_large", message)
    }

    pub fn unimplemented(message: impl Into<String>) -> Self {
        Self::new("unimplemented", message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new("failed", message)
    }
}

impl std::fmt::Display for HostFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for HostFailure {}

impl From<PolicyError> for HostFailure {
    fn from(error: PolicyError) -> Self {
        Self::forbidden(error.0)
    }
}

/// One mediated host call. `events` is present only for invocations that
/// requested streaming; `stream.*` host calls are rejected otherwise. The
/// optional server-side [`InvocationContext`] lets a dynamic account/credential
/// bridge resolve the account per call instead of fixing it at install time.
#[derive(Clone, Debug)]
pub struct HostCallRequest {
    pub method: String,
    pub params: Value,
    pub events: Option<EventSender>,
    pub cancel: Option<super::CancelHandle>,
    pub context: Option<InvocationContext>,
}

impl HostCallRequest {
    pub fn new(method: impl Into<String>, params: Value) -> Self {
        Self {
            method: method.into(),
            params,
            events: None,
            cancel: None,
            context: None,
        }
    }

    pub fn with_context(mut self, context: InvocationContext) -> Self {
        self.context = Some(context);
        self
    }
}

#[async_trait]
pub trait HostBridge: Send + Sync {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure>;
}

/// Default host used when no authority is granted: every call is refused.
#[derive(Clone, Copy, Debug, Default)]
pub struct DenyHost;

#[async_trait]
impl HostBridge for DenyHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        Err(HostFailure::forbidden(format!(
            "host call denied: {}",
            request.method
        )))
    }
}

/// Bounded in-memory log sink shared by task/provider hosts.
#[derive(Clone, Debug)]
pub struct CtxLog {
    inner: Arc<Mutex<LogInner>>,
    max_bytes: usize,
}

#[derive(Debug, Default)]
struct LogInner {
    lines: Vec<String>,
    bytes: usize,
}

impl Default for CtxLog {
    fn default() -> Self {
        Self::new(MAX_LOG_BYTES)
    }
}

impl CtxLog {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(LogInner::default())),
            max_bytes,
        }
    }

    pub fn append(&self, level: &str, message: &str) {
        let level = match level {
            "info" | "warn" | "error" => level,
            _ => "log",
        };
        let line = format!("[{level}] {message}");
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.bytes >= self.max_bytes {
            return;
        }
        let remaining = self.max_bytes - inner.bytes;
        let separator = usize::from(!inner.lines.is_empty());
        let capacity = remaining.saturating_sub(separator);
        if capacity == 0 {
            return;
        }
        let clipped: String = line.chars().take(capacity).collect();
        if clipped.is_empty() {
            return;
        }
        inner.bytes += clipped.len() + separator;
        inner.lines.push(clipped);
    }

    pub fn take(&self) -> String {
        self.inner
            .lock()
            .map(|mut inner| {
                inner.bytes = 0;
                let lines = std::mem::take(&mut inner.lines);
                lines.join("\n")
            })
            .unwrap_or_default()
    }

    pub fn snapshot(&self) -> String {
        self.inner
            .lock()
            .map(|inner| inner.lines.join("\n"))
            .unwrap_or_default()
    }

    pub fn byte_len(&self) -> usize {
        self.inner.lock().map(|inner| inner.bytes).unwrap_or(0)
    }
}

fn platform_name() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win",
        "macos" => "mac",
        "linux" => "linux",
        _ => "other",
    }
}

fn require_capability(policy: &PermissionPolicy, capability: &str) -> Result<(), HostFailure> {
    if policy.allows_capability(capability) {
        Ok(())
    } else {
        Err(HostFailure::forbidden(format!(
            "plugin did not declare capability {capability}"
        )))
    }
}

fn log_call(logs: &CtxLog, params: &Value) -> Result<Value, HostFailure> {
    let message = params
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| params.as_str())
        .unwrap_or("");
    if message.len() > MAX_LOG_BYTES {
        return Err(HostFailure::too_large("log line exceeds 64 KiB"));
    }
    let level = params.get("level").and_then(Value::as_str).unwrap_or("log");
    logs.append(level, message);
    Ok(Value::Null)
}

pub(super) fn crypto_helper(params: &Value) -> Result<Value, HostFailure> {
    let op = params
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("crypto op missing"))?;
    let a1 = params.get("a1").and_then(Value::as_str).unwrap_or("");
    let a2 = params.get("a2").and_then(Value::as_str).unwrap_or("");
    let result = match op {
        "md5" => format!("{:x}", md5::compute(a1.as_bytes())),
        "sha1" => {
            let mut h = Sha1::new();
            h.update(a1.as_bytes());
            hex::encode(h.finalize())
        }
        "sha256" => {
            let mut h = Sha256::new();
            h.update(a1.as_bytes());
            hex::encode(h.finalize())
        }
        "hmacSha256" => {
            let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(a1.as_bytes())
                .map_err(|_| HostFailure::bad_params("HMAC key is invalid"))?;
            mac.update(a2.as_bytes());
            hex::encode(mac.finalize().into_bytes())
        }
        "base64Encode" => base64::engine::general_purpose::STANDARD.encode(a1.as_bytes()),
        "base64Decode" => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(a1.trim())
                .map_err(|_| HostFailure::bad_params("base64 input is invalid"))?;
            String::from_utf8_lossy(&bytes).into_owned()
        }
        "randomHex" => {
            let count = a1.trim().parse::<usize>().unwrap_or(16).clamp(1, 64);
            let mut bytes = vec![0u8; count];
            getrandom::getrandom(&mut bytes)
                .map_err(|_| HostFailure::failed("system randomness unavailable"))?;
            hex::encode(bytes)
        }
        _ => return Err(HostFailure::bad_params("unsupported crypto operation")),
    };
    Ok(Value::String(result))
}

struct HttpHandle {
    response: reqwest::Response,
    body_remaining: usize,
    max_chunk: usize,
    pending: Vec<u8>,
}

/// Provider (agent/web) host implementation.
///
/// Only `clock.v1`, `runtime.*`, `random.v1`, `chat.stream.v1`, `http.v1` and
/// read-only `accounts.cas.v1` (explicitly injected account record) are
/// served. Filesystem/env/credential access is absent by construction.
/// `account.update` stays unimplemented here: the server-side CAS is mediated
/// by `AccountResolvingHostBridge` before any call reaches this inner host.
pub struct ProviderHost {
    policy: Arc<PermissionPolicy>,
    account: Option<Value>,
    logs: CtxLog,
    handles: std::sync::Mutex<HashMap<String, HttpHandle>>,
    next_handle: AtomicU64,
    stream_bytes: AtomicU64,
    max_response_bytes: usize,
    max_stream_bytes: usize,
}

impl ProviderHost {
    pub fn new(policy: Arc<PermissionPolicy>) -> Self {
        Self::with_account(policy, None)
    }

    pub fn with_account(policy: Arc<PermissionPolicy>, account: Option<Value>) -> Self {
        Self {
            policy,
            account,
            logs: CtxLog::default(),
            handles: std::sync::Mutex::new(HashMap::new()),
            next_handle: AtomicU64::new(1),
            stream_bytes: AtomicU64::new(0),
            max_response_bytes: 16 * 1024 * 1024,
            max_stream_bytes: MAX_PROVIDER_STREAM_BYTES,
        }
    }

    pub fn logs(&self) -> &CtxLog {
        &self.logs
    }

    fn check_method_capability(&self, method: &str) -> Result<(), HostFailure> {
        let capability = match method {
            "clock.now" => "clock.v1",
            "runtime.platform" => "runtime.platform.v1",
            "runtime.architecture" => "runtime.architecture.v1",
            "random.bytes" => "random.v1",
            "http.open" | "http.read" | "http.close" => "http.v1",
            "stream.head" | "stream.chunk" | "stream.close" => "chat.stream.v1",
            "account.get" | "account.update" => "accounts.cas.v1",
            "state.get" | "state.compare_exchange" => "state.v1",
            "log.write" => "",
            _ => {
                return Err(HostFailure::forbidden(format!(
                    "provider host does not implement method {method}"
                )))
            }
        };
        if capability.is_empty() {
            Ok(())
        } else {
            require_capability(&self.policy, capability)
        }
    }

    async fn open_http(
        &self,
        params: &Value,
        cancel: Option<super::CancelHandle>,
    ) -> Result<Value, HostFailure> {
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("http.open missing url"))?;
        let url = self.policy.authorize_provider_url(raw_url)?;
        check_public_dns(&url).await?;
        let method = reqwest::Method::from_bytes(
            params
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .as_bytes(),
        )
        .map_err(|_| HostFailure::bad_params("http.open method is invalid"))?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| HostFailure::failed("failed to build isolated HTTP client"))?;
        let mut request = client.request(method, url.clone());
        if let Some(headers) = params.get("headers").and_then(Value::as_object) {
            if headers.len() > 128 {
                return Err(HostFailure::bad_params("too many request headers"));
            }
            for (name, value) in headers {
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "host"
                        | "connection"
                        | "content-length"
                        | "transfer-encoding"
                        | "proxy-authorization"
                ) {
                    continue;
                }
                let Some(text) = value.as_str() else {
                    continue;
                };
                request = request.header(name.as_str(), text);
            }
        }
        if let Some(body) = params.get("body").and_then(Value::as_str) {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(body)
                .map_err(|_| HostFailure::bad_params("http body must be base64"))?;
            if bytes.len() > self.max_response_bytes {
                return Err(HostFailure::too_large("http request body too large"));
            }
            request = request.body(bytes);
        }
        let send = tokio::select! {
            _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
            result = request.send() => result,
        };
        let response = send.map_err(|error| HostFailure::failed(http_error_message(&error)))?;
        let status = response.status().as_u16();
        let response_url = response.url().as_str().to_string();
        let mut headers_map = serde_json::Map::new();
        let mut headers_raw = Vec::new();
        for (name, value) in response.headers().iter() {
            if let Ok(text) = value.to_str() {
                headers_map.insert(name.as_str().to_string(), Value::String(text.to_string()));
                headers_raw.push(json!([name.as_str(), text]));
            }
        }
        let max_chunk = params
            .get("max_chunk")
            .and_then(Value::as_u64)
            .map(|size| size.clamp(1024, 256 * 1024) as usize)
            .unwrap_or(64 * 1024);
        let id = format!("http-{}", self.next_handle.fetch_add(1, Ordering::Relaxed));
        {
            let mut handles = self
                .handles
                .lock()
                .map_err(|_| HostFailure::failed("http handle lock poisoned"))?;
            if handles.len() >= MAX_HTTP_HANDLES {
                return Err(HostFailure::forbidden("too many concurrent HTTP handles"));
            }
            handles.insert(
                id.clone(),
                HttpHandle {
                    response,
                    body_remaining: self.max_response_bytes,
                    max_chunk,
                    pending: Vec::new(),
                },
            );
        }
        Ok(json!({
            "id": id,
            "status": status,
            "headers": headers_map,
            "headers_raw": headers_raw,
            "url": response_url
        }))
    }

    async fn read_http(
        &self,
        params: &Value,
        cancel: Option<super::CancelHandle>,
    ) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("http.read missing id"))?;
        let handle = {
            let mut handles = self
                .handles
                .lock()
                .map_err(|_| HostFailure::failed("http handle lock poisoned"))?;
            handles.remove(id)
        };
        let mut handle = handle.ok_or_else(|| HostFailure::not_found("HTTP handle is closed"))?;
        if handle.body_remaining == 0 {
            return Err(HostFailure::too_large("HTTP response exceeds host cap"));
        }
        if handle.pending.is_empty() {
            let chunk = tokio::select! {
                _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                result = handle.response.chunk() => result,
            };
            match chunk {
                Ok(Some(bytes)) => {
                    if bytes.len() > handle.body_remaining {
                        return Err(HostFailure::too_large("HTTP response exceeds host cap"));
                    }
                    handle.body_remaining = handle.body_remaining.saturating_sub(bytes.len());
                    handle.pending.extend_from_slice(&bytes);
                }
                Ok(None) => return Ok(json!({ "done": true })),
                Err(_) => return Err(HostFailure::failed("HTTP response read failed")),
            }
        }
        let take = handle.pending.len().min(handle.max_chunk);
        let data: Vec<u8> = handle.pending.drain(..take).collect();
        let mut handles = self
            .handles
            .lock()
            .map_err(|_| HostFailure::failed("http handle lock poisoned"))?;
        handles.insert(id.to_string(), handle);
        Ok(json!({
            "data": base64::engine::general_purpose::STANDARD.encode(&data),
            "done": false
        }))
    }

    fn forward_stream(
        &self,
        method: &str,
        params: &Value,
        events: Option<&EventSender>,
    ) -> Result<Value, HostFailure> {
        let sender =
            events.ok_or_else(|| HostFailure::forbidden("streaming sink is not attached"))?;
        match method {
            "stream.head" => {
                let value = params
                    .get("value")
                    .cloned()
                    .unwrap_or_else(|| params.clone());
                sender
                    .try_send(InvocationEvent::Head { value })
                    .map_err(|_| HostFailure::failed("stream event channel closed or full"))?;
                Ok(Value::Null)
            }
            "stream.chunk" => {
                let encoded = params
                    .get("data")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HostFailure::bad_params("stream.chunk missing base64 data"))?;
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| HostFailure::bad_params("stream.chunk data is not base64"))?;
                if bytes.len() > 1024 * 1024 {
                    return Err(HostFailure::too_large("stream chunk exceeds 1 MiB"));
                }
                let added = self
                    .stream_bytes
                    .fetch_add(bytes.len() as u64, Ordering::Relaxed)
                    .saturating_add(bytes.len() as u64);
                if added == 0 || added > self.max_stream_bytes as u64 {
                    return Err(HostFailure::too_large("stream exceeds cap"));
                }
                sender
                    .try_send(InvocationEvent::Chunk { data: bytes })
                    .map_err(|_| HostFailure::failed("stream event channel closed or full"))?;
                Ok(Value::Null)
            }
            "stream.close" => Ok(Value::Null),
            _ => Err(HostFailure::bad_params("unknown stream operation")),
        }
    }
}

#[async_trait]
impl HostBridge for ProviderHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        self.check_method_capability(&request.method)?;
        match request.method.as_str() {
            "clock.now" => Ok(json!(crate::clock::now_ms())),
            "runtime.platform" => Ok(json!(platform_name())),
            "runtime.architecture" => Ok(json!(std::env::consts::ARCH)),
            "random.bytes" => {
                let count = request
                    .params
                    .get("length")
                    .and_then(Value::as_u64)
                    .unwrap_or(16);
                if !(1..=256).contains(&count) {
                    return Err(HostFailure::bad_params(
                        "random.bytes length must be 1..=256",
                    ));
                }
                let mut bytes = vec![0u8; count as usize];
                getrandom::getrandom(&mut bytes)
                    .map_err(|_| HostFailure::failed("system randomness unavailable"))?;
                Ok(json!(
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                ))
            }
            "http.open" => self.open_http(&request.params, request.cancel).await,
            "http.read" => self.read_http(&request.params, request.cancel).await,
            "http.close" => {
                let id = request
                    .params
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| HostFailure::bad_params("http.close missing id"))?;
                if let Ok(mut handles) = self.handles.lock() {
                    handles.remove(id);
                }
                Ok(Value::Null)
            }
            "stream.head" | "stream.chunk" | "stream.close" => {
                self.forward_stream(&request.method, &request.params, request.events.as_ref())
            }
            "account.get" => {
                let Some(account) = &self.account else {
                    return Err(HostFailure::forbidden(
                        "no account context was granted to this invocation",
                    ));
                };
                Ok(account.clone())
            }
            // Mediated by AccountResolvingHostBridge (server-side CAS); a bare
            // ProviderHost has no account store and must never confirm updates.
            "account.update" => Err(HostFailure::unimplemented(
                "account updates require the host account store CAS",
            )),
            "state.get" | "state.compare_exchange" => Err(HostFailure::unimplemented(
                "plugin state storage is not configured for this host",
            )),
            "log.write" => log_call(&self.logs, &request.params),
            other => Err(HostFailure::forbidden(format!(
                "provider host does not implement method {other}"
            ))),
        }
    }
}

#[derive(Debug, Default)]
struct TaskStorageInner {
    map: BTreeMap<String, String>,
    dirty: bool,
}

/// QuickJS task host implementation: bounded storage, log, crypto, whitelisted
/// HTTP (public DNS only, no automatic redirects), and explicit-deny notify/captcha.
pub struct TaskHost {
    policy: Arc<PermissionPolicy>,
    storage: Arc<Mutex<TaskStorageInner>>,
    logs: CtxLog,
}

impl TaskHost {
    pub fn new(policy: Arc<PermissionPolicy>, initial_storage: BTreeMap<String, String>) -> Self {
        Self {
            policy,
            storage: Arc::new(Mutex::new(TaskStorageInner {
                map: initial_storage,
                dirty: false,
            })),
            logs: CtxLog::default(),
        }
    }

    pub fn logs(&self) -> &CtxLog {
        &self.logs
    }

    pub fn storage_snapshot(&self) -> Option<(bool, BTreeMap<String, String>)> {
        self.storage
            .lock()
            .ok()
            .map(|inner| (inner.dirty, inner.map.clone()))
    }

    fn storage_get(&self, params: &Value) -> Result<Value, HostFailure> {
        let key = storage_key(params)?;
        let inner = self
            .storage
            .lock()
            .map_err(|_| HostFailure::failed("task storage lock poisoned"))?;
        Ok(json!(inner.map.get(key)))
    }

    fn storage_set(&self, params: &Value) -> Result<Value, HostFailure> {
        let key = storage_key(params)?;
        let value = params
            .get("value")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("storage set requires string value"))?;
        let mut inner = self
            .storage
            .lock()
            .map_err(|_| HostFailure::failed("task storage lock poisoned"))?;
        if !inner.map.contains_key(key) && inner.map.len() >= MAX_STORAGE_KEYS {
            return Err(HostFailure::too_large("task storage key limit exceeded"));
        }
        let others: usize = inner
            .map
            .iter()
            .filter(|(existing, _)| existing.as_str() != key)
            .map(|(existing, text)| existing.len() + text.len())
            .sum();
        if others + key.len() + value.len() > MAX_STORAGE_BYTES {
            return Err(HostFailure::too_large(
                "task storage 256 KiB limit exceeded",
            ));
        }
        inner.map.insert(key.to_string(), value.to_string());
        inner.dirty = true;
        Ok(json!(true))
    }

    fn storage_delete(&self, params: &Value) -> Result<Value, HostFailure> {
        let key = storage_key(params)?;
        let mut inner = self
            .storage
            .lock()
            .map_err(|_| HostFailure::failed("task storage lock poisoned"))?;
        if inner.map.remove(key).is_some() {
            inner.dirty = true;
        }
        Ok(json!(true))
    }

    fn storage_keys(&self) -> Result<Value, HostFailure> {
        let inner = self
            .storage
            .lock()
            .map_err(|_| HostFailure::failed("task storage lock poisoned"))?;
        Ok(json!(inner.map.keys().cloned().collect::<Vec<_>>()))
    }

    async fn http_request(
        &self,
        params: &Value,
        cancel: Option<super::CancelHandle>,
    ) -> Result<Value, HostFailure> {
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("task http request missing url"))?;
        let url = self.policy.authorize_task_url(raw_url)?;
        check_public_dns(&url).await?;
        let method_text = params
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .trim()
            .to_ascii_uppercase();
        if !matches!(
            method_text.as_str(),
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"
        ) {
            return Err(HostFailure::bad_params("unsupported HTTP method"));
        }
        let method = reqwest::Method::from_bytes(method_text.as_bytes())
            .map_err(|_| HostFailure::bad_params("HTTP method is invalid"))?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| HostFailure::failed("failed to build task HTTP client"))?;
        let mut request = client.request(method, url.clone());
        if let Some(headers) = params.get("headers").and_then(Value::as_object) {
            if headers.len() > 64 {
                return Err(HostFailure::bad_params("too many request headers"));
            }
            for (name, value) in headers {
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "host"
                        | "connection"
                        | "content-length"
                        | "transfer-encoding"
                        | "proxy-authorization"
                ) {
                    continue;
                }
                let Some(text) = value.as_str() else {
                    continue;
                };
                request = request.header(name.as_str(), text);
            }
        }
        match params.get("body") {
            None | Some(Value::Null) => {}
            Some(Value::String(text)) => {
                if text.len() > MAX_RESPONSE_BYTES {
                    return Err(HostFailure::too_large("task request body exceeds 2 MiB"));
                }
                request = request.body(text.clone());
            }
            Some(other) => {
                let text = other.to_string();
                if text.len() > MAX_RESPONSE_BYTES {
                    return Err(HostFailure::too_large("task request body exceeds 2 MiB"));
                }
                request = request.body(text);
            }
        }
        let send = tokio::select! {
            _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
            result = request.send() => result,
        };
        let mut response = send.map_err(|error| HostFailure::failed(http_error_message(&error)))?;
        let status = response.status();
        let status_text = status.canonical_reason().unwrap_or("").to_string();
        let final_url = response.url().as_str().to_string();
        let mut headers_map = serde_json::Map::new();
        let mut set_cookies = Vec::new();
        for (name, value) in response.headers().iter() {
            let Ok(text) = value.to_str() else { continue };
            if name.as_str().eq_ignore_ascii_case("set-cookie") {
                set_cookies.push(text.to_string());
            }
            headers_map.insert(name.as_str().to_string(), Value::String(text.to_string()));
        }
        let mut body = Vec::new();
        loop {
            let next = tokio::select! {
                _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                chunk = response.chunk() => chunk,
            };
            let chunk = match next {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(_) => return Err(HostFailure::failed("task HTTP response read failed")),
            };
            if body.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
                return Err(HostFailure::too_large("task HTTP response exceeds 2 MiB"));
            }
            body.extend_from_slice(&chunk);
        }
        let body_text = String::from_utf8_lossy(&body).into_owned();
        Ok(json!({
            "ok": status.is_success(),
            "status": status.as_u16(),
            "statusText": status_text,
            "url": final_url,
            "headers": headers_map,
            "setCookies": set_cookies,
            "body": body_text,
        }))
    }
}

#[async_trait]
impl HostBridge for TaskHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        match request.method.as_str() {
            "task.log" => log_call(&self.logs, &request.params),
            "task.storage_get" => self.storage_get(&request.params),
            "task.storage_set" => self.storage_set(&request.params),
            "task.storage_delete" => self.storage_delete(&request.params),
            "task.storage_keys" => self.storage_keys(),
            "task.crypto" => crypto_helper(&request.params),
            "task.http" => self.http_request(&request.params, request.cancel).await,
            "task.notify" => {
                if !self.policy.notify {
                    return Err(HostFailure::forbidden(
                        "plugin did not declare permissions.notify",
                    ));
                }
                // No global notification channel is bound in this runtime;
                // never claim a notification was sent.
                Ok(json!({ "sent": false, "reason": "notify_host_not_configured" }))
            }
            "task.captcha" => {
                if !self.policy.captcha {
                    return Err(HostFailure::forbidden(
                        "plugin did not declare permissions.captcha",
                    ));
                }
                Err(HostFailure::new(
                    "host_missing",
                    "captcha interaction bridge is not configured",
                ))
            }
            other => Err(HostFailure::forbidden(format!(
                "task host does not implement method {other}"
            ))),
        }
    }
}

fn storage_key(params: &Value) -> Result<&str, HostFailure> {
    let key = params
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| HostFailure::bad_params("storage key is missing"))?;
    if key.is_empty() || key.len() > 128 || key.chars().any(char::is_control) {
        return Err(HostFailure::bad_params(
            "storage key length must be 1..=128",
        ));
    }
    Ok(key)
}

async fn wait_cancel(cancel: Option<&super::CancelHandle>) {
    match cancel {
        Some(cancel) => cancel.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

async fn check_public_dns(url: &url::Url) -> Result<(), HostFailure> {
    let host = url
        .host_str()
        .ok_or_else(|| HostFailure::bad_params("request URL misses host"))?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if crate::net_guard::is_forbidden_ip(ip) {
            return Err(HostFailure::forbidden("request targets a private IP"));
        }
        return Ok(());
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| HostFailure::failed("request host DNS lookup failed"))?;
    let mut any = false;
    for addr in addrs {
        any = true;
        if crate::net_guard::is_forbidden_ip(addr.ip()) {
            return Err(HostFailure::forbidden(
                "request host resolves to a private IP",
            ));
        }
    }
    if !any {
        return Err(HostFailure::failed("request host has no addresses"));
    }
    Ok(())
}

fn http_error_message(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "HTTP request timed out".to_string()
    } else if error.is_connect() {
        "HTTP connection failed".to_string()
    } else {
        "HTTP request failed".to_string()
    }
}

pub fn failure_from_host(error: HostFailure) -> RuntimeFailure {
    let retryable = matches!(error.code.as_str(), "timeout" | "io" | "failed");
    RuntimeFailure::new(error.code, error.message, retryable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::policy::PermissionPolicy;
    use crate::plugin_runtime::PluginFamily;

    fn provider_policy() -> Arc<PermissionPolicy> {
        Arc::new(
            PermissionPolicy::provider_from_manifests(
                &json!({
                    "protocol": 1,
                    "provider_category": "agent",
                    "providers": [{"id": "demo"}]
                }),
                &json!({
                    "abi": 1,
                    "requires": ["clock.v1", "runtime.platform.v1", "random.v1", "chat.stream.v1"],
                    "origins": [],
                    "memory_mib": 128
                }),
            )
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn deny_host_refuses_every_method() {
        let failure = DenyHost
            .call(HostCallRequest::new("clock.now", json!({})))
            .await
            .unwrap_err();
        assert_eq!(failure.code, "forbidden");
    }

    #[tokio::test]
    async fn provider_host_serves_only_declared_capabilities() {
        let host = ProviderHost::new(provider_policy());
        assert!(host
            .call(HostCallRequest::new("clock.now", json!({})))
            .await
            .is_ok());
        assert_eq!(
            host.call(HostCallRequest::new("runtime.platform", json!({})))
                .await
                .unwrap(),
            json!(platform_name())
        );
        assert!(
            host.call(HostCallRequest::new(
                "http.open",
                json!({"url": "https://example.com"})
            ))
            .await
            .unwrap_err()
            .code
                == "forbidden"
        );
        // Explicitly unimplemented/absent authorities never become allowed.
        assert!(host
            .call(HostCallRequest::new(
                "fs.read_file",
                json!({"path": "/etc/passwd"})
            ))
            .await
            .is_err());
        assert!(host
            .call(HostCallRequest::new("account.get", json!({})))
            .await
            .is_err());
        let random = host
            .call(HostCallRequest::new("random.bytes", json!({"length": 8})))
            .await
            .unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(random.as_str().unwrap())
                .unwrap()
                .len(),
            8
        );
        let batch = host
            .call(HostCallRequest::new("random.bytes", json!({"length": 257})))
            .await
            .unwrap_err();
        assert_eq!(batch.code, "bad_params");
    }

    #[tokio::test]
    async fn provider_host_stream_requires_sink_and_capability() {
        let host = ProviderHost::new(provider_policy());
        let no_sink = host
            .call(HostCallRequest::new("stream.head", json!({"status": 200})))
            .await
            .unwrap_err();
        assert_eq!(no_sink.code, "forbidden");
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let mut request = HostCallRequest::new(
            "stream.chunk",
            json!({"data": base64::engine::general_purpose::STANDARD.encode(b"data: x\n\n")}),
        );
        request.events = Some(tx);
        host.call(request).await.unwrap();
        match rx.recv().await.unwrap() {
            InvocationEvent::Chunk { data } => assert_eq!(data, b"data: x\n\n"),
            other => panic!("unexpected event {other:?}"),
        }
    }

    #[tokio::test]
    async fn provider_account_record_is_only_returned_when_explicitly_injected() {
        let policy = Arc::new(
            PermissionPolicy::provider_from_manifests(
                &json!({"protocol": 1, "providers": [{"id": "demo"}]}),
                &json!({"abi": 1, "requires": ["accounts.cas.v1"], "origins": []}),
            )
            .unwrap(),
        );
        let host = ProviderHost::with_account(policy.clone(), Some(json!({"id": "acc-1"})));
        assert_eq!(
            host.call(HostCallRequest::new("account.get", json!({})))
                .await
                .unwrap(),
            json!({"id": "acc-1"})
        );
        assert!(host
            .call(HostCallRequest::new("account.update", json!({})))
            .await
            .is_err());
        let no_account = ProviderHost::new(policy);
        assert!(no_account
            .call(HostCallRequest::new("account.get", json!({})))
            .await
            .is_err());
    }

    fn task_policy(permissions: Value) -> Arc<PermissionPolicy> {
        Arc::new(PermissionPolicy::task_from_permissions(&permissions).unwrap())
    }

    #[tokio::test]
    async fn task_host_enforces_storage_limits_and_permissions() {
        let host = TaskHost::new(task_policy(json!({})), BTreeMap::new());
        assert_eq!(
            host.call(HostCallRequest::new(
                "task.storage_set",
                json!({"key": "k", "value": "v"})
            ))
            .await
            .unwrap(),
            json!(true)
        );
        assert_eq!(
            host.call(HostCallRequest::new(
                "task.storage_get",
                json!({"key": "k"})
            ))
            .await
            .unwrap(),
            json!("v")
        );
        assert_eq!(
            host.call(HostCallRequest::new("task.storage_keys", json!({})))
                .await
                .unwrap(),
            json!(["k"])
        );
        assert!(host
            .call(HostCallRequest::new(
                "task.storage_set",
                json!({"key": "big", "value": "x".repeat(MAX_STORAGE_BYTES + 1)})
            ))
            .await
            .is_err());
        assert!(host
            .call(HostCallRequest::new(
                "task.storage_set",
                json!({"key": "", "value": "x"})
            ))
            .await
            .is_err());
        assert!(
            host.call(HostCallRequest::new("task.notify", json!({"title": "t"})))
                .await
                .unwrap_err()
                .code
                == "forbidden"
        );
        assert!(
            host.call(HostCallRequest::new("task.captcha", json!({})))
                .await
                .unwrap_err()
                .code
                == "forbidden"
        );
        let snapshot = host.storage_snapshot().unwrap();
        assert!(snapshot.0);
        assert_eq!(snapshot.1.get("k").map(String::as_str), Some("v"));
    }

    #[tokio::test]
    async fn task_host_http_denies_undeclared_and_private_hosts_before_io() {
        let host = TaskHost::new(
            task_policy(json!({"domains": ["api.example.com"], "notify": true})),
            BTreeMap::new(),
        );
        for bad in [
            "https://evil.example.net/x",
            "http://127.0.0.1/x",
            "http://localhost/x",
            "file:///etc/passwd",
        ] {
            let failure = host
                .call(HostCallRequest::new(
                    "task.http",
                    json!({"url": bad, "method": "GET"}),
                ))
                .await
                .unwrap_err();
            assert_eq!(failure.code, "forbidden", "expected denial for {bad}");
        }
        // Declared notify without a bound channel never claims success.
        assert_eq!(
            host.call(HostCallRequest::new("task.notify", json!({"title": "t"})))
                .await
                .unwrap(),
            json!({"sent": false, "reason": "notify_host_not_configured"})
        );
    }

    #[test]
    fn task_crypto_helper_matches_known_vectors() {
        assert_eq!(
            crypto_helper(&json!({"op": "md5", "a1": "abc"})).unwrap(),
            json!("900150983cd24fb0d6963f7d28e17f72")
        );
        assert_eq!(
            crypto_helper(&json!({"op": "sha256", "a1": "abc"})).unwrap(),
            json!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(
            crypto_helper(&json!({"op": "base64Encode", "a1": "hi"})).unwrap(),
            json!("aGk=")
        );
        assert_eq!(
            crypto_helper(&json!({"op": "base64Decode", "a1": "aGk="})).unwrap(),
            json!("hi")
        );
        assert!(crypto_helper(&json!({"op": "nope"})).is_err());
    }

    #[test]
    fn log_sink_is_bounded() {
        let log = CtxLog::new(32);
        log.append("log", &"x".repeat(100));
        assert!(log.byte_len() <= 32);
        let first = log.take();
        assert!(!first.is_empty());
        assert_eq!(log.byte_len(), 0);
        log.append("info", "ok");
        assert!(log.snapshot().contains("[info] ok"));
    }

    #[test]
    fn family_checkpoint_matches_provider_host_usage() {
        assert_eq!(provider_policy().family, PluginFamily::AgentWasm);
    }
}
