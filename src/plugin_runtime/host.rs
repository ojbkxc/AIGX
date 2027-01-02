//! Host-call mediation. Workers never touch files, sockets or credentials
//! directly: every request is re-authorized here against the validated policy.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};

use super::policy::{PermissionPolicy, PolicyError};
use super::{
    catalog_store, codearts_host, desktop_credentials, failure_code, host_protocol, EventSender,
    InvocationContext, InvocationEvent, RuntimeFailure,
};

pub const MAX_LOG_BYTES: usize = 64 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_PROVIDER_STREAM_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_STORAGE_KEYS: usize = 256;
pub const MAX_STORAGE_BYTES: usize = 256 * 1024;
pub const MAX_HTTP_HANDLES: usize = 8;
pub const MAX_STATE_VALUE_BYTES: usize = 256 * 1024;
pub const MAX_STATE_TOTAL_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_LEDGER_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_SESSION_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_SESSION_ENTRIES: usize = 256;
pub const MAX_RESOURCE_BYTES: usize = 96 * 1024 * 1024;
pub const MAX_RESOURCES: usize = 16;
pub const MAX_RESOURCE_GROUPS: usize = 32;
pub const MAX_CONVERTER_GROUPS: usize = 32;
pub const MAX_LOCK_GUARDS: usize = 64;
const MAX_PUBLIC_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_PUBLIC_IMAGE_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_PUBLIC_IMAGE_REDIRECTS: usize = 3;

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
struct LogEntry {
    level: String,
    message: String,
}

impl LogEntry {
    fn line(&self) -> String {
        format!("[{}] {}", self.level, self.message)
    }
}

