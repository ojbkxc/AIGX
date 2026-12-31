//! Runtime-backed `PluginTransport` over pinned, process-isolated runners.
//!
//! The gateway route layer binds an exact account/model/plugin/route snapshot.
//! This adapter turns each outbound `conversation` call into an
//! [`InvocationRequest`] on a pinned lease obtained from the process-wide
//! [`RunnerRegistry`], carrying the verified account generation and source-lock
//! context to the parent-side host bridge. The isolated worker never receives
//! credentials in params, environment or files; `account.get` is mediated by
//! the installed [`HostBridge`](super::HostBridge).
//!
//! Failures are never converted into empty successes: a missing/not-ready
//! runner, mismatched plugin version or package digest, unavailable route
//! account, worker failure, timeout or missing conversation output all return a
//! [`PluginTransportError`] with explicit retry/pre-send/abort classification.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::registry::{global_registry, PinnedLease, RunnerRegistry};
use super::{
    failure_code, CancelHandle, InvocationContext, InvocationEvent, InvocationRequest,
    RuntimeFailure,
};
use crate::bridge::plugin::{
    PluginChatCall, PluginChatResult, PluginEventStream, PluginStreamEvent, PluginToolCall,
    PluginToolCallDelta, PluginTransport, PluginTransportError, PluginUsage, PluginValidationCall,
};

const PROVIDER_METHOD_CONVERSATION: &str = "conversation";
const EVENT_CHANNEL_CAPACITY: usize = 64;
const MAX_SSE_BUFFER_BYTES: usize = 1024 * 1024;
const MAX_DIGEST_CHARS: usize = 64;

/// Verified server-side context for one published plugin route account.
///
/// `account_id` is the provider-account identifier used by the runtime
/// `account.get` host call (not the pre-enrollment route id). The adapter
/// requires `package_digest` to match the pinned runner lease before invoking;
/// `source_lock` is carried opaquely to the host resolver for additional
/// source-lock fencing (production sets the canonical evidence JSON tuple
/// expected by the sealed provider-account book).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteAccountContext {
    pub tenant_id: String,
    pub account_id: String,
    pub account_generation: u64,
    pub package_digest: String,
    pub source_lock: Option<String>,
}

/// Resolves a published route account id to its live provider-account context.
/// Production implementations must fail closed (`None`) unless the account is
/// active, eligible for dispatch and still bound to the route's source lock.
pub trait RouteAccountResolver: Send + Sync {
    fn resolve_route_account(&self, route_account_id: &str) -> Option<RouteAccountContext>;
    fn admit_conversation(&self, route: &str, context: &RouteAccountContext) -> anyhow::Result<()>;
    /// Optional per-attempt concurrency / rate-limit admission. Returned guard
    /// (if any) holds the concurrency slot until dropped.
    fn begin_conversation_attempt(
        &self,
        _route: &str,
        _context: &RouteAccountContext,
        _model: &str,
    ) -> anyhow::Result<Option<Box<dyn Send>>> {
        Ok(None)
    }
}

/// Pinned-runner transport used when no isolated HTTP upstream is configured.
pub struct RuntimePluginTransport {
    registry: RunnerRegistry,
    accounts: Arc<dyn RouteAccountResolver>,
}

impl RuntimePluginTransport {
    pub fn new(registry: RunnerRegistry, accounts: Arc<dyn RouteAccountResolver>) -> Self {
        Self { registry, accounts }
    }

    pub fn with_global_registry(accounts: Arc<dyn RouteAccountResolver>) -> Self {
        Self::new(global_registry().clone(), accounts)
    }

    fn resolve_account(
        &self,
        route_account_id: &str,
    ) -> Result<RouteAccountContext, PluginTransportError> {
        let context = self
            .accounts
            .resolve_route_account(route_account_id)
            .ok_or_else(|| unavailable("plugin route account is unavailable"))?;
        if context.tenant_id.is_empty()
            || context.account_id.is_empty()
            || context.account_generation == 0
            || !valid_digest(&context.package_digest)
        {
            return Err(unavailable("plugin route account context is invalid"));
        }
        Ok(context)
    }

    async fn chat_resolved(
        &self,
        call: &PluginChatCall,
        context: RouteAccountContext,
    ) -> Result<PluginChatResult, PluginTransportError> {
        let lease = self.acquire_lease(
            &call.binding.plugin_id,
            &call.binding.plugin_version,
            &context,
        )?;
        let timeout = invocation_timeout();
        let cancel = CancelHandle::new();
        let _cancel_guard = CancelOnDrop(cancel.clone());
        let request = build_conversation_request(call, &context, timeout, cancel)?;
        let _attempt_guard = self
            .admit(&call.binding.account_id, &context, &call.binding.model_id)
            .await?;
        crate::bridge::logical_accounts::admitted(
            &context.tenant_id,
            &context.account_id,
            context.account_generation,
        );
        let (events_rx, done_rx) = spawn_invocation(lease, request);
        let collect = async move {
            let mut events_rx = events_rx;
            let done_rx = done_rx;
            let mut parser = SseParser::new();
            let mut accumulator = ChatAccumulator::default();
            let mut event_output: Option<Value> = None;
            while let Some(event) = events_rx.recv().await {
                match event {
                    InvocationEvent::Head { value } => {
                        if let Some(error) = head_failure(&value) {
                            return Err(error);
                        }
                    }
                    InvocationEvent::Chunk { data } => {
                        for event in parser.feed(&data)? {
                            accumulator.push(&event)?;
                        }
                    }
                    InvocationEvent::Usage { value } => {
                        if let Some(usage) = usage_from_value(&value) {
                            accumulator.set_usage(usage);
                        }
                    }
                    InvocationEvent::Output { value } => {
                        if let Some(error) = value_error(&value) {
                            return Err(error);
                        }
                        event_output = Some(value);
                    }
                    InvocationEvent::Terminated => {}
                }
            }
            for event in parser.finish()? {
                accumulator.push(&event)?;
            }
            let value = match done_rx.await {
                Ok(Ok(value)) => value,
                Ok(Err(failure)) => {
                    return Err(map_runtime_failure(failure, !accumulator.saw_stream));
                }
                Err(_) => {
                    return Err(decode_error("plugin invocation task ended unexpectedly"));
                }
            };
            let output = event_output.unwrap_or(value);
            if let Some(error) = value_error(&output) {
                return Err(error);
            }
            if accumulator.saw_stream {
                return Ok(accumulator.finish());
            }
            if let Some(result) = result_from_output(&output) {
                return Ok(result);
            }
            Err(decode_error("plugin returned no conversation output"))
        };
        match tokio::time::timeout(timeout, collect).await {
            Ok(result) => result,
            Err(_) => Err(map_runtime_failure(RuntimeFailure::timed_out(), true)),
        }
    }

    async fn admit(
        &self,
        route: &str,
        context: &RouteAccountContext,
        model: &str,
    ) -> Result<Option<Box<dyn Send>>, PluginTransportError> {
        let accounts = self.accounts.clone();
        let route_owned = route.to_owned();
        let context_owned = context.clone();
        tokio::task::spawn_blocking(move || {
            accounts.admit_conversation(&route_owned, &context_owned)
        })
        .await
        .map_err(|_| unavailable("provider admission unavailable"))?
        .map_err(|_| unavailable("provider account admission denied"))?;
        let accounts = self.accounts.clone();
        let route = route.to_owned();
        let context = context.clone();
        let model = model.to_owned();
        tokio::task::spawn_blocking(move || {
            accounts.begin_conversation_attempt(&route, &context, &model)
        })
        .await
        .map_err(|_| unavailable("provider admission unavailable"))?
        .map_err(|_| PluginTransportError {
            message: "plugin account concurrency, limiter or rate-limit admission denied".into(),
            retryable: true,
            pre_send: true,
            status: Some(429),
            auth: false,
            aborted: false,
        })
    }