#[derive(Debug, Default)]
struct LogInner {
    lines: Vec<LogEntry>,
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
        let prefix = format!("[{level}] ");
        let clipped_message = clipped
            .strip_prefix(&prefix)
            .unwrap_or(clipped.as_str())
            .to_string();
        inner.bytes += clipped.len() + separator;
        inner.lines.push(LogEntry {
            level: level.to_string(),
            message: clipped_message,
        });
    }

    pub fn take(&self) -> String {
        self.inner
            .lock()
            .map(|mut inner| {
                inner.bytes = 0;
                let lines = std::mem::take(&mut inner.lines);
                lines
                    .iter()
                    .map(LogEntry::line)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
    }

    pub fn snapshot(&self) -> String {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .lines
                    .iter()
                    .map(LogEntry::line)
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
    }

    /// Structured log entries `(level, message)` in capture order.
    pub fn entries(&self) -> Vec<(String, String)> {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .lines
                    .iter()
                    .map(|entry| (entry.level.clone(), entry.message.clone()))
                    .collect()
            })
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

#[derive(Clone)]
struct StateEntry {
    revision: u64,
    schema: u32,
    expires: i64,
    value: Value,
    bytes: usize,
}

struct LockGuardEntry {
    guard: tokio::sync::OwnedMutexGuard<()>,
    acquired: Instant,
}

struct ResourceEntry {
    invocation: String,
    mime: String,
    data: Vec<u8>,
    sealed: bool,
    last_touch: Instant,
}

struct ConverterEntry {
    invocation: String,
    converter: host_protocol::ProtocolConverter,
    last_touch: Instant,
}

#[derive(Default)]
struct HostState {
    account_states: Mutex<HashMap<String, StateEntry>>,
    transient_states: Mutex<HashMap<String, StateEntry>>,
    sequence: AtomicU64,
    ledger: Mutex<HashMap<String, Value>>,
    settings: Mutex<HashMap<String, Value>>,
    sessions: Mutex<HashMap<String, (i64, Value)>>,
    locks: Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>,
    guards: Mutex<HashMap<String, LockGuardEntry>>,
    resources: Mutex<HashMap<String, ResourceEntry>>,
    resource_order: Mutex<VecDeque<String>>,
    converters: Mutex<HashMap<String, ConverterEntry>>,
    converter_order: Mutex<VecDeque<String>>,
    public_downloaded: Mutex<HashMap<String, usize>>,
    legacy_taken: Mutex<bool>,
    refresh_used: Mutex<HashSet<String>>,
    stream_heads: Mutex<HashSet<String>>,
}

impl HostState {
    fn invocation_id(request: &HostCallRequest) -> String {
        request
            .context
            .as_ref()
            .map(|context| context.invocation_id.clone())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| "default".to_string())
    }

    fn provider(policy: &PermissionPolicy, request: &HostCallRequest) -> Option<String> {
        if let Some(provider) = policy.provider_id() {
            if !provider.is_empty() {
                return Some(provider.to_string());
            }
        }
        request
            .context
            .as_ref()
            .map(|context| context.account_id.clone())
            .filter(|value| !value.is_empty())
    }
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
    state: Arc<HostState>,
    sessions: Arc<codearts_host::CodeArtsSessions>,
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
            state: Arc::new(HostState::default()),
            sessions: Arc::new(codearts_host::CodeArtsSessions::new()),
        }
    }

    pub fn logs(&self) -> &CtxLog {
        &self.logs
    }

    pub fn codearts_sessions(&self) -> Arc<codearts_host::CodeArtsSessions> {
        self.sessions.clone()
    }

    fn account_id(&self, request: &HostCallRequest) -> Result<String, HostFailure> {
        if let Some(account) = request
            .context
            .as_ref()
            .map(|context| context.account_id.as_str())
            .filter(|account| !account.is_empty())
        {
            return Ok(account.to_string());
        }
        if let Some(account) = self
            .account
            .as_ref()
            .and_then(|value| value.get("id"))
            .and_then(Value::as_str)
            .filter(|account| !account.is_empty())
        {
            return Ok(account.to_string());
        }
        Err(HostFailure::forbidden(
            "no account context was granted to this invocation",
        ))
    }

    fn provider_id(&self, request: &HostCallRequest) -> Result<String, HostFailure> {
        HostState::provider(&self.policy, request)
            .ok_or_else(|| HostFailure::forbidden("no provider context is bound to this host"))
    }

    fn check_method_capability(&self, method: &str) -> Result<(), HostFailure> {
        let capability = match method {
            "clock.now" | "clock.sleep" => "clock.v1",
            "runtime.platform" => "runtime.platform.v1",
            "runtime.architecture" => "runtime.architecture.v1",
            "random.bytes" => "random.v1",
            "http.open" | "http.read" | "http.close" => "http.v1",
            "stream.head" | "stream.chunk" | "stream.close" => "chat.stream.v1",
            "account.get" | "account.update" | "ledger.get" | "ledger.put" => "accounts.cas.v1",
            "state.get" | "state.compare_exchange" => "state.v1",
            "sessions.put" | "sessions.get" | "sessions.remove" | "session.put" | "session.get"
            | "session.remove" => "sessions.v1",
            "request.context" => "request.context.v1",
            "settings.get" => "settings.v1",
            "catalog.get" => "catalog.v1",
            "lock.acquire" | "lock.release" => "locks.v1",
            "resource.create" | "resource.append" | "resource.seal" | "resource.read"
            | "resource.remove" => "resources.v1",
            "resource.fetch_public" => "resources.fetch-public.v1",
            "protocol.request" | "protocol.open" | "protocol.push" | "protocol.close" => {
                "protocol.convert.v1"
            }
            "native.call" => "native.helpers.v1",
            "desktop.credentials.read" => "desktop.credentials.v1",
            "credentials.legacy.take" => "credentials.legacy-import.v1",
            "codearts.session.open" | "codearts.session.close" => "http.codearts-session.v1",
            "codearts.login.start"
            | "codearts.login.poll"
            | "codearts.login.callback"
            | "codearts.login.cancel" => "login.codearts.v1",
            "credential.codearts.refresh" => "credential.codearts-refresh.v1",
            "crypto.pow.solve" => "crypto.pow.v1",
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
        invocation: &str,
    ) -> Result<Value, HostFailure> {
        let timeout = if let Some(value) = params.get("timeout_ms") {
            let millis = match value {
                Value::Number(number) if number.is_u64() => number.as_u64(),
                _ => None,
            }
            .ok_or_else(|| HostFailure::bad_params("timeout_ms must be an unsigned integer"))?;
            require_capability(&self.policy, "http.timeout.v1")?;
            Duration::from_millis(millis.clamp(1000, 600_000))
        } else {
            Duration::from_secs(60)
        };
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("http.open missing url"))?;
        let url = self.policy.authorize_provider_url(raw_url)?;
        let (pinned_host, pinned_addrs) = check_public_dns(&url).await?;
        let method = reqwest::Method::from_bytes(
            params
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .as_bytes(),
        )
        .map_err(|_| HostFailure::bad_params("http.open method is invalid"))?;
        let mut client_builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15).min(timeout))
            .timeout(timeout);
        if params.get("account_direct").and_then(Value::as_bool) == Some(true) {
            client_builder = client_builder.no_proxy();
        } else if let Some(proxy_url) = params
            .get("account_proxy_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let normalized = proxy_url
                .strip_prefix("socks5://")
                .map(|rest| format!("socks5h://{rest}"))
                .unwrap_or_else(|| proxy_url.to_owned());
            let proxy = reqwest::Proxy::all(&normalized)
                .map_err(|_| HostFailure::failed("account proxy configuration is invalid"))?;
            client_builder = client_builder.proxy(proxy);
        }
        if !pinned_addrs.is_empty() {
            client_builder = client_builder.resolve_to_addrs(&pinned_host, &pinned_addrs);
        }
        let client = client_builder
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
        let body_resource = params.get("body_resource").filter(|value| !value.is_null());
        let multipart = params.get("multipart").filter(|value| !value.is_null());
        let has_body = params.get("body").is_some_and(|value| !value.is_null());
        if body_resource.is_some() as u8 + multipart.is_some() as u8 + has_body as u8 > 1 {
            return Err(HostFailure::bad_params(
                "http.open accepts only one request body form",
            ));
        }
        if let Some(resource) = body_resource {
            require_capability(&self.policy, "resources.v1")?;
            let id = resource
                .as_str()
                .ok_or_else(|| HostFailure::bad_params("body_resource must be a resource id"))?;
            let bytes = self.resource_raw(invocation, id)?;
            request = request.body(bytes);
        } else if let Some(multipart) = multipart {
            require_capability(&self.policy, "resources.v1")?;
            request = request.multipart(self.build_multipart(invocation, multipart)?);
        } else if let Some(body) = params.get("body").and_then(Value::as_str) {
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

    fn resource_key(invocation: &str, id: &str) -> String {
        format!("{invocation}\0{id}")
    }

    fn invocation_bytes(&self, invocation: &str) -> usize {
        self.state
            .resources
            .lock()
            .map(|items| {
                items
                    .values()
                    .filter(|entry| entry.invocation == invocation)
                    .map(|entry| entry.data.len())
                    .sum()
            })
            .unwrap_or(0)
    }

    fn invocation_resource_count(&self, invocation: &str) -> usize {
        self.state
            .resources
            .lock()
            .map(|items| {
                items
                    .values()
                    .filter(|entry| entry.invocation == invocation)
                    .count()
            })
            .unwrap_or(0)
    }

    fn prune_resource_groups(&self, invocation: &str) {
        if let Ok(mut order) = self.state.resource_order.lock() {
            if order.len() > MAX_RESOURCE_GROUPS
                && !order.iter().any(|item| item.as_str() == invocation)
            {
                if let Some(old) = order.pop_front() {
                    if let Ok(mut items) = self.state.resources.lock() {
                        items.retain(|_, entry| entry.invocation != old);
                    }
                    if let Ok(mut downloaded) = self.state.public_downloaded.lock() {
                        downloaded.remove(&old);
                    }
                }
            }
            if !order.iter().any(|item| item.as_str() == invocation) {
                order.push_back(invocation.to_string());
            }
        }
    }

    fn prune_converter_groups(&self, invocation: &str) {
        if let Ok(mut order) = self.state.converter_order.lock() {
            if order.len() > MAX_CONVERTER_GROUPS
                && !order.iter().any(|item| item.as_str() == invocation)
            {
                if let Some(old) = order.pop_front() {
                    if let Ok(mut items) = self.state.converters.lock() {
                        items.retain(|_, entry| entry.invocation != old);
                    }
                }
            }
            if !order.iter().any(|item| item.as_str() == invocation) {
                order.push_back(invocation.to_string());
            }
        }
    }

    fn resource_raw(&self, invocation: &str, id: &str) -> Result<Vec<u8>, HostFailure> {
        let key = Self::resource_key(invocation, id);
        let items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        let entry = items
            .get(&key)
            .ok_or_else(|| HostFailure::not_found("resource does not belong to this invocation"))?;
        if !entry.sealed {
            return Err(HostFailure::bad_params("resource is not sealed"));
        }
        Ok(entry.data.clone())
    }

    fn build_multipart(
        &self,
        invocation: &str,
        multipart: &Value,
    ) -> Result<reqwest::multipart::Form, HostFailure> {
        let valid_name = |value: &str| {
            !value.is_empty()
                && value.len() <= 256
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-[]".contains(&byte))
        };
        let fields = multipart
            .get("fields")
            .and_then(Value::as_object)
            .filter(|fields| fields.len() <= 64)
            .ok_or_else(|| HostFailure::bad_params("multipart fields are invalid"))?;
        let files = multipart
            .get("files")
            .and_then(Value::as_array)
            .filter(|files| files.len() <= 16)
            .ok_or_else(|| HostFailure::bad_params("multipart files are invalid"))?;
        let mut total = 0usize;
        let mut form = reqwest::multipart::Form::new();
        for (key, value) in fields {
            let Some(text) = value.as_str() else {
                return Err(HostFailure::bad_params("multipart field must be text"));
            };
            if !valid_name(key) {
                return Err(HostFailure::bad_params("multipart field name is invalid"));
            }
            total = total.saturating_add(text.len());
            if total > 1024 * 1024 {
                return Err(HostFailure::too_large("multipart text fields exceed 1 MiB"));
            }
            form = form.text(key.clone(), text.to_string());
        }
        for file in files {
            let field = file.get("field").and_then(Value::as_str).unwrap_or("");
            let filename = file.get("filename").and_then(Value::as_str).unwrap_or("");
            if !valid_name(field) || !valid_name(filename) {
                return Err(HostFailure::bad_params("multipart file names are invalid"));
            }
            let resource = file
                .get("resource")
                .and_then(Value::as_str)
                .ok_or_else(|| HostFailure::bad_params("multipart file misses resource"))?;
            let bytes = self.resource_raw(invocation, resource)?;
            total = total.saturating_add(bytes.len());
            if total > MAX_RESOURCE_BYTES {
                return Err(HostFailure::too_large(
                    "multipart upload exceeds resource limit",
                ));
            }
            let content_type = file
                .get("content_type")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream");
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name(filename.to_string())
                .mime_str(content_type)
                .map_err(|_| HostFailure::bad_params("multipart file content type is invalid"))?;
            form = form.part(field.to_string(), part);
        }
        Ok(form)
    }

    fn resource_create(&self, params: &Value, invocation: &str) -> Result<Value, HostFailure> {
        let mime = params
            .get("mime")
            .and_then(Value::as_str)
            .filter(|mime| {
                matches!(
                    *mime,
                    "image/png" | "image/jpeg" | "image/webp" | "application/octet-stream"
                )
            })
            .ok_or_else(|| HostFailure::bad_params("resource mime type is invalid"))?;
        self.prune_resource_groups(invocation);
        if self.invocation_resource_count(invocation) >= MAX_RESOURCES {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "resources per call exceed 16",
            ));
        }
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random)
            .map_err(|_| HostFailure::failed("system randomness unavailable"))?;
        let id = format!(
            "blob-{}",
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let mut items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        items.insert(
            Self::resource_key(invocation, &id),
            ResourceEntry {
                invocation: invocation.to_string(),
                mime: mime.to_string(),
                data: Vec::new(),
                sealed: false,
                last_touch: Instant::now(),
            },
        );
        Ok(json!({ "id": id }))
    }

    fn resource_append(&self, params: &Value, invocation: &str) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.append missing id"))?;
        let encoded = params
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.append missing data"))?;
        if encoded.len() > 96 * 1024 {
            return Err(HostFailure::too_large("resource chunk exceeds 96 KiB"));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| HostFailure::bad_params("resource data is not base64"))?;
        let mut items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        let key = Self::resource_key(invocation, id);
        let current_total: usize = items
            .values()
            .filter(|entry| entry.invocation == invocation)
            .map(|entry| entry.data.len())
            .sum();
        if current_total.saturating_add(bytes.len()) > MAX_RESOURCE_BYTES {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "resources per call exceed 96 MiB",
            ));
        }
        let entry = items
            .get_mut(&key)
            .ok_or_else(|| HostFailure::not_found("resource does not belong to this invocation"))?;
        if entry.sealed {
            return Err(HostFailure::bad_params("resource is already sealed"));
        }
        entry.data.extend_from_slice(&bytes);
        entry.last_touch = Instant::now();
        Ok(json!({ "size": entry.data.len() }))
    }

    fn resource_seal(&self, params: &Value, invocation: &str) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.seal missing id"))?;
        let mut items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        let entry = items
            .get_mut(&Self::resource_key(invocation, id))
            .ok_or_else(|| HostFailure::not_found("resource does not belong to this invocation"))?;
        if entry.data.is_empty() {
            return Err(HostFailure::bad_params("cannot seal an empty resource"));
        }
        entry.sealed = true;
        entry.last_touch = Instant::now();
        Ok(json!({ "id": id, "size": entry.data.len(), "mime": entry.mime }))
    }

    fn resource_read(&self, params: &Value, invocation: &str) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.read missing id"))?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let length = params.get("length").and_then(Value::as_u64).unwrap_or(0) as usize;
        if length == 0 || length > 64 * 1024 {
            return Err(HostFailure::bad_params("resource read length is invalid"));
        }
        let items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        let entry = items
            .get(&Self::resource_key(invocation, id))
            .ok_or_else(|| HostFailure::not_found("resource does not belong to this invocation"))?;
        if offset > entry.data.len() {
            return Err(HostFailure::bad_params(
                "resource read offset is out of range",
            ));
        }
        let end = offset.saturating_add(length).min(entry.data.len());
        Ok(json!({
            "data": base64::engine::general_purpose::STANDARD.encode(&entry.data[offset..end]),
            "done": end == entry.data.len(),
            "size": entry.data.len(),
        }))
    }

    fn resource_remove(&self, params: &Value, invocation: &str) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.remove missing id"))?;
        if let Ok(mut items) = self.state.resources.lock() {
            items.remove(&Self::resource_key(invocation, id));
        }
        Ok(Value::Null)
    }

    async fn fetch_public_image(
        &self,
        params: &Value,
        invocation: &str,
        cancel: Option<super::CancelHandle>,
    ) -> Result<Value, HostFailure> {
        require_capability(&self.policy, "resources.fetch-public.v1")?;
        require_capability(&self.policy, "resources.v1")?;
        let object = params
            .as_object()
            .filter(|object| object.len() == 1 && object.contains_key("url"))
            .ok_or_else(|| HostFailure::bad_params("resource.fetch_public accepts only url"))?;
        let raw_url = object
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| HostFailure::bad_params("resource.fetch_public url must be text"))?;
        self.prune_resource_groups(invocation);
        if self.invocation_resource_count(invocation) >= MAX_RESOURCES {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "resources per call exceed 16",
            ));
        }
        let remaining = MAX_RESOURCE_BYTES.saturating_sub(self.invocation_bytes(invocation));
        let already: usize = self
            .state
            .public_downloaded
            .lock()
            .ok()
            .and_then(|map| map.get(invocation).copied())
            .unwrap_or(0);
        if already >= MAX_PUBLIC_IMAGE_TOTAL_BYTES {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "public image downloads per call exceed 64 MiB",
            ));
        }
        let mut url = url::Url::parse(raw_url.trim())
            .map_err(|_| HostFailure::bad_params("public image url is invalid"))?;
        let mut downloaded = already;
        let image = tokio::select! {
            _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
            result = async {
                for redirects in 0..=MAX_PUBLIC_IMAGE_REDIRECTS {
                    validate_public_image_url(&url)?;
                    let host = url
                        .host_str()
                        .ok_or_else(|| HostFailure::bad_params("public image url misses host"))?
                        .trim_matches(['[', ']'])
                        .to_string();
                    let addrs = tokio::net::lookup_host((host.as_str(), 443))
                        .await
                        .map_err(|_| HostFailure::failed("public image DNS lookup failed"))?
                        .collect::<Vec<_>>();
                    if addrs.is_empty() {
                        return Err(HostFailure::failed("public image host has no addresses"));
                    }
                    if addrs.iter().any(|addr| !public_image_ip(addr.ip())) {
                        return Err(HostFailure::forbidden("public image host resolves to a non-public address"));
                    }
                    let mut client_builder = reqwest::Client::builder()
                        .no_proxy()
                        .redirect(reqwest::redirect::Policy::none())
                        .connect_timeout(Duration::from_secs(10))
                        .timeout(Duration::from_secs(30));
                    if host.parse::<std::net::IpAddr>().is_err() {
                        client_builder = client_builder.resolve_to_addrs(&host, &addrs);
                    }
                    let client = client_builder
                        .build()
                        .map_err(|_| HostFailure::failed("failed to build public image client"))?;
                    let mut response = client
                        .get(url.clone())
                        .header("user-agent", "Agent2API-PublicImages/1.0")
                        .header("accept", "image/png, image/jpeg, image/webp")
                        .header("accept-encoding", "identity")
                        .send()
                        .await
                        .map_err(|_| HostFailure::failed("public image request failed"))?;
                    if response.status().is_redirection() {
                        if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                            return Err(HostFailure::failed("public image returned an unsupported redirect"));
                        }
                        if redirects == MAX_PUBLIC_IMAGE_REDIRECTS {
                            return Err(HostFailure::failed("public image redirects exceed 3"));
                        }
                        let mut locations = response.headers().get_all("location").iter();
                        let location = locations
                            .next()
                            .and_then(|value| value.to_str().ok())
                            .ok_or_else(|| HostFailure::failed("public image redirect misses location"))?;
                        if locations.next().is_some() {
                            return Err(HostFailure::failed("public image redirect is ambiguous"));
                        }
                        url = url
                            .join(location)
                            .map_err(|_| HostFailure::bad_params("public image redirect url is invalid"))?;
                        continue;
                    }
                    if response.status() != reqwest::StatusCode::OK {
                        return Err(HostFailure::failed("public image download returned non-200"));
                    }
                    let mime = public_image_mime(response.headers())?;
                    if response.headers().get_all("content-encoding").iter().any(|value| {
                        value
                            .to_str()
                            .map_or(true, |text| !text.trim().eq_ignore_ascii_case("identity"))
                    }) {
                        return Err(HostFailure::failed("public image content encoding is unsupported"));
                    }
                    let budget = MAX_PUBLIC_IMAGE_BYTES
                        .min(remaining)
                        .min(MAX_PUBLIC_IMAGE_TOTAL_BYTES.saturating_sub(downloaded));
                    if response
                        .content_length()
                        .is_some_and(|length| length > budget as u64)
                    {
                        return Err(HostFailure::new(
                            "plugin_resource_limit",
                            "public image exceeds 32 MiB / 64 MiB / 96 MiB limits",
                        ));
                    }
                    let mut bytes = Vec::new();
                    while let Some(chunk) = response
                        .chunk()
                        .await
                        .map_err(|_| HostFailure::failed("public image download interrupted"))?
                    {
                        downloaded = downloaded.saturating_add(chunk.len());
                        if downloaded > MAX_PUBLIC_IMAGE_TOTAL_BYTES
                            || bytes.len().saturating_add(chunk.len()) > budget
                        {
                            return Err(HostFailure::new(
                                "plugin_resource_limit",
                                "public image exceeds 32 MiB / 64 MiB / 96 MiB limits",
                            ));
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    if bytes.is_empty() {
                        return Err(HostFailure::failed("public image is empty"));
                    }
                    check_public_image_magic(&bytes, mime)?;
                    return Ok((bytes, mime));
                }
                Err(HostFailure::failed("public image redirects exceed 3"))
            } => result?,
        };
        if let Ok(mut map) = self.state.public_downloaded.lock() {
            map.insert(invocation.to_string(), downloaded);
        }
        let (bytes, mime) = image;
        let size = bytes.len();
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random)
            .map_err(|_| HostFailure::failed("system randomness unavailable"))?;
        let id = format!(
            "blob-{}",
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let mut items = self
            .state
            .resources
            .lock()
            .map_err(|_| HostFailure::failed("resource store lock poisoned"))?;
        items.insert(
            Self::resource_key(invocation, &id),
            ResourceEntry {
                invocation: invocation.to_string(),
                mime: mime.to_string(),
                data: bytes,
                sealed: true,
                last_touch: Instant::now(),
            },
        );
        Ok(json!({ "id": id, "size": size, "mime": mime }))
    }

    fn state_invoke(
        &self,
        method: &str,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let key = params
            .get("key")
            .and_then(Value::as_str)
            .filter(|key| !key.is_empty() && key.len() <= 128 && !key.contains('\0'))
            .ok_or_else(|| HostFailure::bad_params("plugin state key is invalid"))?;
        if params.get("conversation").is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|key| key.is_empty() || key.len() > 256 || key.contains('\0'))
        }) {
            return Err(HostFailure::bad_params("conversation state id is invalid"));
        }
        let schema = params
            .get("schema")
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|schema| *schema > 0)
            .ok_or_else(|| HostFailure::bad_params("plugin state schema is invalid"))?;
        let provider = self.provider_id(request)?;
        match params.get("scope").and_then(Value::as_str) {
            Some("login") => {
                let flow = request
                    .context
                    .as_ref()
                    .map(|context| context.flow.as_str())
                    .filter(|flow| !flow.is_empty())
                    .ok_or_else(|| {
                        HostFailure::forbidden("current call is not bound to a login flow")
                    })?;
                let namespace = format!("{provider}:{flow}");
                self.transient_state_invoke(method, params, &namespace, key, schema, 900_000, 64)
            }
            Some("conversation") => {
                let account = self.account_id(request)?;
                let session = if let Some(conversation) = params.get("conversation") {
                    let conversation = conversation
                        .as_str()
                        .filter(|key| !key.is_empty() && key.len() <= 256 && !key.contains('\0'))
                        .ok_or_else(|| {
                            HostFailure::bad_params("conversation state id is invalid")
                        })?;
                    format!("plugin:{conversation}")
                } else {
                    request
                        .context
                        .as_ref()
                        .map(|context| context.session.clone())
                        .filter(|session| !session.is_empty())
                        .ok_or_else(|| {
                            HostFailure::bad_params("current request misses a session id")
                        })?
                };
                let namespace = format!("{provider}\0{account}\0{account}\0{session}");
                self.transient_state_invoke(method, params, &namespace, key, schema, 900_000, 256)
            }
            Some("account") => {
                let account = self.account_id(request)?;
                let state_key = format!("{provider}\0{account}\0plugin:{key}");
                let mut states = self
                    .state
                    .account_states
                    .lock()
                    .map_err(|_| HostFailure::failed("plugin state lock poisoned"))?;
                if method == "state.get" {
                    return Ok(states
                        .get(&state_key)
                        .map(|entry| {
                            json!({
                                "revision": entry.revision,
                                "schema": entry.schema,
                                "value": entry.value,
                                "compatible": entry.schema == schema,
                            })
                        })
                        .unwrap_or_else(|| {
                            json!({
                                "revision": 0,
                                "schema": schema,
                                "value": Value::Null,
                                "compatible": true,
                            })
                        }));
                }
                let expected = params
                    .get("revision")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| HostFailure::bad_params("state write requires revision"))?;
                let current = states
                    .get(&state_key)
                    .map(|entry| entry.revision)
                    .unwrap_or(0);
                if current != expected {
                    return Ok(json!({ "updated": false, "revision": current }));
                }
                let value = params.get("value").cloned().unwrap_or(Value::Null);
                let bytes = value.to_string().len();
                if bytes > MAX_STATE_VALUE_BYTES {
                    return Err(HostFailure::new(
                        "plugin_resource_limit",
                        "plugin state value exceeds 256 KiB",
                    ));
                }
                let total: usize = states
                    .values()
                    .map(|entry| entry.bytes)
                    .sum::<usize>()
                    .saturating_sub(states.get(&state_key).map(|entry| entry.bytes).unwrap_or(0))
                    .saturating_add(bytes);
                if total > MAX_STATE_TOTAL_BYTES {
                    return Err(HostFailure::new(
                        "plugin_resource_limit",
                        "plugin state exceeds the memory limit",
                    ));
                }
                let revision = self.state.sequence.fetch_add(1, Ordering::Relaxed) + 1;
                states.insert(
                    state_key,
                    StateEntry {
                        revision,
                        schema,
                        expires: 0,
                        value,
                        bytes,
                    },
                );
                Ok(json!({ "updated": true, "revision": revision }))
            }
            _ => Err(HostFailure::bad_params(
                "state scope must be login, conversation or account",
            )),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn transient_state_invoke(
        &self,
        method: &str,
        params: &Value,
        namespace: &str,
        key: &str,
        schema: u32,
        max_ttl: i64,
        limit: usize,
    ) -> Result<Value, HostFailure> {
        let now = crate::clock::now_ms();
        let mut states = self
            .state
            .transient_states
            .lock()
            .map_err(|_| HostFailure::failed("plugin state lock poisoned"))?;
        states.retain(|_, entry| entry.expires > now);
        let id = format!("{namespace}\0{key}");
        if method == "state.get" {
            return Ok(states
                .get(&id)
                .map(|entry| {
                    json!({
                        "revision": entry.revision,
                        "schema": entry.schema,
                        "value": entry.value,
                        "compatible": entry.schema == schema,
                        "expires_at": entry.expires,
                    })
                })
                .unwrap_or_else(|| {
                    json!({
                        "revision": 0,
                        "schema": schema,
                        "value": Value::Null,
                        "compatible": true,
                    })
                }));
        }
        let expected = params
            .get("revision")
            .and_then(Value::as_u64)
            .ok_or_else(|| HostFailure::bad_params("state write requires revision"))?;
        let current = states.get(&id).map(|entry| entry.revision).unwrap_or(0);
        if current != expected {
            return Ok(json!({ "updated": false, "revision": current }));
        }
        let ttl = params
            .get("ttl_ms")
            .and_then(Value::as_i64)
            .unwrap_or(max_ttl)
            .clamp(1000, max_ttl);
        let value = params.get("value").cloned().unwrap_or(Value::Null);
        let bytes = value.to_string().len();
        let previous_bytes = states.get(&id).map(|entry| entry.bytes).unwrap_or(0);
        let total: usize = states.values().map(|entry| entry.bytes).sum();
        let namespaced = states
            .keys()
            .filter(|item| item.starts_with(&format!("{namespace}\0")))
            .count();
        if bytes > MAX_STATE_VALUE_BYTES
            || total.saturating_sub(previous_bytes).saturating_add(bytes) > MAX_STATE_TOTAL_BYTES
            || (!states.contains_key(&id) && namespaced >= limit)
        {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "plugin transient state exceeds capacity limits",
            ));
        }
        let revision = self.state.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        states.insert(
            id,
            StateEntry {
                revision,
                schema,
                expires: now + ttl,
                value,
                bytes,
            },
        );
        Ok(json!({ "updated": true, "revision": revision }))
    }

    fn session_op(&self, method: &str, params: &Value) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 256 && !id.contains('\0'))
            .ok_or_else(|| HostFailure::bad_params("plugin session id is invalid"))?;
        let now = crate::clock::now_ms();
        let mut sessions = self
            .state
            .sessions
            .lock()
            .map_err(|_| HostFailure::failed("plugin session store unavailable"))?;
        sessions.retain(|_, (until, _)| *until > now);
        match method {
            "session.remove" | "sessions.remove" => {
                sessions.remove(id);
                Ok(Value::Null)
            }
            "session.get" | "sessions.get" => Ok(sessions
                .get(id)
                .map(|(_, value)| value.clone())
                .unwrap_or(Value::Null)),
            _ => {
                let value = params.get("value").cloned().unwrap_or(Value::Null);
                if value.to_string().len() > MAX_SESSION_VALUE_BYTES {
                    return Err(HostFailure::new(
                        "plugin_resource_limit",
                        "plugin session value exceeds 64 KiB",
                    ));
                }
                if !sessions.contains_key(id) && sessions.len() >= MAX_SESSION_ENTRIES {
                    return Err(HostFailure::new(
                        "plugin_resource_limit",
                        "plugin session entry limit exceeded",
                    ));
                }
                let ttl = params
                    .get("ttl_ms")
                    .and_then(Value::as_i64)
                    .unwrap_or(300_000)
                    .clamp(1000, 900_000);
                sessions.insert(id.to_string(), (now + ttl, value));
                Ok(Value::Null)
            }
        }
    }

    fn ledger_op(
        &self,
        method: &str,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let account = self.account_id(request)?;
        let provider = self.provider_id(request)?;
        let kind = params
            .get("kind")
            .and_then(Value::as_str)
            .filter(|kind| !kind.is_empty() && kind.len() <= 80 && !kind.contains('\0'))
            .ok_or_else(|| HostFailure::bad_params("plugin ledger kind is invalid"))?;
        let key = format!("{provider}\0{account}\0{kind}");
        if method == "ledger.get" {
            let ledger = self
                .state
                .ledger
                .lock()
                .map_err(|_| HostFailure::failed("plugin ledger lock poisoned"))?;
            return Ok(ledger.get(&key).cloned().unwrap_or(Value::Null));
        }
        let value = params.get("value").cloned().unwrap_or(Value::Null);
        if value.to_string().len() > MAX_LEDGER_VALUE_BYTES {
            return Err(HostFailure::new(
                "plugin_resource_limit",
                "plugin ledger value exceeds 64 KiB",
            ));
        }
        let mut ledger = self
            .state
            .ledger
            .lock()
            .map_err(|_| HostFailure::failed("plugin ledger lock poisoned"))?;
        ledger.insert(key, value);
        Ok(Value::Null)
    }

    async fn lock_acquire(
        &self,
        params: &Value,
        request: &HostCallRequest,
        cancel: Option<super::CancelHandle>,
    ) -> Result<Value, HostFailure> {
        let account = self.account_id(request)?;
        let provider = self.provider_id(request)?;
        let invocation = HostState::invocation_id(request);
        let scope = params.get("scope").and_then(Value::as_str).unwrap_or("");
        let key = if scope == "conversation" {
            let session = if let Some(value) = params.get("conversation") {
                let key = value
                    .as_str()
                    .filter(|key| !key.is_empty() && key.len() <= 256 && !key.contains('\0'))
                    .ok_or_else(|| HostFailure::bad_params("conversation lock id is invalid"))?;
                format!("plugin:{key}")
            } else {
                request
                    .context
                    .as_ref()
                    .map(|context| context.session.clone())
                    .filter(|session| !session.is_empty())
                    .ok_or_else(|| HostFailure::bad_params("current request misses a session id"))?
            };
            format!("{provider}:{account}:conversation:{session}")
        } else if scope.is_empty() || scope == "account" {
            format!("{provider}:{account}")
        } else {
            return Err(HostFailure::bad_params("account lock scope is invalid"));
        };
        {
            let mut guards = self
                .state
                .guards
                .lock()
                .map_err(|_| HostFailure::failed("account lock state unavailable"))?;
            guards.retain(|_, entry| entry.acquired.elapsed() < Duration::from_secs(900));
            if guards.contains_key(&invocation) {
                return Err(HostFailure::failed(
                    "nested account lock acquire is not allowed in one call",
                ));
            }
            if guards.len() >= MAX_LOCK_GUARDS {
                return Err(HostFailure::new(
                    "plugin_busy",
                    "account lock waiters exceed the host limit",
                ));
            }
        }
        let mutex = {
            let mut locks = self
                .state
                .locks
                .lock()
                .map_err(|_| HostFailure::failed("account lock state unavailable"))?;
            locks.retain(|_, value| value.strong_count() > 0);
            match locks.get(&key).and_then(Weak::upgrade) {
                Some(existing) => existing,
                None => {
                    if locks.len() >= 1024 {
                        return Err(HostFailure::new(
                            "plugin_busy",
                            "account lock table is full",
                        ));
                    }
                    let created = Arc::new(tokio::sync::Mutex::new(()));
                    locks.insert(key.clone(), Arc::downgrade(&created));
                    created
                }
            }
        };
        let acquired = tokio::select! {
            _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
            result = tokio::time::timeout(Duration::from_secs(10), mutex.lock_owned()) => result,
        };
        let guard = acquired.map_err(|_| {
            HostFailure::new(
                "plugin_busy",
                "current account has other operations; account lock wait timed out",
            )
        })?;
        let mut guards = self
            .state
            .guards
            .lock()
            .map_err(|_| HostFailure::failed("account lock state unavailable"))?;
        guards.insert(
            invocation,
            LockGuardEntry {
                guard,
                acquired: Instant::now(),
            },
        );
        Ok(json!("account"))
    }

    fn lock_release(
        &self,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let id = params
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("account");
        if id == "account" || id.is_empty() {
            let invocation = HostState::invocation_id(request);
            if let Ok(mut guards) = self.state.guards.lock() {
                guards.remove(&invocation);
            }
        }
        Ok(Value::Null)
    }

    fn request_context(
        &self,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        if params.as_object().is_none_or(|fields| !fields.is_empty()) {
            return Err(HostFailure::bad_params(
                "request.context accepts no parameters",
            ));
        }
        let client_stream = request
            .context
            .as_ref()
            .and_then(|context| context.client_stream)
            .ok_or_else(|| {
                HostFailure::forbidden("current call has no original client stream context")
            })?;
        Ok(json!({ "client_stream": client_stream }))
    }

    fn settings_get(
        &self,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let provider = self.provider_id(request)?;
        let key = params
            .get("key")
            .and_then(Value::as_str)
            .filter(|key| !key.is_empty() && key.len() <= 128 && !key.contains('\0'))
            .ok_or_else(|| HostFailure::bad_params("plugin setting key is invalid"))?;
        let settings = self
            .state
            .settings
            .lock()
            .map_err(|_| HostFailure::failed("plugin settings unavailable"))?;
        Ok(settings
            .get(&format!("{provider}\0{key}"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    fn catalog_get(&self, request: &HostCallRequest) -> Result<Value, HostFailure> {
        let provider = self.provider_id(request)?;
        if self.policy.allows_capability("catalog.accounts.v1") {
            let account = self.account_id(request)?;
            return Ok(catalog_store::catalog_snapshot(&provider, &account).unwrap_or(Value::Null));
        }
        Ok(catalog_store::provider_catalog(&provider).unwrap_or(Value::Null))
    }

    fn native_call(&self, params: &Value, request: &HostCallRequest) -> Result<Value, HostFailure> {
        let provider = self.provider_id(request)?;
        if params.to_string().len() > 256 * 1024 {
            return Err(HostFailure::too_large("native.call params exceed 256 KiB"));
        }
        let helper = params.get("helper").and_then(Value::as_str).unwrap_or("");
        let operation = params
            .get("operation")
            .and_then(Value::as_str)
            .unwrap_or("");
        if helper.is_empty() || helper.len() > 128 || !self.policy.has_helper(helper) {
            return Err(HostFailure::forbidden(
                "native helper is not declared by this plugin",
            ));
        }
        if desktop_credentials::helper_id(&provider) == Some(helper) {
            let empty_payload = params
                .get("payload")
                .and_then(Value::as_object)
                .is_some_and(|fields| fields.is_empty());
            if operation != "read" || !empty_payload {
                return Err(HostFailure::forbidden(
                    "fixed desktop credential helper only supports read",
                ));
            }
            return desktop_credentials::read(&provider);
        }
        Err(HostFailure::forbidden(
            "native helper operation is not supported by this host",
        ))
    }

    fn desktop_credentials_read(
        &self,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let provider = self.provider_id(request)?;
        let expected = desktop_credentials::helper_id(&provider).ok_or_else(|| {
            HostFailure::forbidden("provider has no fixed desktop credential helper")
        })?;
        if !self.policy.has_helper(expected) {
            return Err(HostFailure::forbidden(
                "plugin did not declare its provider desktop credential helper",
            ));
        }
        if params.as_object().is_none_or(|fields| !fields.is_empty()) {
            return Err(HostFailure::bad_params(
                "desktop.credentials.read accepts no parameters",
            ));
        }
        desktop_credentials::read(&provider)
    }

    fn legacy_credentials_take(
        &self,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let provider = self.provider_id(request)?;
        if params.as_object().is_none_or(|fields| !fields.is_empty()) {
            return Err(HostFailure::new(
                "legacy_credentials_unavailable",
                "legacy credentials are unavailable",
            ));
        }
        let mut taken = self
            .state
            .legacy_taken
            .lock()
            .map_err(|_| HostFailure::failed("legacy credential state unavailable"))?;
        if *taken {
            return Err(HostFailure::new(
                "legacy_credentials_unavailable",
                "legacy credentials were already taken in this host",
            ));
        }
        let value = prepare_legacy_credentials(&provider)?;
        *taken = true;
        Ok(value)
    }

    async fn protocol_call(
        &self,
        method: &str,
        params: &Value,
        request: &HostCallRequest,
    ) -> Result<Value, HostFailure> {
        let invocation = HostState::invocation_id(request);
        let provider = self.provider_id(request).unwrap_or_default();
        let account = request
            .context
            .as_ref()
            .map(|context| context.account_id.clone())
            .unwrap_or_default();
        match method {
            "protocol.request" => host_protocol::convert_request(params),
            "protocol.open" => {
                self.prune_converter_groups(&invocation);
                let count = self
                    .state
                    .converters
                    .lock()
                    .map(|items| {
                        items
                            .values()
                            .filter(|entry| entry.invocation == invocation)
                            .count()
                    })
                    .unwrap_or(0);
                let converter =
                    host_protocol::open_converter(params, &provider, &account, &invocation, count)?;
                let id = converter.id.clone();
                let mut items = self
                    .state
                    .converters
                    .lock()
                    .map_err(|_| HostFailure::failed("protocol converter store unavailable"))?;
                items.insert(
                    Self::resource_key(&invocation, &id),
                    ConverterEntry {
                        invocation: invocation.clone(),
                        converter,
                        last_touch: Instant::now(),
                    },
                );
                Ok(json!({ "id": id }))
            }
            "protocol.push" | "protocol.close" => {
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty() && id.len() <= 80)
                    .ok_or_else(|| HostFailure::bad_params("protocol converter id is invalid"))?;
                let key = Self::resource_key(&invocation, id);
                let mut entry = {
                    let mut items =
                        self.state.converters.lock().map_err(|_| {
                            HostFailure::failed("protocol converter store unavailable")
                        })?;
                    items.remove(&key).ok_or_else(|| {
                        HostFailure::forbidden(
                            "protocol converter does not belong to this invocation or has ended",
                        )
                    })?
                };
                if method == "protocol.close" {
                    if params
                        .as_object()
                        .is_some_and(|fields| fields.len() != 1 || !fields.contains_key("id"))
                    {
                        return Err(HostFailure::bad_params("protocol.close accepts only id"));
                    }
                    return Ok(Value::Null);
                }
                if params.as_object().is_none_or(|fields| {
                    fields.len() != 3
                        || !fields.contains_key("id")
                        || !fields.contains_key("data")
                        || !fields.contains_key("finish")
                }) {
                    return Err(HostFailure::bad_params(
                        "protocol.push requires id, data and finish",
                    ));
                }
                let data = params.get("data").and_then(Value::as_str).ok_or_else(|| {
                    HostFailure::bad_params("protocol.push data must be base64 text")
                })?;
                let finish = params
                    .get("finish")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        HostFailure::bad_params("protocol.push finish must be boolean")
                    })?;
                let output = entry.converter.push(data, finish)?;
                if !finish {
                    entry.last_touch = Instant::now();
                    let mut items =
                        self.state.converters.lock().map_err(|_| {
                            HostFailure::failed("protocol converter store unavailable")
                        })?;
                    items.insert(key, entry);
                }
                Ok(json!({
                    "data": base64::engine::general_purpose::STANDARD.encode(output)
                }))
            }
            _ => Err(HostFailure::bad_params(
                "unknown protocol conversion operation",
            )),
        }
    }

    async fn forward_stream(
        &self,
        method: &str,
        params: &Value,
        events: Option<&EventSender>,
        cancel: Option<super::CancelHandle>,
        invocation: &str,
    ) -> Result<Value, HostFailure> {
        let sender =
            events.ok_or_else(|| HostFailure::forbidden("streaming sink is not attached"))?;
        match method {
            "stream.head" => {
                if let Some(status) = params.get("status") {
                    if status
                        .as_u64()
                        .is_none_or(|code| !(100..600).contains(&code))
                    {
                        return Err(HostFailure::bad_params("stream head status is invalid"));
                    }
                }
                if params
                    .get("headers")
                    .is_some_and(|headers| headers.as_array().is_none_or(|items| items.len() > 64))
                {
                    return Err(HostFailure::bad_params("stream head headers are invalid"));
                }
                {
                    let mut heads = self
                        .state
                        .stream_heads
                        .lock()
                        .map_err(|_| HostFailure::failed("stream state unavailable"))?;
                    if heads.contains(invocation) {
                        return Err(HostFailure::failed("duplicate stream response head"));
                    }
                    heads.insert(invocation.to_string());
                }
                let value = params
                    .get("value")
                    .cloned()
                    .unwrap_or_else(|| params.clone());
                tokio::select! {
                    _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                    result = sender.send(InvocationEvent::Head { value }) => result.map_err(|_| HostFailure::failed("stream event channel closed"))?,
                }
                Ok(Value::Null)
            }
            "stream.chunk" => {
                {
                    let heads = self
                        .state
                        .stream_heads
                        .lock()
                        .map_err(|_| HostFailure::failed("stream state unavailable"))?;
                    if !heads.contains(invocation) {
                        return Err(HostFailure::failed("stream head has not been sent"));
                    }
                }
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
                for chunk in bytes.chunks(64 * 1024) {
                    tokio::select! {
                        _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                        result = sender.send(InvocationEvent::Chunk { data: chunk.to_vec() }) => result.map_err(|_| HostFailure::failed("stream event channel closed"))?,
                    }
                }
                Ok(Value::Null)
            }
            "stream.close" => {
                if let Ok(mut heads) = self.state.stream_heads.lock() {
                    heads.remove(invocation);
                }
                Ok(Value::Null)
            }
            _ => Err(HostFailure::bad_params("unknown stream operation")),
        }
    }
}

#[async_trait]
impl HostBridge for ProviderHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        self.check_method_capability(&request.method)?;
        if super::has_untrusted_egress_override(&request.params)
            && (request.method == "http.open"
                || request.method == "resource.fetch_public"
                || request.method.starts_with("codearts."))
        {
            return Err(HostFailure::forbidden(
                "provider egress override is not supported",
            ));
        }
        let invocation = HostState::invocation_id(&request);
        match request.method.as_str() {
            "clock.now" => Ok(json!(crate::clock::now_ms())),
            "clock.sleep" => {
                let millis = request
                    .params
                    .get("milliseconds")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| HostFailure::bad_params("clock.sleep requires milliseconds"))?;
                if millis > 60_000 {
                    return Err(HostFailure::bad_params(
                        "clock.sleep milliseconds must be <= 60000",
                    ));
                }
                tokio::select! {
                    _ = wait_cancel(request.cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                    _ = tokio::time::sleep(Duration::from_millis(millis)) => {}
                }
                Ok(Value::Null)
            }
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
            "http.open" => {
                self.open_http(&request.params, request.cancel.clone(), &invocation)
                    .await
            }
            "http.read" => {
                self.read_http(&request.params, request.cancel.clone())
                    .await
            }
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
                self.forward_stream(
                    &request.method,
                    &request.params,
                    request.events.as_ref(),
                    request.cancel.clone(),
                    &invocation,
                )
                .await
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
            "state.get" | "state.compare_exchange" => {
                self.state_invoke(&request.method, &request.params, &request)
            }
            "session.put" | "session.get" | "session.remove" | "sessions.put" | "sessions.get"
            | "sessions.remove" => self.session_op(&request.method, &request.params),
            "request.context" => self.request_context(&request.params, &request),
            "ledger.get" | "ledger.put" => {
                self.ledger_op(&request.method, &request.params, &request)
            }
            "settings.get" => self.settings_get(&request.params, &request),
            "catalog.get" => self.catalog_get(&request),
            "lock.acquire" => {
                self.lock_acquire(&request.params, &request, request.cancel.clone())
                    .await
            }
            "lock.release" => self.lock_release(&request.params, &request),
            "resource.create" => self.resource_create(&request.params, &invocation),
            "resource.append" => self.resource_append(&request.params, &invocation),
            "resource.seal" => self.resource_seal(&request.params, &invocation),
            "resource.read" => self.resource_read(&request.params, &invocation),
            "resource.remove" => self.resource_remove(&request.params, &invocation),
            "resource.fetch_public" => {
                self.fetch_public_image(&request.params, &invocation, request.cancel.clone())
                    .await
            }
            "protocol.request" | "protocol.open" | "protocol.push" | "protocol.close" => {
                self.protocol_call(&request.method, &request.params, &request)
                    .await
            }
            "native.call" => self.native_call(&request.params, &request),
            "desktop.credentials.read" => self.desktop_credentials_read(&request.params, &request),
            "credentials.legacy.take" => self.legacy_credentials_take(&request.params, &request),
            "codearts.session.open" => {
                let provider = self.provider_id(&request)?;
                if provider != "codearts" {
                    return Err(HostFailure::forbidden(
                        "codearts.session.open is only allowed for provider codearts",
                    ));
                }
                if request
                    .params
                    .as_object()
                    .is_none_or(|fields| !fields.is_empty())
                {
                    return Err(HostFailure::bad_params(
                        "codearts.session.open accepts no parameters",
                    ));
                }
                let Some(account) = &self.account else {
                    return Err(codearts_host::session_unavailable());
                };
                self.sessions.open(account, &invocation).await
            }
            "codearts.session.close" => {
                let provider = self.provider_id(&request)?;
                if provider != "codearts" {
                    return Err(HostFailure::forbidden(
                        "codearts.session.close is only allowed for provider codearts",
                    ));
                }
                if request
                    .params
                    .as_object()
                    .is_none_or(|fields| !fields.is_empty())
                {
                    return Err(HostFailure::bad_params(
                        "codearts.session.close accepts no parameters",
                    ));
                }
                self.sessions.close(&invocation).await
            }
            "codearts.login.start"
            | "codearts.login.poll"
            | "codearts.login.callback"
            | "codearts.login.cancel" => {
                let provider = self.provider_id(&request)?;
                if provider != "codearts" {
                    return Err(HostFailure::forbidden(
                        "codearts.login is only allowed for provider codearts",
                    ));
                }
                codearts_host::login_call(&request.method, &request.params).await
            }
            "credential.codearts.refresh" => {
                let provider = self.provider_id(&request)?;
                if provider != "codearts" {
                    return Err(HostFailure::forbidden(
                        "credential.codearts.refresh is only allowed for provider codearts",
                    ));
                }
                let host_initiated = request
                    .context
                    .as_ref()
                    .is_some_and(|context| context.codearts_refresh);
                if !host_initiated {
                    return Err(HostFailure::forbidden(
                        "CodeArts refresh must come from the host-initiated token.refresh call",
                    ));
                }
                if request
                    .params
                    .as_object()
                    .is_none_or(|fields| !fields.is_empty())
                {
                    return Err(HostFailure::bad_params(
                        "credential.codearts.refresh accepts no parameters",
                    ));
                }
                {
                    let mut used =
                        self.state.refresh_used.lock().map_err(|_| {
                            HostFailure::failed("CodeArts refresh state unavailable")
                        })?;
                    if !used.insert(invocation) {
                        return Err(HostFailure::new(
                            "codearts_refresh_call_consumed",
                            "CodeArts refresh opportunity was already consumed in this call",
                        ));
                    }
                }
                Err(HostFailure::new(
                    "codearts_refresh_unavailable",
                    "CodeArts DPoP token refresh exchange is not enabled on this host; account credentials were not modified",
                ))
            }
            "crypto.pow.solve" => self.crypto_pow_solve(&request).await,
            "log.write" => log_call(&self.logs, &request.params),
            other => Err(HostFailure::forbidden(format!(
                "provider host does not implement method {other}"
            ))),
        }
    }
}