    fn acquire_lease(
        &self,
        plugin_id: &str,
        plugin_version: &str,
        context: &RouteAccountContext,
    ) -> Result<PinnedLease, PluginTransportError> {
        let lease = self
            .registry
            .acquire(plugin_id)
            .map_err(|failure| map_runtime_failure(failure, true))?;
        if !lease.family().is_wasm_provider() {
            return Err(unavailable(
                "plugin runner is not an Agent/Web Wasm provider",
            ));
        }
        if lease.version() != plugin_version {
            return Err(forbidden(
                "pinned plugin runner version does not match the route binding",
            ));
        }
        let Some(digest) = lease.package_digest().filter(|digest| valid_digest(digest)) else {
            return Err(unavailable(
                "pinned plugin runner has no verifiable package digest",
            ));
        };
        if !digest.eq_ignore_ascii_case(&context.package_digest) {
            return Err(forbidden(
                "pinned package digest does not match the route account source lock",
            ));
        }
        Ok(lease)
    }
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == MAX_DIGEST_CHARS && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn unavailable(message: impl Into<String>) -> PluginTransportError {
    PluginTransportError {
        message: message.into(),
        retryable: false,
        pre_send: true,
        status: None,
        auth: false,
        aborted: false,
    }
}

fn forbidden(message: impl Into<String>) -> PluginTransportError {
    PluginTransportError {
        message: message.into(),
        retryable: false,
        pre_send: true,
        status: None,
        auth: false,
        aborted: false,
    }
}

fn decode_error(message: impl Into<String>) -> PluginTransportError {
    PluginTransportError {
        message: message.into(),
        retryable: false,
        pre_send: false,
        status: None,
        auth: false,
        aborted: false,
    }
}

fn map_runtime_failure(failure: RuntimeFailure, pre_send: bool) -> PluginTransportError {
    let message = if failure.message.trim().is_empty() {
        failure.code.clone()
    } else {
        failure.message
    };
    match failure.code.as_str() {
        failure_code::CANCELLED => PluginTransportError {
            message,
            retryable: false,
            pre_send: true,
            status: None,
            auth: false,
            aborted: true,
        },
        failure_code::TIMEOUT => PluginTransportError {
            message,
            retryable: true,
            pre_send,
            status: None,
            auth: false,
            aborted: false,
        },
        failure_code::WORKER_CRASHED
        | failure_code::PROTOCOL
        | failure_code::GUEST_TRAP
        | failure_code::FUEL_EXHAUSTED
        | failure_code::MEMORY_LIMIT
        | failure_code::STACK_OVERFLOW
        | failure_code::HOST_CALL => PluginTransportError {
            message,
            retryable: true,
            pre_send,
            status: None,
            auth: false,
            aborted: false,
        },
        _ => PluginTransportError {
            message,
            retryable: failure.retryable,
            pre_send: pre_send && failure.retryable,
            status: None,
            auth: false,
            aborted: false,
        },
    }
}

fn invocation_timeout() -> Duration {
    crate::bridge::stream_idle_deadline()
        .max(Duration::from_secs(30))
        .min(Duration::from_secs(300))
}

/// Cancels the runtime invocation when the caller/stream is dropped before the
/// worker finishes (client disconnect, failover or outer timeout).
struct CancelOnDrop(CancelHandle);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn build_conversation_request(
    call: &PluginChatCall,
    context: &RouteAccountContext,
    timeout: Duration,
    cancel: CancelHandle,
) -> Result<InvocationRequest, PluginTransportError> {
    let Some(body) = call.request.as_object() else {
        return Err(decode_error(
            "plugin conversation request body must be a JSON object",
        ));
    };
    let mut body = body.clone();
    body.insert(
        "model".to_string(),
        Value::String(call.binding.model_id.clone()),
    );
    // A2A providers expose only the streaming `conversation` path; non-stream
    // gateway calls are aggregated by this transport.
    body.insert("stream".to_string(), Value::Bool(true));
    let params = json!({
        "provider": call.binding.plugin_id,
        "account": context.account_id,
        "body": Value::Object(body),
        "headers": {},
        "stream": true,
        "session": "",
        "wire_model": call.binding.model_id,
        "client_stream": call.stream,
        "proxy": Value::Null,
    });
    let invocation_context = InvocationContext {
        tenant_id: context.tenant_id.clone(),
        account_id: context.account_id.clone(),
        account_generation: context.account_generation,
        source_lock: context.source_lock.clone(),
        flow: String::new(),
        session: params["session"].as_str().unwrap_or("").to_string(),
        client_stream: Some(call.stream),
        codearts_refresh: false,
        invocation_id: uuid::Uuid::new_v4().to_string(),
    };
    Ok(
        InvocationRequest::new(PROVIDER_METHOD_CONVERSATION, params, timeout)
            .with_cancel(cancel)
            .with_context(invocation_context),
    )
}

fn spawn_invocation(
    lease: PinnedLease,
    request: InvocationRequest,
) -> (
    mpsc::Receiver<InvocationEvent>,
    oneshot::Receiver<Result<Value, RuntimeFailure>>,
) {
    let (events_tx, events_rx) = mpsc::channel(EVENT_CHANNEL_CAPACITY);
    let (done_tx, done_rx) = oneshot::channel();
    tokio::spawn(async move {
        let result = lease.invoke_stream(request, events_tx).await;
        let _ = done_tx.send(result);
    });
    (events_rx, done_rx)
}

#[async_trait]
impl PluginTransport for RuntimePluginTransport {
    fn ready(&self) -> bool {
        self.registry.ready_wasm_provider_with_digest()
    }

    async fn validate(&self, call: &PluginValidationCall) -> Result<(), PluginTransportError> {
        if call.account_id.is_empty()
            || call.plugin_id.is_empty()
            || call.plugin_version.is_empty()
            || call.model_ids.is_empty()
            || call.model_ids.iter().any(|model| model.is_empty())
        {
            return Err(decode_error("plugin validation binding is invalid"));
        }
        let context = self.resolve_account(&call.account_id)?;
        let lease = self.acquire_lease(&call.plugin_id, &call.plugin_version, &context)?;
        drop(lease);
        Ok(())
    }

    async fn chat(&self, call: &PluginChatCall) -> Result<PluginChatResult, PluginTransportError> {
        let context = self.resolve_account(&call.binding.account_id)?;
        self.chat_resolved(call, context).await
    }

    fn supports_warmup(&self) -> bool {
        true
    }

    async fn warmup(
        &self,
        call: &PluginChatCall,
        tenant: &str,
        account: &str,
        generation: u64,
        source: &str,
    ) -> Result<PluginChatResult, PluginTransportError> {
        let context = self.resolve_account(&call.binding.account_id)?;
        if context.tenant_id != tenant
            || context.account_id != account
            || context.account_generation != generation
            || context.source_lock.as_deref() != Some(source)
        {
            return Err(unavailable("Warmup account changed"));
        }
        // Do not resolve the route a second time after the comparison.
        self.chat_resolved(call, context).await
    }