impl ProviderHost {
    /// 通用反机器人算力（`crypto.pow.v1` / `crypto.pow.solve`）。
    ///
    /// 对齐 A2A v3.7.6：求解在阻塞线程执行，受全局并发信号量、调用级截止时间
    /// 与取消令牌三重约束。取消/截止时间任一触发都会在预算点中止求解并返回
    /// 明确错误码，绝不冒充成功。
    async fn crypto_pow_solve(&self, request: &HostCallRequest) -> Result<Value, HostFailure> {
        use std::sync::OnceLock;
        use std::time::{Duration, Instant};
        use tokio::sync::Semaphore;

        const MAX_CONCURRENT_SOLVERS: usize = 4;
        const MAX_SECONDS: u64 = 60;
        const MAX_HASHES_PER_CALL: u64 = 8_000_000;

        let expires = request.params.get("expires").and_then(Value::as_i64);
        let mut deadline = Instant::now() + Duration::from_secs(MAX_SECONDS);
        if let Some(exp_ms) = expires {
            let now = crate::clock::now_ms();
            let lifetime = exp_ms
                .checked_sub(now)
                .filter(|ms| (1..=600_000).contains(ms))
                .ok_or_else(|| HostFailure::new("pow_expired", "算力挑战已过期或有效期无效"))?;
            deadline = deadline.min(Instant::now() + Duration::from_millis(lifetime as u64));
        }

        static SLOTS: OnceLock<Arc<Semaphore>> = OnceLock::new();
        let slots = SLOTS
            .get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_SOLVERS)))
            .clone();
        let permit = match slots.clone().try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => slots
                .acquire_owned()
                .await
                .map_err(|_| HostFailure::new("pow_unavailable", "算力计算队列已关闭"))?,
        };

        let params = request.params.clone();
        let cancel = request.cancel.clone();
        let cancel_for_solver = cancel.clone();
        let handle = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            super::host_pow::solve_with(&params, MAX_HASHES_PER_CALL, || {
                if cancel_for_solver
                    .as_ref()
                    .is_some_and(|cancel| cancel.is_cancelled())
                {
                    return Ok(true);
                }
                if Instant::now() >= deadline {
                    return Ok(true);
                }
                Ok(false)
            })
        });

        let abort = async {
            wait_cancel(cancel.as_ref()).await;
        };
        tokio::select! {
            biased;
            _ = abort => Err(HostFailure::new(failure_code::CANCELLED, "算力计算已取消")),
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                Err(HostFailure::new("pow_timeout", "算力计算超时"))
            }
            joined = handle => match joined {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(error)) => {
                    let (code, message) = super::host_pow::describe(&error);
                    Err(HostFailure::new(code, message))
                }
                Err(_) => Err(HostFailure::failed("算力计算任务已中断")),
            },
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
    notify_delivery: Option<TaskNotifyDelivery>,
    http_proxy: Option<String>,
}