    async fn chat_stream(
        &self,
        call: &PluginChatCall,
    ) -> Result<PluginEventStream, PluginTransportError> {
        let context = self.resolve_account(&call.binding.account_id)?;
        let lease = self.acquire_lease(
            &call.binding.plugin_id,
            &call.binding.plugin_version,
            &context,
        )?;
        let timeout = invocation_timeout();
        let cancel = CancelHandle::new();
        let request = build_conversation_request(call, &context, timeout, cancel.clone())?;
        let attempt_guard = self
            .admit(&call.binding.account_id, &context, &call.binding.model_id)
            .await?;
        crate::bridge::logical_accounts::admitted(
            &context.tenant_id,
            &context.account_id,
            context.account_generation,
        );
        let (events, done) = spawn_invocation(lease, request);
        let state = RuntimeStreamState {
            events,
            done: Some(done),
            cancel: cancel.clone(),
            _cancel_guard: CancelOnDrop(cancel),
            _attempt_guard: attempt_guard,
            parser: SseParser::new(),
            pending: VecDeque::new(),
            event_output: None,
            saw_emitted: false,
            saw_conversation_output: false,
            stopped: false,
        };
        let stream = futures::stream::unfold(state, |mut state| async move {
            let item = state.next_item().await?;
            Some((item, state))
        });
        Ok(Box::pin(stream))
    }
}

struct RuntimeStreamState {
    events: mpsc::Receiver<InvocationEvent>,
    done: Option<oneshot::Receiver<Result<Value, RuntimeFailure>>>,
    cancel: CancelHandle,
    _cancel_guard: CancelOnDrop,
    _attempt_guard: Option<Box<dyn Send>>,
    parser: SseParser,
    pending: VecDeque<PluginStreamEvent>,
    event_output: Option<Value>,
    saw_emitted: bool,
    saw_conversation_output: bool,
    stopped: bool,
}

impl RuntimeStreamState {
    fn flush_parser(&mut self) -> Result<(), PluginTransportError> {
        let events = self.parser.finish()?;
        if !events.is_empty() {
            self.saw_conversation_output = true;
            self.pending.extend(events);
        }
        Ok(())
    }

    async fn next_item(&mut self) -> Option<Result<PluginStreamEvent, PluginTransportError>> {
        loop {
            if let Some(event) = self.pending.pop_front() {
                if !matches!(event, PluginStreamEvent::Heartbeat) {
                    self.saw_emitted = true;
                }
                return Some(Ok(event));
            }
            if self.stopped {
                return None;
            }
            match self.events.recv().await {
                Some(InvocationEvent::Head { value }) => {
                    if let Some(error) = head_failure(&value) {
                        self.cancel.cancel();
                        self.stopped = true;
                        return Some(Err(error));
                    }
                }
                Some(InvocationEvent::Chunk { data }) => match self.parser.feed(&data) {
                    Ok(events) => {
                        if !events.is_empty() {
                            self.saw_conversation_output = true;
                            self.pending.extend(events);
                        }
                    }
                    Err(error) => {
                        self.cancel.cancel();
                        self.stopped = true;
                        return Some(Err(error));
                    }
                },
                Some(InvocationEvent::Usage { value }) => {
                    if let Some(usage) = usage_from_value(&value) {
                        self.saw_conversation_output = true;
                        self.saw_emitted = true;
                        return Some(Ok(PluginStreamEvent::Usage { usage }));
                    }
                }
                Some(InvocationEvent::Output { value }) => {
                    if let Some(error) = value_error(&value) {
                        self.cancel.cancel();
                        self.stopped = true;
                        return Some(Err(error));
                    }
                    self.event_output = Some(value);
                }
                Some(InvocationEvent::Terminated) => {}
                None => {
                    if let Err(error) = self.flush_parser() {
                        self.stopped = true;
                        return Some(Err(error));
                    }
                    if !self.pending.is_empty() {
                        continue;
                    }
                    let Some(done) = self.done.take() else {
                        self.stopped = true;
                        return None;
                    };
                    let result = match done.await {
                        Ok(result) => result,
                        Err(_) => {
                            self.stopped = true;
                            return Some(Err(decode_error(
                                "plugin invocation task ended unexpectedly",
                            )));
                        }
                    };
                    match result {
                        Ok(value) => {
                            let output = self.event_output.take().unwrap_or(value);
                            if let Some(error) = value_error(&output) {
                                self.stopped = true;
                                return Some(Err(error));
                            }
                            if !self.saw_conversation_output {
                                if let Some(result) = result_from_output(&output) {
                                    let events = events_from_result(result);
                                    if !events.is_empty() {
                                        self.saw_conversation_output = true;
                                        self.pending.extend(events);
                                        continue;
                                    }
                                }
                                self.stopped = true;
                                return Some(Err(decode_error(
                                    "plugin returned no conversation output",
                                )));
                            }
                        }
                        Err(failure) => {
                            self.stopped = true;
                            return Some(Err(map_runtime_failure(failure, !self.saw_emitted)));
                        }
                    }
                }
            }
        }
    }
}

fn extract_status(value: &Value) -> Option<u16> {
    let raw = value
        .as_u64()
        .or_else(|| value.get("status").and_then(Value::as_u64))
        .or_else(|| value.get("status_code").and_then(Value::as_u64))
        .or_else(|| value.get("statusCode").and_then(Value::as_u64))?;
    u16::try_from(raw).ok()
}

fn head_failure(value: &Value) -> Option<PluginTransportError> {
    let status = extract_status(value).unwrap_or(200);
    if (200..300).contains(&status) {
        return None;
    }
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| {
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
        })
        .or_else(|| value.get("error").and_then(Value::as_str))
        .unwrap_or("plugin upstream returned a non-success status")
        .to_string();
    Some(PluginTransportError {
        message,
        retryable: status == 408 || status == 429 || status >= 500,
        pre_send: false,
        status: Some(status),
        auth: status == 401 || status == 403,
        aborted: false,
    })
}

fn value_error(value: &Value) -> Option<PluginTransportError> {
    let object = value.as_object()?;
    if let Some(error) = object.get("error").filter(|error| !error.is_null()) {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| error.as_str())
            .unwrap_or("plugin returned an error")
            .to_string();
        let status = extract_status(error).or_else(|| extract_status(value));
        let retryable = error
            .get("retryable")
            .and_then(Value::as_bool)
            .or_else(|| value.get("retryable").and_then(Value::as_bool))
            .unwrap_or(status.is_some_and(|code| code == 408 || code == 429 || code >= 500));
        return Some(PluginTransportError {
            message,
            retryable,
            pre_send: false,
            status,
            auth: status.is_some_and(|code| code == 401 || code == 403),
            aborted: false,
        });
    }
    if let Some(status) = extract_status(value).filter(|status| !(200..300).contains(status)) {
        let message = object
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("plugin returned a non-success status")
            .to_string();
        return Some(PluginTransportError {
            message,
            retryable: status == 408 || status == 429 || status >= 500,
            pre_send: false,
            status: Some(status),
            auth: status == 401 || status == 403,
            aborted: false,
        });
    }
    None
}

fn parse_error_event(value: &Value) -> Option<PluginStreamEvent> {
    let error = value.get("error")?;
    if error.is_null() {
        return None;
    }
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .or_else(|| value.get("message").and_then(Value::as_str))
        .unwrap_or("plugin upstream returned an error")
        .to_string();
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| value.get("code").and_then(Value::as_str))
        .or_else(|| value.get("providerCode").and_then(Value::as_str))
        .filter(|text| !text.is_empty() && text.len() <= 256)
        .map(str::to_string);
    let status = extract_status(error).or_else(|| extract_status(value));
    let retryable = error
        .get("retryable")
        .and_then(Value::as_bool)
        .or_else(|| value.get("retryable").and_then(Value::as_bool));
    Some(PluginStreamEvent::Error {
        code,
        message,
        retryable,
        status,
    })
}