/// Delivery hook for `ctx.notify` from task plugins. The application installs
/// it once at startup with its notification service; when absent, the task
/// host keeps reporting `notify_host_not_configured` instead of pretending.
pub type TaskNotifyDelivery = Arc<
    dyn Fn(String, String) -> Pin<Box<dyn Future<Output = Result<Value, HostFailure>> + Send>>
        + Send
        + Sync,
>;

static TASK_NOTIFY_DELIVERY: OnceLock<TaskNotifyDelivery> = OnceLock::new();

/// Install the process-wide task notification delivery. Returns false when a
/// delivery was already installed (the first installation wins).
pub fn install_task_notify_delivery(delivery: TaskNotifyDelivery) -> bool {
    TASK_NOTIFY_DELIVERY.set(delivery).is_ok()
}

/// Whether a task notification delivery channel has been installed.
pub fn task_notify_configured() -> bool {
    TASK_NOTIFY_DELIVERY.get().is_some()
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
            notify_delivery: None,
            http_proxy: None,
        }
    }

    /// Bind a notification delivery for this host only (tests and custom
    /// hosts). Production hosts use the process-wide delivery installed at
    /// startup by the application.
    pub fn with_notify_delivery(mut self, delivery: TaskNotifyDelivery) -> Self {
        self.notify_delivery = Some(delivery);
        self
    }

    /// Route this host's task HTTP calls through an administrator-selected
    /// proxy node from the proxy pool. The URL is resolved by the scheduler
    /// before invocation; plugin scripts can never supply or override it.
    pub fn with_http_proxy(mut self, proxy_url: impl Into<String>) -> Self {
        self.http_proxy = Some(proxy_url.into());
        self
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
        let mut url = self.policy.authorize_task_url(raw_url)?;
        let mut method_text = params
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
        let mut request_headers: Vec<(String, String)> = Vec::new();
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
                if let Some(text) = value.as_str() {
                    request_headers.push((name.clone(), text.to_string()));
                } else if !value.is_null() {
                    request_headers.push((name.clone(), value.to_string()));
                }
            }
        }
        let mut body_bytes: Option<Vec<u8>> = match params.get("body") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => {
                if text.len() > MAX_RESPONSE_BYTES {
                    return Err(HostFailure::too_large("task request body exceeds 2 MiB"));
                }
                Some(text.as_bytes().to_vec())
            }
            Some(other) => {
                let text = other.to_string();
                if text.len() > MAX_RESPONSE_BYTES {
                    return Err(HostFailure::too_large("task request body exceeds 2 MiB"));
                }
                Some(text.into_bytes())
            }
        };
        for hop in 0..=MAX_TASK_REDIRECTS {
            let (pinned_host, pinned_addrs) = check_public_dns(&url).await?;
            let mut client_builder = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(30));
            match self.http_proxy.as_deref() {
                Some(proxy) => {
                    let proxy = reqwest::Proxy::all(proxy)
                        .map_err(|_| HostFailure::failed("task HTTP proxy is invalid"))?;
                    client_builder = client_builder.proxy(proxy);
                }
                None => {
                    client_builder = client_builder.no_proxy();
                }
            }
            if !pinned_addrs.is_empty() {
                client_builder = client_builder.resolve_to_addrs(&pinned_host, &pinned_addrs);
            }
            let client = client_builder
                .build()
                .map_err(|_| HostFailure::failed("failed to build task HTTP client"))?;
            let method = reqwest::Method::from_bytes(method_text.as_bytes())
                .map_err(|_| HostFailure::bad_params("HTTP method is invalid"))?;
            let mut request = client.request(method, url.clone());
            for (name, text) in &request_headers {
                request = request.header(name.as_str(), text.as_str());
            }
            if !matches!(method_text.as_str(), "GET" | "HEAD") {
                if let Some(body) = &body_bytes {
                    request = request.body(body.clone());
                }
            }
            let send = tokio::select! {
                _ = wait_cancel(cancel.as_ref()) => return Err(HostFailure::new("cancelled", "host call cancelled")),
                result = request.send() => result,
            };
            let mut response =
                send.map_err(|error| HostFailure::failed(http_error_message(&error)))?;
            let status = response.status();
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            if let Some((next, switch_to_get)) = task_redirect_target(
                &self.policy,
                &url,
                status.as_u16(),
                location.as_deref(),
                hop,
            )? {
                // Cross-origin redirects never forward credentials (matches
                // fetch/reqwest: Authorization and Cookie are dropped when the
                // scheme/host/port changes).
                if !task_redirect_same_origin(&url, &next) {
                    request_headers.retain(|(name, _)| {
                        !matches!(
                            name.to_ascii_lowercase().as_str(),
                            "authorization" | "cookie"
                        )
                    });
                }
                url = next;
                if switch_to_get {
                    method_text = "GET".to_string();
                    body_bytes = None;
                }
                continue;
            }
            let status_text = status.canonical_reason().unwrap_or("").to_string();
            let final_url = response.url().as_str().to_string();
            let mut headers_map = serde_json::Map::new();
            let mut set_cookies = Vec::new();
            for (name, value) in response.headers().iter() {
                let Ok(text) = value.to_str() else { continue };
                let key = name.as_str().to_ascii_lowercase();
                if key == "set-cookie" {
                    set_cookies.push(text.to_string());
                }
                if let Some(existing) = headers_map.get(&key).and_then(Value::as_str) {
                    let combined = format!("{existing}, {text}");
                    headers_map.insert(key, Value::String(combined));
                } else {
                    headers_map.insert(key, Value::String(text.to_string()));
                }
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
            return Ok(json!({
                "ok": status.is_success(),
                "status": status.as_u16(),
                "statusText": status_text,
                "url": final_url,
                "headers": headers_map,
                "setCookies": set_cookies,
                "body": body_text,
            }));
        }
        Err(HostFailure::failed("task HTTP redirect limit exceeded"))
    }
}

/// Maximum number of redirect hops followed by task HTTP requests (upstream
/// `MAX_REDIRECTS`). Every hop is re-authorized against `domains`.
const MAX_TASK_REDIRECTS: usize = 5;

/// Whether two URLs share scheme, host and effective port (used to decide if
/// redirect hops may keep credential headers).
fn task_redirect_same_origin(current: &url::Url, next: &url::Url) -> bool {
    current.scheme() == next.scheme()
        && current.host_str() == next.host_str()
        && current.port_or_known_default() == next.port_or_known_default()
}

/// Resolve one redirect hop. Returns `Ok(None)` when the response is not a
/// redirect (or has no usable `Location`), and an error when the hop limit is
/// exceeded or the target leaves the declared domain whitelist.
fn task_redirect_target(
    policy: &PermissionPolicy,
    current: &url::Url,
    status: u16,
    location: Option<&str>,
    hop: usize,
) -> Result<Option<(url::Url, bool)>, HostFailure> {
    if !matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Ok(None);
    }
    let Some(location) = location else {
        return Ok(None);
    };
    if hop >= MAX_TASK_REDIRECTS {
        return Err(HostFailure::failed("task HTTP redirect limit exceeded"));
    }
    let next = current
        .join(location)
        .map_err(|_| HostFailure::failed("task HTTP redirect location is invalid"))?;
    let next = policy.authorize_task_url(next.as_str())?;
    Ok(Some((next, status == 303)))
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
                let delivery = self
                    .notify_delivery
                    .as_ref()
                    .or_else(|| TASK_NOTIFY_DELIVERY.get());
                let Some(delivery) = delivery else {
                    // No notification channel is bound in this runtime; never
                    // claim a notification was sent.
                    return Ok(json!({ "sent": false, "reason": "notify_host_not_configured" }));
                };
                let title = request
                    .params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let body = request
                    .params
                    .get("body")
                    .or_else(|| request.params.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if title.is_empty() && body.is_empty() {
                    return Err(HostFailure::new(
                        "invalid_request",
                        "task.notify requires a non-empty title or body",
                    ));
                }
                if title.chars().count() > 200 || body.chars().count() > 4000 {
                    return Err(HostFailure::new(
                        "invalid_request",
                        "task.notify title or body exceeds the size limit",
                    ));
                }
                delivery(title, body).await
            }
            "task.captcha" => {
                if !self.policy.captcha {
                    return Err(HostFailure::forbidden(
                        "plugin did not declare permissions.captcha",
                    ));
                }
                let options = request.params.clone();
                if serde_json::to_vec(&options)
                    .map(|bytes| bytes.len())
                    .unwrap_or(usize::MAX)
                    > MAX_TASK_CAPTCHA_OPTIONS_BYTES
                {
                    return Err(HostFailure::too_large("task.captcha options exceed 64 KiB"));
                }
                let broker = task_captcha_broker();
                let (id, receiver) = broker.register(options).await?;
                let answered = tokio::select! {
                    _ = wait_cancel(request.cancel.as_ref()) => {
                        broker.cancel(&id).await;
                        return Err(HostFailure::new("cancelled", "host call cancelled"));
                    }
                    answer = receiver => answer,
                };
                match answered {
                    Ok(solution) => Ok(solution),
                    Err(_) => Err(HostFailure::new(
                        "host_missing",
                        "captcha request was dropped before an administrator answered",
                    )),
                }
            }
            other => Err(HostFailure::forbidden(format!(
                "task host does not implement method {other}"
            ))),
        }
    }
}

/// One pending interactive captcha request raised by a task plugin.
#[derive(Clone, Debug)]
pub struct PendingTaskCaptcha {
    pub id: String,
    pub options: Value,
    pub created_at_ms: i64,
}

struct TaskCaptchaEntry {
    options: Value,
    created_at_ms: i64,
    responder: Option<tokio::sync::oneshot::Sender<Value>>,
}

const MAX_PENDING_TASK_CAPTCHA: usize = 32;
const MAX_TASK_CAPTCHA_OPTIONS_BYTES: usize = 64 * 1024;

/// Process-wide broker for `ctx.captcha.solve(options)`: the task waits while an
/// administrator answers in the admin console. Requests are bounded and are
/// removed on completion or when the waiting task is cancelled.
pub struct TaskCaptchaBroker {
    entries: tokio::sync::Mutex<HashMap<String, TaskCaptchaEntry>>,
    next: AtomicU64,
}

static TASK_CAPTCHA_BROKER: OnceLock<TaskCaptchaBroker> = OnceLock::new();

fn task_captcha_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// The process-wide interactive captcha broker for task plugins.
pub fn task_captcha_broker() -> &'static TaskCaptchaBroker {
    TASK_CAPTCHA_BROKER.get_or_init(|| TaskCaptchaBroker {
        entries: tokio::sync::Mutex::new(HashMap::new()),
        next: AtomicU64::new(1),
    })
}

impl TaskCaptchaBroker {
    /// Pending requests visible to administrators (oldest first).
    pub async fn pending(&self) -> Vec<PendingTaskCaptcha> {
        let entries = self.entries.lock().await;
        let mut rows: Vec<PendingTaskCaptcha> = entries
            .iter()
            .map(|(id, entry)| PendingTaskCaptcha {
                id: id.clone(),
                options: entry.options.clone(),
                created_at_ms: entry.created_at_ms,
            })
            .collect();
        rows.sort_by_key(|row| (row.created_at_ms, row.id.clone()));
        rows
    }

    /// Deliver the administrator's answer to the waiting task.
    pub async fn complete(&self, id: &str, solution: Value) -> bool {
        let mut entries = self.entries.lock().await;
        match entries.remove(id) {
            Some(mut entry) => entry
                .responder
                .take()
                .is_some_and(|responder| responder.send(solution).is_ok()),
            None => false,
        }
    }

    async fn register(
        &self,
        options: Value,
    ) -> Result<(String, tokio::sync::oneshot::Receiver<Value>), HostFailure> {
        let mut entries = self.entries.lock().await;
        if entries.len() >= MAX_PENDING_TASK_CAPTCHA {
            return Err(HostFailure::too_large(
                "too many pending task captcha requests",
            ));
        }
        let created_at_ms = task_captcha_now_ms();
        let id = format!(
            "cap-{}-{}",
            created_at_ms,
            self.next.fetch_add(1, Ordering::SeqCst)
        );
        let (sender, receiver) = tokio::sync::oneshot::channel();
        entries.insert(
            id.clone(),
            TaskCaptchaEntry {
                options,
                created_at_ms,
                responder: Some(sender),
            },
        );
        Ok((id, receiver))
    }

    async fn cancel(&self, id: &str) {
        self.entries.lock().await.remove(id);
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

fn validate_public_image_url(url: &url::Url) -> Result<(), HostFailure> {
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HostFailure::bad_params(
            "public image only supports HTTPS URLs without credentials or fragments",
        ));
    }
    if url.port_or_known_default() != Some(443) {
        return Err(HostFailure::forbidden(
            "public image URL port is not allowed",
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| HostFailure::bad_params("public image url misses host"))?
        .trim_matches(['[', ']'])
        .trim_end_matches('.');
    if host.is_empty()
        || host.eq_ignore_ascii_case("localhost")
        || [".localhost", ".local", ".internal", ".home.arpa"]
            .iter()
            .any(|suffix| host.ends_with(*suffix))
        || (host.parse::<std::net::IpAddr>().is_err() && !host.contains('.'))
    {
        return Err(HostFailure::forbidden(
            "public image URL targets a local or private host",
        ));
    }
    Ok(())
}

fn public_image_ip(address: std::net::IpAddr) -> bool {
    match address {
        std::net::IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_multicast()
                && !ip.is_broadcast()
                && !ip.is_documentation()
                && a > 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 198 && matches!(b, 18 | 19))
                && !(a == 192 && b == 0 && c == 0)
                && !(a == 192 && b == 88 && c == 99)
                && !crate::net_guard::is_forbidden_ip(address)
        }
        std::net::IpAddr::V6(ip) => {
            if let Some(ip) = ip.to_ipv4_mapped() {
                return public_image_ip(std::net::IpAddr::V4(ip));
            }
            let parts = ip.segments();
            parts[0] & 0xe000 == 0x2000
                && parts[0] != 0x2002
                && !(parts[0] == 0x2001 && (parts[1] < 0x0200 || parts[1] == 0x0db8))
                && parts[0] != 0x3ffe
                && !(parts[0] == 0x3fff && parts[1] & 0xf000 == 0)
                && !crate::net_guard::is_forbidden_ip(address)
        }
    }
}

fn public_image_mime(headers: &reqwest::header::HeaderMap) -> Result<&'static str, HostFailure> {
    let mut values = headers.get_all(reqwest::header::CONTENT_TYPE).iter();
    let value = values
        .next()
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .unwrap_or("");
    if values.next().is_some() {
        return Err(HostFailure::failed(
            "public image response has conflicting content types",
        ));
    }
    if value.eq_ignore_ascii_case("image/png") {
        Ok("image/png")
    } else if value.eq_ignore_ascii_case("image/jpeg") {
        Ok("image/jpeg")
    } else if value.eq_ignore_ascii_case("image/webp") {
        Ok("image/webp")
    } else {
        Err(HostFailure::failed(
            "public image download only supports PNG, JPEG or WebP",
        ))
    }
}

fn check_public_image_magic(bytes: &[u8], mime: &str) -> Result<(), HostFailure> {
    let actual = if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        return Err(HostFailure::failed(
            "public image content is not a supported image encoding",
        ));
    };
    if actual != mime {
        return Err(HostFailure::failed(
            "public image encoding does not match its content type",
        ));
    }
    Ok(())
}

fn legacy_unavailable() -> HostFailure {
    HostFailure::new(
        "legacy_credentials_unavailable",
        "legacy environment credentials are unavailable, incomplete or unsupported",
    )
}

fn legacy_text(lookup: &dyn Fn(&str) -> String, name: &str) -> Result<String, HostFailure> {
    let raw = lookup(name);
    let value = raw.trim();
    if value.len() > 64 * 1024 || value.chars().any(char::is_control) {
        return Err(legacy_unavailable());
    }
    Ok(value.to_string())
}

fn legacy_credentials_from(
    provider: &str,
    lookup: &dyn Fn(&str) -> String,
) -> Result<Value, HostFailure> {
    let result = match provider {
        "raccoon" => json!({ "accessToken": legacy_text(lookup, "RACCOON_TOKEN")? }),
        "autoclaw" => json!({
            "token": legacy_text(lookup, "AUTOCLAW_TOKEN")?,
            "refreshToken": legacy_text(lookup, "AUTOCLAW_REFRESH_TOKEN")?,
            "deviceId": legacy_text(lookup, "AUTOCLAW_DEVICE_ID")?,
        }),
        "autoclaw-intl" => json!({
            "token": legacy_text(lookup, "AUTOCLAW_INTL_TOKEN")?,
            "refreshToken": legacy_text(lookup, "AUTOCLAW_INTL_REFRESH_TOKEN")?,
            "deviceId": legacy_text(lookup, "AUTOCLAW_INTL_DEVICE_ID")?,
            "provider": provider,
        }),
        "catpaw" => {
            let raw = legacy_text(lookup, "CATPAW_COOKIE")?;
            let mut token = raw.as_str();
            for part in raw.split(';') {
                if let Some((name, value)) = part.trim().split_once('=') {
                    if name.eq_ignore_ascii_case("X-Passport-Token") {
                        token = value.trim();
                        break;
                    }
                }
            }
            json!({ "token": token, "uid": legacy_text(lookup, "CATPAW_USER_UID")? })
        }
        "workbuddy" | "workbuddy-intl" => {
            let intl = provider == "workbuddy-intl";
            let edition = legacy_text(lookup, "WORKBUDDY_EDITION")?;
            let mut token = legacy_text(
                lookup,
                if intl {
                    "WORKBUDDY_INTL_TOKEN"
                } else {
                    "WORKBUDDY_TOKEN"
                },
            )?;
            if token.is_empty() && intl && edition.eq_ignore_ascii_case("intl") {
                token = legacy_text(lookup, "WORKBUDDY_TOKEN")?;
            }
            if !intl && edition.eq_ignore_ascii_case("intl") {
                return Err(legacy_unavailable());
            }
            json!({ "accessToken": token, "edition": if intl { "intl" } else { "cn" } })
        }
        _ => return Err(legacy_unavailable()),
    };
    if ["accessToken", "token"]
        .iter()
        .all(|key| result[*key].as_str().is_none_or(str::is_empty))
    {
        return Err(legacy_unavailable());
    }
    Ok(result)
}

fn prepare_legacy_credentials(provider: &str) -> Result<Value, HostFailure> {
    let lookup = |name: &str| std::env::var(name).unwrap_or_default();
    legacy_credentials_from(provider, &lookup)
}

async fn wait_cancel(cancel: Option<&super::CancelHandle>) {
    match cancel {
        Some(cancel) => cancel.cancelled().await,
        None => std::future::pending::<()>().await,
    }
}