fn usage_from_value(value: &Value) -> Option<PluginUsage> {
    let usage = value
        .get("usage")
        .filter(|inner| inner.is_object())
        .unwrap_or(value);
    if !usage.is_object() {
        return None;
    }
    let prompt_tokens = usage
        .get("prompt_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let completion_tokens = usage
        .get("completion_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached_prompt_tokens = usage
        .get("prompt_cache_hit_tokens")
        .and_then(Value::as_u64)
        .or_else(|| {
            usage
                .get("prompt_tokens_details")
                .and_then(|details| details.get("cached_tokens"))
                .and_then(Value::as_u64)
        })
        .or_else(|| usage.get("cached_tokens").and_then(Value::as_u64))
        .unwrap_or(0);
    let cache_creation_tokens = usage
        .get("cache_creation_input_tokens")
        .or_else(|| usage.get("cache_creation_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read_tokens = usage
        .get("cache_read_input_tokens")
        .or_else(|| usage.get("cache_read_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Some(PluginUsage {
        prompt_tokens,
        completion_tokens,
        cached_prompt_tokens,
        cache_creation_tokens,
        cache_read_tokens,
    })
}

fn tool_calls_from_delta(value: &Value) -> Option<Vec<PluginToolCallDelta>> {
    let calls = value.get("tool_calls")?.as_array()?;
    Some(
        calls
            .iter()
            .enumerate()
            .map(|(position, call)| {
                let index = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .and_then(|index| usize::try_from(index).ok())
                    .unwrap_or(position);
                PluginToolCallDelta {
                    index,
                    id: call.get("id").and_then(Value::as_str).map(str::to_string),
                    name: call
                        .get("function")
                        .and_then(|function| function.get("name"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    arguments: call
                        .get("function")
                        .and_then(|function| function.get("arguments"))
                        .and_then(Value::as_str)
                        .map(str::to_string),
                }
            })
            .collect(),
    )
}

struct SseParser {
    buffer: Vec<u8>,
    saw_head: bool,
    saw_finish: bool,
    done: bool,
}

impl SseParser {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            saw_head: false,
            saw_finish: false,
            done: false,
        }
    }

    fn feed(&mut self, bytes: &[u8]) -> Result<Vec<PluginStreamEvent>, PluginTransportError> {
        if self.done {
            return Ok(Vec::new());
        }
        self.buffer.extend_from_slice(bytes);
        if self.buffer.len() > MAX_SSE_BUFFER_BYTES {
            self.buffer.clear();
            return Err(decode_error("plugin SSE event exceeds the size limit"));
        }
        let mut events = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=position).collect();
            let text = String::from_utf8_lossy(&line);
            self.parse_line(text.trim(), &mut events);
            if self.done {
                self.buffer.clear();
                break;
            }
        }
        Ok(events)
    }

    fn finish(&mut self) -> Result<Vec<PluginStreamEvent>, PluginTransportError> {
        let mut events = Vec::new();
        if self.done || self.buffer.is_empty() {
            return Ok(events);
        }
        if self.buffer.len() > MAX_SSE_BUFFER_BYTES {
            self.buffer.clear();
            return Err(decode_error("plugin SSE event exceeds the size limit"));
        }
        let tail = std::mem::take(&mut self.buffer);
        let text = String::from_utf8_lossy(&tail);
        self.parse_line(text.trim(), &mut events);
        Ok(events)
    }

    fn parse_line(&mut self, line: &str, events: &mut Vec<PluginStreamEvent>) {
        if self.done || line.is_empty() || line.starts_with(':') {
            return;
        }
        let payload = match line.strip_prefix("data:") {
            Some(rest) => rest.trim(),
            None => line,
        };
        if payload.is_empty() {
            return;
        }
        if payload == "[DONE]" {
            self.done = true;
            if !self.saw_finish {
                self.saw_finish = true;
                events.push(PluginStreamEvent::Finish {
                    finish_reason: "stop".to_string(),
                });
            }
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(payload) else {
            return;
        };
        if let Some(error) = parse_error_event(&value) {
            events.push(error);
            return;
        }
        let id = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let model = value
            .get("model")
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty())
            .map(str::to_string);
        if !self.saw_head && (id.is_some() || model.is_some()) {
            self.saw_head = true;
            events.push(PluginStreamEvent::Head { id, model });
        }
        if let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first())
        {
            let delta = choice.get("delta");
            let content = delta
                .and_then(|delta| delta.get("content"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let reasoning = delta
                .and_then(|delta| {
                    delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                })
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_calls = delta.and_then(tool_calls_from_delta);
            if content.is_some() || reasoning.is_some() || tool_calls.is_some() {
                events.push(PluginStreamEvent::Delta {
                    content,
                    reasoning,
                    tool_calls,
                });
            }
            if let Some(finish_reason) = choice
                .get("finish_reason")
                .and_then(Value::as_str)
                .filter(|reason| !reason.is_empty())
            {
                self.saw_finish = true;
                events.push(PluginStreamEvent::Finish {
                    finish_reason: finish_reason.to_string(),
                });
            }
        }
        if let Some(usage) = value
            .get("usage")
            .filter(|usage| usage.is_object())
            .and_then(usage_from_value)
        {
            events.push(PluginStreamEvent::Usage { usage });
        }
    }
}

#[derive(Default)]
struct ChatAccumulator {
    id: String,
    model: String,
    content: Option<String>,
    reasoning: Option<String>,
    tool_calls: BTreeMap<usize, PluginToolCall>,
    finish_reason: Option<String>,
    usage: PluginUsage,
    saw_stream: bool,
}

impl ChatAccumulator {
    fn push(&mut self, event: &PluginStreamEvent) -> Result<(), PluginTransportError> {
        match event {
            PluginStreamEvent::Head { id, model } => {
                if let Some(id) = id.as_deref().filter(|id| !id.is_empty()) {
                    self.id = id.to_string();
                }
                if let Some(model) = model.as_deref().filter(|model| !model.is_empty()) {
                    self.model = model.to_string();
                }
                self.saw_stream = true;
            }
            PluginStreamEvent::Delta {
                content,
                reasoning,
                tool_calls,
            } => {
                let mut saw = false;
                if let Some(content) = content {
                    self.content
                        .get_or_insert_with(String::new)
                        .push_str(content);
                    saw = true;
                }
                if let Some(reasoning) = reasoning {
                    self.reasoning
                        .get_or_insert_with(String::new)
                        .push_str(reasoning);
                    saw = true;
                }
                if let Some(tool_calls) = tool_calls {
                    for call in tool_calls {
                        let entry =
                            self.tool_calls
                                .entry(call.index)
                                .or_insert_with(|| PluginToolCall {
                                    id: String::new(),
                                    name: String::new(),
                                    arguments: String::new(),
                                });
                        if let Some(id) = call
                            .id
                            .as_deref()
                            .filter(|id| !id.is_empty() && entry.id.is_empty())
                        {
                            entry.id = id.to_string();
                        }
                        if let Some(name) = call
                            .name
                            .as_deref()
                            .filter(|name| !name.is_empty() && entry.name.is_empty())
                        {
                            entry.name = name.to_string();
                        }
                        if let Some(arguments) = &call.arguments {
                            entry.arguments.push_str(arguments);
                        }
                        saw = true;
                    }
                }
                if saw {
                    self.saw_stream = true;
                }
            }
            PluginStreamEvent::Usage { usage } => {
                self.usage = usage.clone();
                self.saw_stream = true;
            }
            PluginStreamEvent::Finish { finish_reason } => {
                self.finish_reason = Some(finish_reason.clone());
                self.saw_stream = true;
            }
            PluginStreamEvent::Heartbeat | PluginStreamEvent::Terminated => {}
            PluginStreamEvent::Error {
                code,
                message,
                retryable,
                status,
            } => {
                return Err(stream_error(code.as_deref(), message, *retryable, *status));
            }
        }
        Ok(())
    }

    fn set_usage(&mut self, usage: PluginUsage) {
        self.usage = usage;
        self.saw_stream = true;
    }

    fn finish(self) -> PluginChatResult {
        PluginChatResult {
            id: self.id,
            model: self.model,
            content: self.content,
            reasoning: self.reasoning,
            tool_calls: self.tool_calls.into_values().collect(),
            finish_reason: self.finish_reason,
            usage: self.usage,
        }
    }
}

fn stream_error(
    code: Option<&str>,
    message: &str,
    retryable: Option<bool>,
    status: Option<u16>,
) -> PluginTransportError {
    let status = status.unwrap_or(502);
    PluginTransportError {
        message: if message.trim().is_empty() {
            code.unwrap_or("plugin stream failed").to_string()
        } else {
            message.to_string()
        },
        retryable: retryable.unwrap_or(status == 408 || status == 429 || status >= 500),
        pre_send: false,
        status: Some(status),
        auth: status == 401 || status == 403,
        aborted: false,
    }
}

fn result_from_output(value: &Value) -> Option<PluginChatResult> {
    let object = value.as_object()?;
    let direct = !object.contains_key("choices")
        && [
            "id",
            "model",
            "content",
            "reasoning",
            "tool_calls",
            "finish_reason",
            "usage",
        ]
        .iter()
        .any(|key| object.contains_key(*key));
    if direct {
        return serde_json::from_value::<PluginChatResult>(value.clone()).ok();
    }
    let choice = value.get("choices")?.get(0)?;
    let message = choice.get("message")?;
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_string);
    let reasoning = message
        .get("reasoning_content")
        .or_else(|| message.get("reasoning"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let tool_calls = message
        .get("tool_calls")
        .and_then(Value::as_array)
        .map(|calls| {
            calls
                .iter()
                .filter_map(|call| {
                    let name = call
                        .get("function")
                        .and_then(|function| function.get("name"))
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())?;
                    Some(PluginToolCall {
                        id: call
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        name: name.to_string(),
                        arguments: call
                            .get("function")
                            .and_then(|function| function.get("arguments"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(PluginChatResult {
        id: value
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        model: value
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        content,
        reasoning,
        tool_calls,
        finish_reason: choice
            .get("finish_reason")
            .and_then(Value::as_str)
            .map(str::to_string),
        usage: value
            .get("usage")
            .and_then(usage_from_value)
            .unwrap_or_default(),
    })
}

fn events_from_result(result: PluginChatResult) -> Vec<PluginStreamEvent> {
    let mut events = Vec::new();
    if !result.id.is_empty() || !result.model.is_empty() {
        events.push(PluginStreamEvent::Head {
            id: (!result.id.is_empty()).then_some(result.id),
            model: (!result.model.is_empty()).then_some(result.model),
        });
    }
    let tool_calls = if result.tool_calls.is_empty() {
        None
    } else {
        Some(
            result
                .tool_calls
                .into_iter()
                .enumerate()
                .map(|(index, call)| PluginToolCallDelta {
                    index,
                    id: (!call.id.is_empty()).then_some(call.id),
                    name: (!call.name.is_empty()).then_some(call.name),
                    arguments: Some(call.arguments),
                })
                .collect::<Vec<_>>(),
        )
    };
    if result.content.is_some() || result.reasoning.is_some() || tool_calls.is_some() {
        events.push(PluginStreamEvent::Delta {
            content: result.content,
            reasoning: result.reasoning,
            tool_calls,
        });
    }
    if let Some(finish_reason) = result.finish_reason {
        events.push(PluginStreamEvent::Finish { finish_reason });
    }
    events.push(PluginStreamEvent::Usage {
        usage: result.usage,
    });
    events
}

/// Whether the process-wide registry has any installed Wasm provider runner.
/// Diagnostic helper only: bootstrap wires `RuntimePluginTransport`
/// unconditionally for local SQLite plugin metadata and readiness is evaluated
/// dynamically per request.
pub fn installed_provider_runner(registry: &RunnerRegistry) -> bool {
    registry
        .status()
        .iter()
        .any(|descriptor| descriptor.family.is_wasm_provider())
}

#[cfg(feature = "sqlite-kv")]
mod stored_accounts {
    use std::path::PathBuf;
    use std::sync::Arc;

    use serde_json::Value;

    use super::{RouteAccountContext, RouteAccountResolver};
    use crate::plugin_package::account_registry::{Registry, Status};
    use crate::plugin_package::provider_accounts::ProviderAccounts;
    use crate::plugin_package::source_match::source_locks::Lock;
    use crate::storage::FileStore;

    /// Production route-account resolver backed by the local SQLite metadata
    /// stores. It resolves the pre-enrollment route id through the explicit
    /// provider-account mapping, requires active dispatch eligibility and
    /// verifies that both stores recorded the identical full source lock
    /// (id, version, target, catalog digest, archive digest and archive size).
    pub struct StoredRouteAccounts {
        store: Arc<FileStore>,
        data_dir: PathBuf,
    }

    impl StoredRouteAccounts {
        pub fn new(store: Arc<FileStore>, data_dir: PathBuf) -> Self {
            Self { store, data_dir }
        }

        fn resolve(&self, route_account_id: &str) -> Option<RouteAccountContext> {
            if !self.store.supports_plugin_metadata() {
                return None;
            }
            let registry = Registry::new(&self.store).ok()?;
            let route_account = registry.get(route_account_id).ok()?;
            if route_account.status != Status::PreEnrolled {
                return None;
            }
            let lock = &route_account.source_lock;
            let accounts = ProviderAccounts::new(&self.store, self.data_dir.clone()).ok()?;
            let now_ms = crate::clock::now_ms().max(0) as u64;
            let view = accounts
                .find_by_pre_enrollment(route_account_id, now_ms)
                .ok()?;
            let value = serde_json::to_value(&view).ok()?;
            context_from_account_value(lock, &value)
        }
    }

    impl RouteAccountResolver for StoredRouteAccounts {
        fn admit_conversation(
            &self,
            route: &str,
            context: &RouteAccountContext,
        ) -> anyhow::Result<()> {
            crate::plugin_package::provider_accounts::rpm::admit(&self.store, route, context)
        }
        fn resolve_route_account(&self, route_account_id: &str) -> Option<RouteAccountContext> {
            self.resolve(route_account_id)
        }

        fn begin_conversation_attempt(
            &self,
            _route: &str,
            context: &RouteAccountContext,
            model: &str,
        ) -> anyhow::Result<Option<Box<dyn Send>>> {
            use crate::plugin_package::provider_accounts::{
                read_account_runtime_settings, runtime_stats, settings,
            };
            let Some(account_settings) =
                read_account_runtime_settings(&self.store, &context.account_id)
            else {
                return Ok(None);
            };
            let now = crate::clock::now_ms().max(0) as u64;
            if runtime_stats::model_is_limited(&self.store, &context.account_id, model, now) {
                anyhow::bail!("account model rate limited");
            }
            let (_, limiter_blocked) =
                settings::evaluate_limiter_groups(&account_settings.limiter_groups, None, now);
            if limiter_blocked {
                anyhow::bail!("account limiter group skip");
            }
            if account_settings.max_rpm > 0 {
                static RPM_WINDOWS: std::sync::LazyLock<
                    std::sync::Mutex<
                        std::collections::BTreeMap<String, std::collections::VecDeque<u64>>,
                    >,
                > = std::sync::LazyLock::new(|| {
                    std::sync::Mutex::new(std::collections::BTreeMap::new())
                });
                let mut map = RPM_WINDOWS
                    .lock()
                    .map_err(|_| anyhow::anyhow!("rpm lock"))?;
                let window = map.entry(context.account_id.clone()).or_default();
                let cutoff = now.saturating_sub(60_000);
                while window.front().is_some_and(|ts| *ts < cutoff) {
                    window.pop_front();
                }
                anyhow::ensure!(
                    window.len() < account_settings.max_rpm as usize,
                    "account rpm limit exceeded"
                );
                window.push_back(now);
            }
            if account_settings.max_concurrent > 0 {
                use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrd};
                static INFLIGHT: std::sync::LazyLock<
                    dashmap::DashMap<String, std::sync::Arc<AtomicUsize>>,
                > = std::sync::LazyLock::new(dashmap::DashMap::new);
                struct Guard(std::sync::Arc<AtomicUsize>);
                impl Drop for Guard {
                    fn drop(&mut self) {
                        self.0.fetch_sub(1, AtomicOrd::Relaxed);
                    }
                }
                let counter = INFLIGHT
                    .entry(context.account_id.clone())
                    .or_insert_with(|| std::sync::Arc::new(AtomicUsize::new(0)))
                    .value()
                    .clone();
                let max = account_settings.max_concurrent as usize;
                counter
                    .try_update(AtomicOrd::Relaxed, AtomicOrd::Relaxed, |cur| {
                        (cur < max).then_some(cur + 1)
                    })
                    .map_err(|_| anyhow::anyhow!("account concurrency limit exceeded"))?;
                return Ok(Some(Box::new(Guard(counter))));
            }
            Ok(None)
        }
    }

    fn context_from_account_value(lock: &Lock, value: &Value) -> Option<RouteAccountContext> {
        let dispatch = value.get("dispatch")?;
        if dispatch.get("eligible").and_then(Value::as_bool) != Some(true) {
            return None;
        }
        let tenant_id = value.get("tenant_id").and_then(Value::as_str)?;
        let account_id = value.get("id").and_then(Value::as_str)?;
        let account_generation = value.get("generation").and_then(Value::as_u64)?;
        if tenant_id.is_empty() || account_id.is_empty() || account_generation == 0 {
            return None;
        }
        let provider_lock: Lock = serde_json::from_value(value.get("source_lock")?.clone()).ok()?;
        if &provider_lock != lock {
            return None;
        }
        Some(RouteAccountContext {
            tenant_id: tenant_id.to_string(),
            account_id: account_id.to_string(),
            account_generation,
            package_digest: lock.archive_sha256().to_string(),
            source_lock: Some(crate::plugin_package::provider_accounts::source_lock_evidence(lock)),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::{json, Value};

        fn lock() -> Lock {
            serde_json::from_value(json!({
                "id": "demo-provider",
                "version": "0.1.0",
                "target": "wasm32-unknown-unknown",
                "catalog_sha256": "a".repeat(64),
                "archive_sha256": "b".repeat(64),
                "archive_bytes": 1234,
            }))
            .unwrap()
        }

        fn account_value() -> Value {
            json!({
                "id": "00000000-0000-4000-8000-000000000002",
                "tenant_id": "default",
                "generation": 3,
                "dispatch": {"eligible": true},
                "source_lock": lock(),
            })
        }

        #[test]
        fn stored_account_context_requires_eligible_matching_source_lock() {
            let lock = lock();
            let context = context_from_account_value(&lock, &account_value()).unwrap();
            assert_eq!(context.tenant_id, "default");
            assert_eq!(context.account_id, "00000000-0000-4000-8000-000000000002");
            assert_eq!(context.account_generation, 3);
            assert_eq!(context.package_digest, "b".repeat(64));
            let expected_evidence = serde_json::to_string(&json!([
                "demo-provider",
                "0.1.0",
                "wasm32-unknown-unknown",
                "a".repeat(64),
                "b".repeat(64),
                1234
            ]))
            .unwrap();
            assert_eq!(
                context.source_lock.as_deref(),
                Some(expected_evidence.as_str())
            );

            let mut ineligible = account_value();
            ineligible["dispatch"]["eligible"] = json!(false);
            assert!(context_from_account_value(&lock, &ineligible).is_none());
            for key in [
                "id",
                "version",
                "target",
                "catalog_sha256",
                "archive_sha256",
                "archive_bytes",
            ] {
                let mut altered = account_value();
                altered["source_lock"][key] = if key == "archive_bytes" {
                    json!(999)
                } else if key == "id" {
                    json!("other-provider")
                } else if key == "version" {
                    json!("9.9.9")
                } else if key == "target" {
                    json!("wasm32-wasi")
                } else {
                    json!("c".repeat(64))
                };
                assert!(
                    context_from_account_value(&lock, &altered).is_none(),
                    "altered source lock field {key} must fail closed"
                );
            }
            let mut missing_lock = account_value();
            missing_lock.as_object_mut().unwrap().remove("source_lock");
            assert!(context_from_account_value(&lock, &missing_lock).is_none());
            let mut zero_generation = account_value();
            zero_generation["generation"] = json!(0);
            assert!(context_from_account_value(&lock, &zero_generation).is_none());
        }
    }
}

#[cfg(feature = "sqlite-kv")]
pub use stored_accounts::StoredRouteAccounts;

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use futures::StreamExt;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::Instant;

    use crate::bridge::plugin::{PluginRouteBinding, PluginRouteMode, PluginRouteRole};
    use crate::plugin_runtime::registry::PluginRunner;
    use crate::plugin_runtime::{EventSender, PluginFamily};

    const PACKAGE_DIGEST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    struct FakeRouteAccounts {
        contexts: Mutex<BTreeMap<String, RouteAccountContext>>,
    }

    impl FakeRouteAccounts {
        fn with(route_id: &str, context: RouteAccountContext) -> Self {
            let mut contexts = BTreeMap::new();
            contexts.insert(route_id.to_string(), context);
            Self {
                contexts: Mutex::new(contexts),
            }
        }
    }

    impl RouteAccountResolver for FakeRouteAccounts {
        fn admit_conversation(&self, _: &str, _: &RouteAccountContext) -> anyhow::Result<()> {
            Ok(())
        }
        fn resolve_route_account(&self, route_account_id: &str) -> Option<RouteAccountContext> {
            self.contexts.lock().unwrap().get(route_account_id).cloned()
        }
    }

    #[derive(Clone)]
    struct SeenRequest {
        method: String,
        params: Value,
        context: Option<InvocationContext>,
        has_cancel: bool,
        has_events: bool,
    }

    struct FakeRunner {
        family: PluginFamily,
        ready: bool,
        digest: Option<String>,
        events: Mutex<Vec<InvocationEvent>>,
        result: Mutex<Result<Value, RuntimeFailure>>,
        seen: Mutex<Vec<SeenRequest>>,
        wait_for_cancel: AtomicBool,
        cancel_seen: AtomicBool,
        started: AtomicBool,
    }

    impl FakeRunner {
        fn new() -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                ready: true,
                digest: Some(PACKAGE_DIGEST.to_string()),
                events: Mutex::new(Vec::new()),
                result: Mutex::new(Ok(Value::Null)),
                seen: Mutex::new(Vec::new()),
                wait_for_cancel: AtomicBool::new(false),
                cancel_seen: AtomicBool::new(false),
                started: AtomicBool::new(false),
            }
        }

        fn with_events(events: Vec<InvocationEvent>) -> Self {
            let runner = Self::new();
            *runner.events.lock().unwrap() = events;
            runner
        }

        fn with_result(result: Result<Value, RuntimeFailure>) -> Self {
            let runner = Self::new();
            *runner.result.lock().unwrap() = result;
            runner
        }

        fn seen(&self) -> Vec<SeenRequest> {
            self.seen.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl PluginRunner for FakeRunner {
        fn family(&self) -> PluginFamily {
            self.family
        }

        fn ready(&self) -> bool {
            self.ready
        }

        fn package_digest(&self) -> Option<String> {
            self.digest.clone()
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.started.store(true, Ordering::SeqCst);
            self.seen.lock().unwrap().push(SeenRequest {
                method: request.method.clone(),
                params: request.params.clone(),
                context: request.context.clone(),
                has_cancel: request.cancel.is_some(),
                has_events: events.is_some(),
            });
            if let Some(sender) = &events {
                let queued = self.events.lock().unwrap().clone();
                for event in queued {
                    let _ = sender.send(event).await;
                }
            }
            if self.wait_for_cancel.load(Ordering::SeqCst) {
                let Some(cancel) = request.cancel.clone() else {
                    return Err(RuntimeFailure::cancelled());
                };
                let started = Instant::now();
                while !cancel.is_cancelled() {
                    if started.elapsed() > Duration::from_secs(5) {
                        return Err(RuntimeFailure::timed_out());
                    }
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
                self.cancel_seen.store(true, Ordering::SeqCst);
                return Err(RuntimeFailure::cancelled());
            }
            self.result.lock().unwrap().clone()
        }
    }

    fn binding() -> PluginRouteBinding {
        PluginRouteBinding {
            public_model: "plugin-public".into(),
            model_id: "plugin-upstream-model".into(),
            account_id: "00000000-0000-4000-8000-000000000001".into(),
            plugin_id: "demo-provider".into(),
            plugin_version: "0.1.0".into(),
            target: "wasm32-unknown-unknown".into(),
            catalog_revision: 1,
            route_version: 1,
            channel_id: "route-a".into(),
            channel_name: "Route A".into(),
            mode: PluginRouteMode::Ordinary,
            role: PluginRouteRole::Primary,
            priority: 10,
            weight: 1,
        }
    }

    fn chat_call(stream: bool) -> PluginChatCall {
        PluginChatCall {
            binding: binding(),
            request: json!({
                "model": "plugin-upstream-model",
                "messages": [{"role": "user", "content": "hello"}],
                "stream": stream,
            }),
            stream,
            request_id: "req-plugin-test".into(),
        }
    }

    fn route_context() -> RouteAccountContext {
        RouteAccountContext {
            tenant_id: "default".into(),
            account_id: "provider-account-1".into(),
            account_generation: 7,
            package_digest: PACKAGE_DIGEST.into(),
            source_lock: Some(format!("demo-provider@0.1.0:wasm32:{PACKAGE_DIGEST}")),
        }
    }

    fn registry_with(runner: Arc<FakeRunner>) -> RunnerRegistry {
        let registry = RunnerRegistry::new();
        registry
            .install("demo-provider", "0.1.0", 1, runner)
            .unwrap();
        registry.activate("demo-provider", "0.1.0", 1).unwrap();
        registry
    }

    fn transport(runner: Arc<FakeRunner>) -> RuntimePluginTransport {
        let registry = registry_with(runner);
        let accounts = Arc::new(FakeRouteAccounts::with(
            "00000000-0000-4000-8000-000000000001",
            route_context(),
        ));
        RuntimePluginTransport::new(registry, accounts)
    }

    fn sse_events() -> Vec<InvocationEvent> {
        let first = format!(
            "data: {}\n\n",
            json!({
                "id": "chatcmpl-1",
                "model": "plugin-upstream-model",
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Hello"}, "finish_reason": null}]
            })
        );
        let second = format!(
            "data: {}\n\n",
            json!({
                "id": "chatcmpl-1",
                "model": "plugin-upstream-model",
                "choices": [{"index": 0, "delta": {"content": " world"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 7}
            })
        );
        // Split one SSE line across two chunk events to exercise buffering.
        let split = "data: {\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"think\"},\"finish_reason\":null}]}\n\n";
        let split_at = split.len() / 2;
        vec![
            InvocationEvent::Head {
                value: json!({"status": 200, "headers": [["content-type", "text/event-stream"]]}),
            },
            InvocationEvent::Chunk {
                data: first.into_bytes(),
            },
            InvocationEvent::Chunk {
                data: split.as_bytes()[..split_at].to_vec(),
            },
            InvocationEvent::Chunk {
                data: split.as_bytes()[split_at..].to_vec(),
            },
            InvocationEvent::Chunk {
                data: second.into_bytes(),
            },
            InvocationEvent::Chunk {
                data: b"data: [DONE]\n\n".to_vec(),
            },
        ]
    }

    #[tokio::test]
    async fn admission_denial_never_reaches_streaming_or_aggregated_conversation() {
        struct Denied;
        impl RouteAccountResolver for Denied {
            fn resolve_route_account(&self, _: &str) -> Option<RouteAccountContext> {
                Some(route_context())
            }
            fn admit_conversation(&self, _: &str, _: &RouteAccountContext) -> anyhow::Result<()> {
                anyhow::bail!("fixture full")
            }
        }
        let runner = Arc::new(FakeRunner::new());
        let transport =
            RuntimePluginTransport::new(registry_with(runner.clone()), Arc::new(Denied));
        assert!(transport.chat(&chat_call(false)).await.is_err());
        assert!(transport.chat_stream(&chat_call(true)).await.is_err());
        assert!(runner.seen().is_empty());
    }

    #[tokio::test]
    async fn ready_requires_ready_wasm_provider_runner_with_verifiable_digest() {
        let empty = RuntimePluginTransport::new(
            RunnerRegistry::new(),
            Arc::new(FakeRouteAccounts {
                contexts: Mutex::new(BTreeMap::new()),
            }),
        );
        assert!(!empty.ready());

        let ready = transport(Arc::new(FakeRunner::new()));
        assert!(ready.ready());

        let mut no_digest = FakeRunner::new();
        no_digest.digest = None;
        assert!(!transport(Arc::new(no_digest)).ready());

        let mut not_ready = FakeRunner::new();
        not_ready.ready = false;
        assert!(!transport(Arc::new(not_ready)).ready());

        let mut task_runner = FakeRunner::new();
        task_runner.family = PluginFamily::QuickJsTask;
        assert!(!transport(Arc::new(task_runner)).ready());
    }

    #[tokio::test]
    async fn warmup_rejects_replaced_accounts_and_reuses_pinned_chat_admission() {
        let runner = Arc::new(FakeRunner::with_events(sse_events()));
        let transport = transport(runner.clone());
        let call = chat_call(false);
        let pin = route_context();
        let source = pin.source_lock.as_deref().unwrap();
        assert!(transport.supports_warmup());
        for (tenant, account, generation, lock) in [
            ("other", pin.account_id.as_str(), 7, source),
            ("default", "other", 7, source),
            ("default", pin.account_id.as_str(), 6, source),
            ("default", pin.account_id.as_str(), 7, "changed"),
        ] {
            let error = transport
                .warmup(&call, tenant, account, generation, lock)
                .await
                .unwrap_err();
            assert!(error.pre_send);
        }
        assert!(runner.seen().is_empty());
        let result = transport
            .warmup(&call, &pin.tenant_id, &pin.account_id, 7, source)
            .await
            .unwrap();
        assert_eq!(result.content.as_deref(), Some("Hello world"));
        assert_eq!(runner.seen().len(), 1);
    }

    #[tokio::test]
    async fn chat_and_stream_bind_exact_identity_context_and_normalize_sse() {
        let runner = Arc::new(FakeRunner::with_events(sse_events()));
        let transport = transport(runner.clone());

        let result = transport.chat(&chat_call(false)).await.unwrap();
        assert_eq!(result.id, "chatcmpl-1");
        assert_eq!(result.model, "plugin-upstream-model");
        assert_eq!(result.content.as_deref(), Some("Hello world"));
        assert_eq!(result.reasoning.as_deref(), Some("think"));
        assert_eq!(result.finish_reason.as_deref(), Some("stop"));
        assert_eq!(result.usage.prompt_tokens, 5);
        assert_eq!(result.usage.completion_tokens, 7);

        let mut stream = transport.chat_stream(&chat_call(true)).await.unwrap();
        let mut content = String::new();
        let mut events = Vec::new();
        while let Some(item) = stream.next().await {
            let event = item.unwrap();
            if let PluginStreamEvent::Delta {
                content: Some(delta),
                ..
            } = &event
            {
                content.push_str(delta);
            }
            events.push(event);
        }
        assert_eq!(content, "Hello world");
        assert!(events.iter().any(|event| matches!(
            event,
            PluginStreamEvent::Head { id: Some(id), .. } if id == "chatcmpl-1"
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            PluginStreamEvent::Finish { finish_reason } if finish_reason == "stop"
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            PluginStreamEvent::Usage { usage } if usage.prompt_tokens == 5
        )));

        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        for request in &seen {
            assert_eq!(request.method, "conversation");
            assert!(request.has_cancel);
            assert!(request.has_events);
            assert_eq!(request.params["provider"], "demo-provider");
            assert_eq!(request.params["account"], "provider-account-1");
            assert_eq!(request.params["wire_model"], "plugin-upstream-model");
            assert_eq!(request.params["stream"], json!(true));
            assert_eq!(request.params["body"]["stream"], json!(true));
            assert_eq!(request.params["body"]["model"], "plugin-upstream-model");
            assert_eq!(request.params["headers"], json!({}));
            assert_eq!(request.params["session"], "");
            assert_eq!(request.params["proxy"], Value::Null);
            let context = request.context.as_ref().unwrap();
            assert_eq!(context.tenant_id, "default");
            assert_eq!(context.account_id, "provider-account-1");
            assert_eq!(context.account_generation, 7);
            assert!(context
                .source_lock
                .as_deref()
                .unwrap()
                .contains(PACKAGE_DIGEST));
        }
        assert_eq!(seen[0].params["client_stream"], json!(false));
        assert_eq!(seen[1].params["client_stream"], json!(true));
    }

    #[tokio::test]
    async fn not_ready_and_mismatched_identity_fail_closed_without_calling_runner() {
        let runner = Arc::new(FakeRunner::new());
        let transport = transport(runner.clone());

        let mut wrong_version = chat_call(false);
        wrong_version.binding.plugin_version = "9.9.9".into();
        let error = transport.chat(&wrong_version).await.unwrap_err();
        assert!(error.message.contains("version"));
        assert!(!error.retryable);
        assert!(runner.seen().is_empty());

        // Account context digest mismatch.
        let mismatch_registry = registry_with(runner.clone());
        let mut context = route_context();
        context.package_digest = "c".repeat(64);
        let accounts = Arc::new(FakeRouteAccounts::with(
            "00000000-0000-4000-8000-000000000001",
            context,
        ));
        let mismatch = RuntimePluginTransport::new(mismatch_registry, accounts);
        let error = mismatch.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.message.contains("digest"));
        assert!(!error.retryable);
        assert!(runner.seen().is_empty());

        // Missing account mapping fails closed.
        let unknown_accounts = Arc::new(FakeRouteAccounts {
            contexts: Mutex::new(BTreeMap::new()),
        });
        let unknown = RuntimePluginTransport::new(registry_with(runner.clone()), unknown_accounts);
        let error = unknown.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.message.contains("account"));
        assert!(!error.retryable);
        assert!(runner.seen().is_empty());

        // Not installed / not ready registry.
        let empty = RuntimePluginTransport::new(
            RunnerRegistry::new(),
            Arc::new(FakeRouteAccounts::with(
                "00000000-0000-4000-8000-000000000001",
                route_context(),
            )),
        );
        let error = empty.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.pre_send);
        assert!(error.retryable);
        let error = empty
            .chat_stream(&chat_call(true))
            .await
            .err()
            .expect("registry without a runner must reject the stream");
        assert!(error.pre_send);
        assert!(runner.seen().is_empty());

        // Stream path also rejects version mismatch before spawning.
        let error = transport
            .chat_stream(&wrong_version)
            .await
            .err()
            .expect("version mismatch must reject the stream");
        assert!(error.message.contains("version"));
        assert!(runner.seen().is_empty());
    }

    #[tokio::test]
    async fn runner_failures_map_to_transport_errors_and_never_fake_output() {
        let timeout = transport(Arc::new(FakeRunner::with_result(Err(
            RuntimeFailure::timed_out(),
        ))));
        let error = timeout.chat(&chat_call(false)).await.unwrap_err();
        assert_eq!(error.message, "plugin invocation timed out");
        assert!(error.retryable);
        assert!(!error.aborted);

        let cancelled = transport(Arc::new(FakeRunner::with_result(Err(
            RuntimeFailure::cancelled(),
        ))));
        let error = cancelled.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.aborted);
        assert!(!error.retryable);

        let crashed = transport(Arc::new(FakeRunner::with_result(Err(RuntimeFailure::new(
            failure_code::WORKER_CRASHED,
            "worker exited",
            true,
        )))));
        let error = crashed.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.retryable);
        assert!(!error.aborted);

        let empty = transport(Arc::new(FakeRunner::new()));
        let error = empty.chat(&chat_call(false)).await.unwrap_err();
        assert!(error.message.contains("no conversation output"));
        assert!(!error.retryable);

        let mut stream = empty.chat_stream(&chat_call(true)).await.unwrap();
        let item = stream.next().await.unwrap();
        let error = item.unwrap_err();
        assert!(error.message.contains("no conversation output"));

        let head_error = transport(Arc::new(FakeRunner::with_events(vec![
            InvocationEvent::Head {
                value: json!({"status": 502, "message": "upstream busy"}),
            },
        ])));
        let error = head_error.chat(&chat_call(false)).await.unwrap_err();
        assert_eq!(error.status, Some(502));
        assert!(error.retryable);
        assert_eq!(error.message, "upstream busy");

        let stream_error = transport(Arc::new(FakeRunner::with_events(vec![
            InvocationEvent::Chunk {
                data: b"data: {\"error\":{\"message\":\"bad gateway\",\"retryable\":true,\"status\":502}}\n\n"
                    .to_vec(),
            },
        ])));
        let mut stream = stream_error.chat_stream(&chat_call(true)).await.unwrap();
        let event = stream.next().await.unwrap().unwrap();
        assert!(matches!(
            event,
            PluginStreamEvent::Error {
                status: Some(502),
                retryable: Some(true),
                ..
            }
        ));

        // Direct structured output remains normalized to the same result shape.
        let direct = transport(Arc::new(FakeRunner::with_result(Ok(json!({
            "id": "direct-1",
            "model": "plugin-upstream-model",
            "content": "direct",
            "finish_reason": "stop",
            "usage": {"prompt_tokens": 2, "completion_tokens": 3}
        })))));
        let result = direct.chat(&chat_call(false)).await.unwrap();
        assert_eq!(result.content.as_deref(), Some("direct"));
        assert_eq!(result.usage.prompt_tokens, 2);
    }

    #[tokio::test]
    async fn dropping_stream_or_chat_future_cancels_the_runtime_handle() {
        let runner = Arc::new(FakeRunner::with_events(vec![InvocationEvent::Chunk {
            data: b"data: {\"id\":\"chatcmpl-cancel\",\"model\":\"plugin-upstream-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"first\"},\"finish_reason\":null}]}\n\n".to_vec(),
        }]));
        runner.wait_for_cancel.store(true, Ordering::SeqCst);
        let runtime = Arc::new(transport(runner.clone()));
        let mut stream = runtime.chat_stream(&chat_call(true)).await.unwrap();
        let first = stream.next().await.unwrap();
        assert!(first.is_ok());
        drop(stream);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !runner.cancel_seen.load(Ordering::SeqCst) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(runner.cancel_seen.load(Ordering::SeqCst));

        let runner = Arc::new(FakeRunner::new());
        runner.wait_for_cancel.store(true, Ordering::SeqCst);
        let runtime = Arc::new(transport(runner.clone()));
        let call = chat_call(false);
        let handle = tokio::spawn(async move { runtime.chat(&call).await });
        let deadline = Instant::now() + Duration::from_secs(2);
        while !runner.started.load(Ordering::SeqCst) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(runner.started.load(Ordering::SeqCst));
        handle.abort();
        let _ = handle.await;
        let deadline = Instant::now() + Duration::from_secs(2);
        while !runner.cancel_seen.load(Ordering::SeqCst) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(runner.cancel_seen.load(Ordering::SeqCst));
    }
}