async fn check_public_dns(
    url: &url::Url,
) -> Result<(String, Vec<std::net::SocketAddr>), HostFailure> {
    let host = url
        .host_str()
        .ok_or_else(|| HostFailure::bad_params("request URL misses host"))?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if crate::net_guard::is_forbidden_ip(ip) {
            return Err(HostFailure::forbidden("request targets a private IP"));
        }
        return Ok((host.to_string(), Vec::new()));
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| HostFailure::failed("request host DNS lookup failed"))?;
    let mut resolved = Vec::new();
    for addr in addrs {
        if crate::net_guard::is_forbidden_ip(addr.ip()) {
            return Err(HostFailure::forbidden(
                "request host resolves to a private IP",
            ));
        }
        resolved.push(addr);
    }
    if resolved.is_empty() {
        return Err(HostFailure::failed("request host has no addresses"));
    }
    Ok((host.to_string(), resolved))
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
        let mut head = HostCallRequest::new("stream.head", json!({"status": 200, "headers": []}));
        head.events = Some(tx.clone());
        host.call(head).await.unwrap();
        assert!(matches!(
            rx.recv().await.unwrap(),
            InvocationEvent::Head { .. }
        ));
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
    async fn task_host_delivers_notify_through_its_bound_channel() {
        use std::sync::Mutex as StdMutex;
        let seen: Arc<StdMutex<Vec<(String, String)>>> = Arc::new(StdMutex::new(Vec::new()));
        let captured = seen.clone();
        let delivery: TaskNotifyDelivery = Arc::new(move |title, body| {
            captured
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((title, body));
            Box::pin(async { Ok(json!({ "sent": true, "channels": ["test"] })) })
        });
        let host = TaskHost::new(task_policy(json!({"notify": true})), BTreeMap::new())
            .with_notify_delivery(delivery);
        assert_eq!(
            host.call(HostCallRequest::new(
                "task.notify",
                json!({"title": "任务完成", "body": "已签到", "data": null})
            ))
            .await
            .unwrap(),
            json!({"sent": true, "channels": ["test"]})
        );
        assert_eq!(
            seen.lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_slice(),
            [("任务完成".to_string(), "已签到".to_string())]
        );
        // Empty and oversized payloads are refused before any delivery.
        assert_eq!(
            host.call(HostCallRequest::new(
                "task.notify",
                json!({"title": "  ", "body": ""})
            ))
            .await
            .unwrap_err()
            .code,
            "invalid_request"
        );
        assert_eq!(
            host.call(HostCallRequest::new(
                "task.notify",
                json!({"title": "t", "body": "x".repeat(4001)})
            ))
            .await
            .unwrap_err()
            .code,
            "invalid_request"
        );
        // A script that did not declare permissions.notify is still refused.
        let undeclared = TaskHost::new(task_policy(json!({})), BTreeMap::new())
            .with_notify_delivery(Arc::new(|_, _| {
                Box::pin(async { Ok(json!({"sent": true})) })
            }));
        assert_eq!(
            undeclared
                .call(HostCallRequest::new(
                    "task.notify",
                    json!({"title": "t", "body": "b"})
                ))
                .await
                .unwrap_err()
                .code,
            "forbidden"
        );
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

    fn host_policy(provider: &str, requires: &[&str], helpers: &[&str]) -> Arc<PermissionPolicy> {
        Arc::new(
            PermissionPolicy::provider_from_manifests(
                &json!({
                    "protocol": 1,
                    "provider_category": "agent",
                    "providers": [{"id": provider}]
                }),
                &json!({
                    "abi": 1,
                    "requires": requires,
                    "origins": ["https://api.example.com"],
                    "memory_mib": 64,
                    "concurrency": 8,
                    "helpers": helpers
                }),
            )
            .unwrap(),
        )
    }

    fn host_context(invocation: &str) -> InvocationContext {
        InvocationContext {
            tenant_id: "tenant-1".into(),
            account_id: "acc-1".into(),
            account_generation: 1,
            flow: "flow-1".into(),
            session: "session-1".into(),
            client_stream: Some(true),
            invocation_id: invocation.into(),
            ..InvocationContext::default()
        }
    }

    fn full_workbuddy_policy() -> Arc<PermissionPolicy> {
        host_policy(
            "workbuddy",
            &[
                "clock.v1",
                "state.v1",
                "accounts.cas.v1",
                "locks.v1",
                "sessions.v1",
                "request.context.v1",
                "settings.v1",
                "catalog.v1",
                "catalog.accounts.v1",
                "chat.stream.v1",
                "resources.v1",
                "resources.fetch-public.v1",
                "protocol.convert.v1",
                "native.helpers.v1",
                "desktop.credentials.v1",
                "credentials.legacy-import.v1",
                "login.forms.v1",
                "http.v1",
                "http.timeout.v1",
            ],
            &["desktop.credentials.workbuddy.v1"],
        )
    }

    #[tokio::test]
    async fn provider_host_state_sessions_ledger_locks_and_context() {
        let host = ProviderHost::new(full_workbuddy_policy());
        let context = host_context("inv-state-1");

        // Account-scope state persists across calls and enforces CAS.
        let initial = host
            .call(
                HostCallRequest::new(
                    "state.get",
                    json!({"scope": "account", "key": "model-catalog", "schema": 1}),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(
            initial,
            json!({"revision": 0, "schema": 1, "value": null, "compatible": true})
        );
        let updated = host
            .call(
                HostCallRequest::new(
                    "state.compare_exchange",
                    json!({
                        "scope": "account",
                        "key": "model-catalog",
                        "schema": 1,
                        "revision": 0,
                        "value": {"models": ["m1"]}
                    }),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(updated["updated"], json!(true));
        let revision = updated["revision"].as_u64().unwrap();
        assert!(revision > 0);
        let stale = host
            .call(
                HostCallRequest::new(
                    "state.compare_exchange",
                    json!({
                        "scope": "account",
                        "key": "model-catalog",
                        "schema": 1,
                        "revision": 0,
                        "value": {"models": []}
                    }),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(stale, json!({"updated": false, "revision": revision}));
        let read = host
            .call(
                HostCallRequest::new(
                    "state.get",
                    json!({"scope": "account", "key": "model-catalog", "schema": 2}),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(read["value"], json!({"models": ["m1"]}));
        assert_eq!(read["compatible"], json!(false));

        // Login scope requires a bound flow; conversation scope requires a session.
        let login = host
            .call(
                HostCallRequest::new(
                    "state.compare_exchange",
                    json!({
                        "scope": "login",
                        "key": "login-step",
                        "schema": 1,
                        "revision": 0,
                        "value": {"step": 1}
                    }),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(login["updated"], json!(true));
        let no_flow = host
            .call(
                HostCallRequest::new(
                    "state.get",
                    json!({"scope": "login", "key": "login-step", "schema": 1}),
                )
                .with_context(InvocationContext {
                    flow: String::new(),
                    ..context.clone()
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(no_flow.code, "forbidden");
        let conversation = host
            .call(
                HostCallRequest::new(
                    "state.get",
                    json!({"scope": "conversation", "key": "turn", "schema": 1}),
                )
                .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(conversation["revision"], json!(0));

        // Ledger is account-scoped.
        host.call(
            HostCallRequest::new("ledger.put", json!({"kind": "daily", "value": {"day": 1}}))
                .with_context(context.clone()),
        )
        .await
        .unwrap();
        let ledger = host
            .call(
                HostCallRequest::new("ledger.get", json!({"kind": "daily"}))
                    .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(ledger, json!({"day": 1}));
        let other_account = host
            .call(
                HostCallRequest::new("ledger.get", json!({"kind": "daily"})).with_context(
                    InvocationContext {
                        account_id: "acc-2".into(),
                        ..context.clone()
                    },
                ),
            )
            .await
            .unwrap();
        assert_eq!(other_account, Value::Null);

        // Sessions put/get/remove.
        host.call(
            HostCallRequest::new(
                "session.put",
                json!({"id": "s1", "value": {"v": 1}, "ttl_ms": 1000}),
            )
            .with_context(context.clone()),
        )
        .await
        .unwrap();
        assert_eq!(
            host.call(
                HostCallRequest::new("session.get", json!({"id": "s1"}))
                    .with_context(context.clone())
            )
            .await
            .unwrap(),
            json!({"v": 1})
        );
        host.call(
            HostCallRequest::new("session.remove", json!({"id": "s1"}))
                .with_context(context.clone()),
        )
        .await
        .unwrap();
        assert_eq!(
            host.call(
                HostCallRequest::new("session.get", json!({"id": "s1"}))
                    .with_context(context.clone())
            )
            .await
            .unwrap(),
            Value::Null
        );

        // request.context exposes the bound client_stream flag only.
        assert_eq!(
            host.call(
                HostCallRequest::new("request.context", json!({})).with_context(context.clone())
            )
            .await
            .unwrap(),
            json!({"client_stream": true})
        );
        assert!(host
            .call(
                HostCallRequest::new("request.context", json!({"x": 1}))
                    .with_context(context.clone())
            )
            .await
            .is_err());
        assert!(host
            .call(
                HostCallRequest::new("request.context", json!({})).with_context(
                    InvocationContext {
                        client_stream: None,
                        ..context.clone()
                    }
                )
            )
            .await
            .is_err());

        // Account lock acquire/release and nested acquire rejection.
        let acquired = host
            .call(HostCallRequest::new("lock.acquire", json!({})).with_context(context.clone()))
            .await
            .unwrap();
        assert_eq!(acquired, json!("account"));
        assert!(host
            .call(HostCallRequest::new("lock.acquire", json!({})).with_context(context.clone()))
            .await
            .is_err());
        host.call(
            HostCallRequest::new("lock.release", json!({"id": "account"}))
                .with_context(context.clone()),
        )
        .await
        .unwrap();
        assert_eq!(
            host.call(
                HostCallRequest::new("lock.acquire", json!({})).with_context(context.clone())
            )
            .await
            .unwrap(),
            json!("account")
        );
        host.call(
            HostCallRequest::new("lock.release", json!({"id": "account"}))
                .with_context(context.clone()),
        )
        .await
        .unwrap();

        // clock.sleep validates the bound and is cancellable.
        assert_eq!(
            host.call(HostCallRequest::new(
                "clock.sleep",
                json!({"milliseconds": 1})
            ))
            .await
            .unwrap(),
            Value::Null
        );
        assert_eq!(
            host.call(HostCallRequest::new(
                "clock.sleep",
                json!({"milliseconds": 60001})
            ))
            .await
            .unwrap_err()
            .code,
            "bad_params"
        );
    }

    #[tokio::test]
    async fn provider_host_resources_protocol_and_helper_boundaries() {
        crate::install_rustls_provider_for_tests();
        let host = ProviderHost::new(full_workbuddy_policy());
        let context = host_context("inv-res-1");

        let created = host
            .call(
                HostCallRequest::new("resource.create", json!({"mime": "image/png"}))
                    .with_context(context.clone()),
            )
            .await
            .unwrap();
        let id = created["id"].as_str().unwrap().to_string();
        host.call(
            HostCallRequest::new(
                "resource.append",
                json!({"id": id, "data": base64::engine::general_purpose::STANDARD.encode(b"abc")}),
            )
            .with_context(context.clone()),
        )
        .await
        .unwrap();
        let sealed = host
            .call(
                HostCallRequest::new("resource.seal", json!({"id": id}))
                    .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(sealed["size"], json!(3));
        let read = host
            .call(
                HostCallRequest::new("resource.read", json!({"id": id, "offset": 0, "length": 2}))
                    .with_context(context.clone()),
            )
            .await
            .unwrap();
        assert_eq!(
            read["data"],
            json!(base64::engine::general_purpose::STANDARD.encode(b"ab"))
        );
        assert_eq!(read["done"], json!(false));
        host.call(
            HostCallRequest::new("resource.remove", json!({"id": id}))
                .with_context(context.clone()),
        )
        .await
        .unwrap();
        assert_eq!(
            host.call(
                HostCallRequest::new("resource.append", json!({"id": id, "data": "YQ=="}))
                    .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "not_found"
        );
        // Public fetch rejects non-public/plain URLs before any I/O.
        assert_eq!(
            host.call(
                HostCallRequest::new(
                    "resource.fetch_public",
                    json!({"url": "http://127.0.0.1/x.png"})
                )
                .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "bad_params"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new(
                    "resource.fetch_public",
                    json!({"url": "https://127.0.0.1/x.png"})
                )
                .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "forbidden"
        );

        // protocol.request returns the converted request object directly.
        let converted = host
            .call(HostCallRequest::new(
                "protocol.request",
                json!({
                    "protocol": "chat",
                    "model": "m-1",
                    "body": {"messages": [{"role": "user", "content": "hi"}]}
                }),
            ))
            .await
            .unwrap();
        assert_eq!(converted["model"], json!("m-1"));
        // protocol.open/push/close round trip and terminal requirement.
        let opened = host
            .call(HostCallRequest::new(
                "protocol.open",
                json!({"protocol": "anthropic", "model": "m-1"}),
            ))
            .await
            .unwrap();
        let converter = opened["id"].as_str().unwrap().to_string();
        let event = b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
        let pushed = host
            .call(HostCallRequest::new(
                "protocol.push",
                json!({
                    "id": converter,
                    "data": base64::engine::general_purpose::STANDARD.encode(event),
                    "finish": false
                }),
            ))
            .await
            .unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(pushed["data"].as_str().unwrap())
            .unwrap();
        assert!(String::from_utf8_lossy(&decoded).contains("\"content\":\"hi\""));
        let tail = host
            .call(HostCallRequest::new(
                "protocol.push",
                json!({"id": converter, "data": "", "finish": true}),
            ))
            .await
            .unwrap();
        let tail_decoded = base64::engine::general_purpose::STANDARD
            .decode(tail["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&tail_decoded), "data: [DONE]\n\n");
        // A truncated stream must fail closed.
        let opened = host
            .call(HostCallRequest::new(
                "protocol.open",
                json!({"protocol": "chat", "model": "m-1"}),
            ))
            .await
            .unwrap();
        let truncated = opened["id"].as_str().unwrap().to_string();
        host.call(HostCallRequest::new(
            "protocol.push",
            json!({
                "id": truncated,
                "data": base64::engine::general_purpose::STANDARD.encode(
                    b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":null}]}\n\n"
                ),
                "finish": false
            }),
        ))
        .await
        .unwrap();
        assert_eq!(
            host.call(HostCallRequest::new(
                "protocol.push",
                json!({"id": truncated, "data": "", "finish": true})
            ))
            .await
            .unwrap_err()
            .code,
            "protocol"
        );

        // Helper boundaries: undeclared helper and unsupported operations deny.
        assert_eq!(
            host.call(
                HostCallRequest::new(
                    "native.call",
                    json!({"helper": "desktop.credentials.other.v1", "operation": "read", "payload": {}})
                )
                .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "forbidden"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new(
                    "native.call",
                    json!({"helper": "desktop.credentials.workbuddy.v1", "operation": "write", "payload": {}})
                )
                .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "forbidden"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new("desktop.credentials.read", json!({"path": "/etc/passwd"}))
                    .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "bad_params"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new("credentials.legacy.take", json!({"x": 1}))
                    .with_context(context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "legacy_credentials_unavailable"
        );
    }

    #[test]
    fn legacy_credentials_prepare_uses_fixed_provider_env_names() {
        let env = |name: &str| -> String {
            match name {
                "RACCOON_TOKEN" => "raccoon-token".into(),
                "WORKBUDDY_TOKEN" => "wb-token".into(),
                "WORKBUDDY_EDITION" => "intl".into(),
                "WORKBUDDY_INTL_TOKEN" => "wb-intl-token".into(),
                _ => String::new(),
            }
        };
        assert_eq!(
            legacy_credentials_from("raccoon", &env).unwrap(),
            json!({"accessToken": "raccoon-token"})
        );
        // workbuddy CN rejects an intl edition marker.
        assert!(legacy_credentials_from("workbuddy", &env).is_err());
        assert_eq!(
            legacy_credentials_from("workbuddy-intl", &env).unwrap(),
            json!({"accessToken": "wb-intl-token", "edition": "intl"})
        );
        let empty = |_name: &str| String::new();
        assert!(legacy_credentials_from("raccoon", &empty).is_err());
        assert!(legacy_credentials_from("loomy", &env).is_err());
    }

    #[tokio::test]
    async fn explicit_egress_override_fails_before_url_or_network() {
        let host = ProviderHost::new(host_policy("workbuddy", &["http.v1"], &[]));
        // No URL: an accepted request would fail URL validation, never touch a network.
        for (params, expected) in [
            (json!({"proxy": "private-fixture"}), "forbidden"),
            (json!({"egressProfile": {"id": "fixture"}}), "forbidden"),
            (json!({"proxy": null}), "bad_params"),
            (json!({}), "bad_params"),
        ] {
            let error = host
                .call(HostCallRequest::new("http.open", params))
                .await
                .unwrap_err();
            assert_eq!(error.code, expected);
            assert!(!error.message.contains("fixture"));
        }
    }

    #[tokio::test]
    async fn provider_host_http_timeout_requires_capability_and_valid_number() {
        let without = ProviderHost::new(host_policy("workbuddy", &["http.v1"], &[]));
        assert_eq!(
            without
                .call(HostCallRequest::new(
                    "http.open",
                    json!({"url": "https://api.example.com/x", "timeout_ms": 1000})
                ))
                .await
                .unwrap_err()
                .code,
            "forbidden"
        );
        let with = ProviderHost::new(host_policy(
            "workbuddy",
            &["http.v1", "http.timeout.v1"],
            &[],
        ));
        assert_eq!(
            with.call(HostCallRequest::new(
                "http.open",
                json!({"url": "https://api.example.com/x", "timeout_ms": "1000"})
            ))
            .await
            .unwrap_err()
            .code,
            "bad_params"
        );
    }

    #[tokio::test]
    async fn provider_host_stream_head_is_required_and_unique() {
        let host = ProviderHost::new(host_policy("workbuddy", &["chat.stream.v1"], &[]));
        let context = host_context("inv-stream-1");
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        let mut chunk = HostCallRequest::new(
            "stream.chunk",
            json!({"data": base64::engine::general_purpose::STANDARD.encode(b"x")}),
        );
        chunk.events = Some(tx.clone());
        chunk.context = Some(context.clone());
        assert!(host.call(chunk).await.is_err());
        let mut head = HostCallRequest::new("stream.head", json!({"status": 200, "headers": []}));
        head.events = Some(tx.clone());
        head.context = Some(context.clone());
        host.call(head).await.unwrap();
        assert!(matches!(
            rx.recv().await.unwrap(),
            InvocationEvent::Head { .. }
        ));
        let mut duplicate =
            HostCallRequest::new("stream.head", json!({"status": 200, "headers": []}));
        duplicate.events = Some(tx.clone());
        duplicate.context = Some(context.clone());
        assert_eq!(host.call(duplicate).await.unwrap_err().code, "failed");
        let mut close = HostCallRequest::new("stream.close", json!({}));
        close.events = Some(tx);
        close.context = Some(context);
        host.call(close).await.unwrap();
    }

    #[tokio::test]
    async fn provider_host_codearts_refresh_and_login_boundaries() {
        let policy = host_policy(
            "codearts",
            &[
                "accounts.cas.v1",
                "accounts.identity.v1",
                "credential.codearts-refresh.v1",
                "http.v1",
                "http.timeout.v1",
                "chat.stream.v1",
                "http.codearts-session.v1",
                "login.forms.v1",
                "sessions.v1",
                "login.codearts.v1",
                "locks.v1",
                "state.v1",
                "clock.v1",
                "random.v1",
            ],
            &[],
        );
        let host = ProviderHost::new(policy);
        let refresh_context = InvocationContext {
            account_id: "acc-codearts".into(),
            invocation_id: "inv-refresh-1".into(),
            codearts_refresh: true,
            ..InvocationContext::default()
        };
        assert_eq!(
            host.call(
                HostCallRequest::new("credential.codearts.refresh", json!({}))
                    .with_context(refresh_context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "codearts_refresh_unavailable"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new("credential.codearts.refresh", json!({}))
                    .with_context(refresh_context.clone())
            )
            .await
            .unwrap_err()
            .code,
            "codearts_refresh_call_consumed"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new("credential.codearts.refresh", json!({})).with_context(
                    InvocationContext {
                        invocation_id: "inv-refresh-2".into(),
                        codearts_refresh: false,
                        ..InvocationContext::default()
                    }
                )
            )
            .await
            .unwrap_err()
            .code,
            "forbidden"
        );
        assert_eq!(
            host.call(
                HostCallRequest::new("credential.codearts.refresh", json!({"x": 1})).with_context(
                    InvocationContext {
                        invocation_id: "inv-refresh-3".into(),
                        codearts_refresh: true,
                        ..InvocationContext::default()
                    }
                )
            )
            .await
            .unwrap_err()
            .code,
            "bad_params"
        );
        // codearts.session.open without an injected account fails closed.
        assert_eq!(
            host.call(HostCallRequest::new("codearts.session.open", json!({})))
                .await
                .unwrap_err()
                .code,
            "codearts_session_unavailable"
        );
        // codearts.login.start returns a loopback OAuth URL and can be cancelled.
        let started = host
            .call(HostCallRequest::new(
                "codearts.login.start",
                json!({"method": "browser", "payload": {"methodIndex": 1}}),
            ))
            .await
            .unwrap();
        let flow = started["flow"].as_str().unwrap().to_string();
        assert!(flow.starts_with("codearts_login_"));
        assert!(started["url"]
            .as_str()
            .unwrap()
            .starts_with("https://codearts.huaweicloud.com/portal/authorize?"));
        host.call(HostCallRequest::new(
            "codearts.login.cancel",
            json!({"flow": flow}),
        ))
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn provider_host_crypto_pow_solves_and_enforces_capability() {
        // Declaring crypto.pow.v1 lets the generic solver run (v3.7.6).
        let policy = host_policy("agent", &["crypto.pow.v1"], &[]);
        let host = ProviderHost::new(policy);
        let solved = host
            .call(HostCallRequest::new(
                "crypto.pow.solve",
                json!({ "algorithm": "sha256_prefix", "items": [{ "prefix": "challenge-x", "target_hex": "00", "max_nonce": 200_000u64 }] }),
            ))
            .await
            .unwrap();
        assert_eq!(solved["solutions"].as_array().unwrap().len(), 1);

        // Without the capability the host rejects the call as forbidden, not silently.
        let host = ProviderHost::new(host_policy("agent", &["clock.v1"], &[]));
        assert_eq!(
            host.call(HostCallRequest::new(
                "crypto.pow.solve",
                json!({ "algorithm": "sha256_prefix", "items": [{ "prefix": "x", "target_hex": "00" }] }),
            ))
            .await
            .unwrap_err()
            .code,
            "forbidden"
        );

        // Invalid parameters surface as bad_params, never a fabricated answer.
        let host = ProviderHost::new(host_policy("agent", &["crypto.pow.v1"], &[]));
        assert_eq!(
            host.call(HostCallRequest::new("crypto.pow.solve", json!({})))
                .await
                .unwrap_err()
                .code,
            "bad_params"
        );
    }

    #[tokio::test]
    async fn provider_host_crypto_pow_surfaces_solver_budget_as_unsolved() {
        // A 3-nibble target with a tiny nonce budget cannot be solved -> pow_unsolved.
        let host = ProviderHost::new(host_policy("agent", &["crypto.pow.v1"], &[]));
        assert_eq!(
            host.call(HostCallRequest::new(
                "crypto.pow.solve",
                json!({ "algorithm": "sha256_prefix", "items": [{ "prefix": "x", "target_hex": "fff", "max_nonce": 4u64 }] }),
            ))
            .await
            .unwrap_err()
            .code,
            "pow_unsolved"
        );
    }

    #[tokio::test]
    async fn provider_host_crypto_pow_cancellation_aborts_solver() {
        let host = ProviderHost::new(host_policy("agent", &["crypto.pow.v1"], &[]));
        let cancel = crate::plugin_runtime::CancelHandle::new();
        cancel.cancel();
        let mut request = HostCallRequest::new(
            "crypto.pow.solve",
            json!({ "algorithm": "sha256_prefix", "items": [{ "prefix": "x", "target_hex": "ffffff", "max_nonce": 4_000_000u64 }] }),
        );
        request.cancel = Some(cancel);
        assert_eq!(
            host.call(request).await.unwrap_err().code,
            failure_code::CANCELLED
        );
    }

    #[test]
    fn task_redirect_target_reauthorizes_every_hop_and_limits_depth() {
        let policy = PermissionPolicy::task_from_permissions(&json!({
            "domains": ["api.example.com", "cdn.example.org"]
        }))
        .unwrap();
        let current = url::Url::parse("https://api.example.com/v1/start").unwrap();
        let (next, switch_get) = task_redirect_target(&policy, &current, 302, Some("/next"), 0)
            .unwrap()
            .unwrap();
        assert_eq!(next.as_str(), "https://api.example.com/next");
        assert!(!switch_get);
        let (next, switch_get) = task_redirect_target(
            &policy,
            &current,
            303,
            Some("https://cdn.example.org/landing"),
            0,
        )
        .unwrap()
        .unwrap();
        assert_eq!(next.as_str(), "https://cdn.example.org/landing");
        assert!(switch_get);
        // Outside declared domains is rejected at the redirect hop.
        let err = task_redirect_target(&policy, &current, 302, Some("https://evil.test/"), 0)
            .unwrap_err();
        assert_eq!(err.code, "forbidden");
        // Hop limit (5 redirects) is enforced.
        let err = task_redirect_target(&policy, &current, 307, Some("/again"), MAX_TASK_REDIRECTS)
            .unwrap_err();
        assert_eq!(err.code, "failed");
        assert!(
            task_redirect_target(&policy, &current, 200, Some("/next"), 0)
                .unwrap()
                .is_none()
        );
        assert!(task_redirect_target(&policy, &current, 302, None, 0)
            .unwrap()
            .is_none());
    }

    #[test]
    fn task_redirect_same_origin_distinguishes_host_scheme_and_port() {
        let base = url::Url::parse("https://api.example.com/v1/start").unwrap();
        assert!(task_redirect_same_origin(
            &base,
            &url::Url::parse("https://api.example.com/next").unwrap()
        ));
        assert!(task_redirect_same_origin(
            &base,
            &url::Url::parse("https://api.example.com:443/next").unwrap()
        ));
        assert!(!task_redirect_same_origin(
            &base,
            &url::Url::parse("https://cdn.example.org/next").unwrap()
        ));
        assert!(!task_redirect_same_origin(
            &base,
            &url::Url::parse("http://api.example.com/next").unwrap()
        ));
        assert!(!task_redirect_same_origin(
            &base,
            &url::Url::parse("https://api.example.com:8443/next").unwrap()
        ));
    }

    #[test]
    fn ctx_log_entries_keep_normalized_levels() {
        let log = CtxLog::new(1024);
        log.append("log", "first");
        log.append("info", "second");
        log.append("weird", "third");
        assert_eq!(
            log.entries(),
            vec![
                ("log".to_string(), "first".to_string()),
                ("info".to_string(), "second".to_string()),
                ("log".to_string(), "third".to_string()),
            ]
        );
        assert!(log.snapshot().contains("[info] second"));
    }

    async fn wait_for_pending_captcha(marker: &str) -> Option<String> {
        for _ in 0..400 {
            let rows = task_captcha_broker().pending().await;
            if let Some(row) = rows
                .into_iter()
                .find(|row| row.options.get("marker") == Some(&json!(marker)))
            {
                return Some(row.id);
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        None
    }

    #[tokio::test]
    async fn task_captcha_waits_for_admin_answer_and_clears_pending() {
        let host = Arc::new(TaskHost::new(
            task_policy(json!({"captcha": true})),
            BTreeMap::new(),
        ));
        let call_host = host.clone();
        let waiter = tokio::spawn(async move {
            call_host
                .call(HostCallRequest::new(
                    "task.captcha",
                    json!({"marker": "host-test-answer", "engine": "image"}),
                ))
                .await
        });
        let id = wait_for_pending_captcha("host-test-answer")
            .await
            .expect("pending captcha request must be listed");
        let broker = task_captcha_broker();
        assert!(broker.complete(&id, json!({"token": "abc"})).await);
        assert_eq!(waiter.await.unwrap().unwrap(), json!({"token": "abc"}));
        assert!(broker.pending().await.iter().all(|row| row.id != id));
        assert!(!broker.complete(&id, json!("late")).await);
    }

    #[tokio::test]
    async fn task_captcha_cancel_removes_pending_request() {
        let host = Arc::new(TaskHost::new(
            task_policy(json!({"captcha": true})),
            BTreeMap::new(),
        ));
        let cancel = super::super::CancelHandle::new();
        let call_host = host.clone();
        let call_cancel = cancel.clone();
        let waiter = tokio::spawn(async move {
            call_host
                .call(HostCallRequest {
                    method: "task.captcha".to_string(),
                    params: json!({"marker": "host-test-cancel"}),
                    events: None,
                    cancel: Some(call_cancel),
                    context: None,
                })
                .await
        });
        let id = wait_for_pending_captcha("host-test-cancel")
            .await
            .expect("pending captcha request must be listed");
        cancel.cancel();
        assert_eq!(waiter.await.unwrap().unwrap_err().code, "cancelled");
        let broker = task_captcha_broker();
        assert!(broker.pending().await.iter().all(|row| row.id != id));
        assert!(!broker.complete(&id, json!("late")).await);
    }
}
