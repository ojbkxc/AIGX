//! Injectable plugin routing transport and Bridge adapter.
//!
//! The gateway binds every outbound plugin attempt to an exact published route
//! snapshot: account, approved model, plugin identity/version and route version.
//! The default HTTP transport is only a loopback/isolated upstream client used
//! when an operator explicitly configures `AIGX_PLUGIN_ROUTE_UPSTREAM`; without
//! it publication and dispatch stay truthfully blocked (`runner_unavailable`).
use async_trait::async_trait;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

use super::{
    Bridge, BridgeContext, BridgeError, ChatChunk, ChatChunkStream, ChatDelta, ChatFormat,
    ChatMessage, ChatResponse, FinishReason, Role, ToolCall, ToolCallDelta, UsageStats,
};

/// Exact route snapshot bound into one outbound plugin attempt. Never contains
/// credentials; credential lookup stays on the server side of the transport.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginRouteBinding {
    pub public_model: String,
    pub model_id: String,
    pub account_id: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub target: String,
    pub catalog_revision: u16,
    pub route_version: u64,
    pub channel_id: String,
    pub channel_name: String,
    pub mode: PluginRouteMode,
    pub role: PluginRouteRole,
    pub priority: i64,
    pub weight: u32,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PluginRouteMode {
    #[default]
    Ordinary,
    SingleKey,
    UpstreamManaged,
}

impl PluginRouteMode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Ordinary => "ordinary",
            Self::SingleKey => "single_key",
            Self::UpstreamManaged => "upstream_managed",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PluginRouteRole {
    #[default]
    Primary,
    Backup,
}

impl PluginRouteRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Backup => "backup",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginValidationCall {
    pub account_id: String,
    pub plugin_id: String,
    pub plugin_version: String,
    pub target: String,
    pub model_ids: Vec<String>,
    pub catalog_revision: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginChatCall {
    pub binding: PluginRouteBinding,
    pub request: Value,
    pub stream: bool,
    pub request_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginUsage {
    #[serde(default)]
    pub prompt_tokens: u64,
    #[serde(default)]
    pub completion_tokens: u64,
    #[serde(default)]
    pub cached_prompt_tokens: u64,
    #[serde(default)]
    pub cache_creation_tokens: u64,
    #[serde(default)]
    pub cache_read_tokens: u64,
}

impl PluginUsage {
    fn into_stats(self) -> UsageStats {
        UsageStats {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            total_tokens: self
                .prompt_tokens
                .saturating_add(self.completion_tokens)
                .saturating_add(self.cache_creation_tokens)
                .saturating_add(self.cache_read_tokens),
            cached_prompt_tokens: self.cached_prompt_tokens,
            cache_creation_tokens: self.cache_creation_tokens,
            cache_read_tokens: self.cache_read_tokens,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginToolCall {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginChatResult {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub tool_calls: Vec<PluginToolCall>,
    #[serde(default)]
    pub finish_reason: Option<String>,
    #[serde(default)]
    pub usage: PluginUsage,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PluginToolCallDelta {
    #[serde(default)]
    pub index: usize,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub arguments: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum PluginStreamEvent {
    Head {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        model: Option<String>,
    },
    Delta {
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        reasoning: Option<String>,
        #[serde(default)]
        tool_calls: Option<Vec<PluginToolCallDelta>>,
    },
    Usage {
        usage: PluginUsage,
    },
    Finish {
        finish_reason: String,
    },
    Heartbeat,
    Terminated,
    Error {
        #[serde(default)]
        code: Option<String>,
        message: String,
        #[serde(default)]
        retryable: Option<bool>,
        #[serde(default)]
        status: Option<u16>,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct PluginTransportError {
    pub message: String,
    pub retryable: bool,
    pub pre_send: bool,
    pub status: Option<u16>,
    pub auth: bool,
    pub aborted: bool,
}

impl PluginTransportError {
    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            pre_send: true,
            status: None,
            auth: false,
            aborted: false,
        }
    }

    pub(crate) fn into_bridge_error(self) -> BridgeError {
        if self.aborted {
            return BridgeError::StreamAborted;
        }
        if self.auth {
            return BridgeError::AuthError(self.message);
        }
        if let Some(status) = self.status {
            return BridgeError::UpstreamStatus {
                status,
                message: self.message,
                parsed: None,
                wire: super::UpstreamWire::Unknown,
                retry_after: None,
            };
        }
        if self.pre_send && self.retryable {
            return BridgeError::ConnectBeforeSend(self.message);
        }
        if self.retryable {
            BridgeError::Transport(self.message)
        } else {
            BridgeError::UpstreamDecode(self.message)
        }
    }
}

pub(crate) type PluginEventStream =
    futures::stream::BoxStream<'static, Result<PluginStreamEvent, PluginTransportError>>;

#[async_trait]
pub(crate) trait PluginTransport: Send + Sync + 'static {
    /// Whether a real isolated runner/transport is available. Never inferred
    /// from an account or catalog draft.
    fn ready(&self) -> bool;

    async fn validate(&self, call: &PluginValidationCall) -> Result<(), PluginTransportError>;

    async fn chat(&self, call: &PluginChatCall) -> Result<PluginChatResult, PluginTransportError>;

    /// Only the local provider runtime can prove which stored credential generation it will use.
    fn supports_warmup(&self) -> bool {
        false
    }

    async fn warmup(
        &self,
        _call: &PluginChatCall,
        _tenant: &str,
        _account: &str,
        _generation: u64,
        _source: &str,
    ) -> Result<PluginChatResult, PluginTransportError> {
        Err(PluginTransportError::unavailable(
            "Pinned warmup is unavailable",
        ))
    }

    async fn chat_stream(
        &self,
        call: &PluginChatCall,
    ) -> Result<PluginEventStream, PluginTransportError>;
}

/// Default transport when no isolated plugin upstream is configured.
pub(crate) struct UnavailablePluginTransport;

#[async_trait]
impl PluginTransport for UnavailablePluginTransport {
    fn ready(&self) -> bool {
        false
    }

    async fn validate(&self, _call: &PluginValidationCall) -> Result<(), PluginTransportError> {
        Err(PluginTransportError::unavailable(
            "Plugin runner is not configured",
        ))
    }

    async fn chat(&self, _call: &PluginChatCall) -> Result<PluginChatResult, PluginTransportError> {
        Err(PluginTransportError::unavailable(
            "Plugin runner is not configured",
        ))
    }

    async fn chat_stream(
        &self,
        _call: &PluginChatCall,
    ) -> Result<PluginEventStream, PluginTransportError> {
        Err(PluginTransportError::unavailable(
            "Plugin runner is not configured",
        ))
    }
}

/// Isolated loopback HTTP transport. The request body is the pinned binding
/// plus normalized conversation; no account credential is ever sent here.
pub(crate) struct HttpPluginTransport {
    #[cfg(feature = "sqlite-kv")]
    store: std::sync::Arc<crate::storage::FileStore>,
    base_url: String,
    client: reqwest::Client,
    timeout: Duration,
}

impl HttpPluginTransport {
    pub(crate) fn new(
        base_url: impl Into<String>,
        client: reqwest::Client,
        #[cfg(feature = "sqlite-kv")] store: std::sync::Arc<crate::storage::FileStore>,
    ) -> Self {
        Self {
            #[cfg(feature = "sqlite-kv")]
            store,
            base_url: base_url.into().trim_end_matches('/').to_string(),
            client,
            timeout: super::stream_idle_deadline()
                .max(Duration::from_secs(30))
                .min(Duration::from_secs(300)),
        }
    }

    #[cfg(feature = "sqlite-kv")]
    async fn check_external_policy(&self, route: &str) -> Result<(), PluginTransportError> {
        let store = self.store.clone();
        let route = route.to_owned();
        match tokio::task::spawn_blocking(move || {
            crate::plugin_package::provider_accounts::rpm::enabled(&store, &route)
        })
        .await
        {
            Ok(Ok(false)) => Ok(()),
            _ => Err(PluginTransportError::unavailable(
                "external executor cannot attest provider account admission",
            )),
        }
    }

    fn error_from_response(status: u16, body: &[u8]) -> PluginTransportError {
        let parsed: Option<Value> = serde_json::from_slice(body).ok();
        let error = parsed.as_ref().and_then(|v| v.get("error"));
        let message = error
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| error.and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("Plugin transport returned HTTP {status}"));
        let retryable = error
            .and_then(|e| e.get("retryable"))
            .and_then(Value::as_bool)
            .unwrap_or(status == 408 || status == 429 || status >= 500);
        let auth = status == 401 || status == 403;
        let aborted = status == 499;
        PluginTransportError {
            message,
            retryable,
            pre_send: status == 503 || status == 429,
            status: Some(status),
            auth,
            aborted,
        }
    }

    async fn post(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<reqwest::Response, PluginTransportError> {
        let url = format!("{}{}", self.base_url, path);
        self.client
            .post(url)
            .timeout(self.timeout)
            .json(body)
            .send()
            .await
            .map_err(|error| PluginTransportError {
                message: format!("Plugin transport request failed: {error}"),
                retryable: true,
                pre_send: error.is_connect() || error.is_timeout(),
                status: None,
                auth: false,
                aborted: false,
            })
    }
}

#[async_trait]
impl PluginTransport for HttpPluginTransport {
    fn ready(&self) -> bool {
        !self.base_url.is_empty()
    }

    async fn validate(&self, call: &PluginValidationCall) -> Result<(), PluginTransportError> {
        let response = self
            .post(
                "/validate",
                &serde_json::to_value(call).unwrap_or(Value::Null),
            )
            .await?;
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(());
        }
        let body = super::read_body_capped(response, 64 * 1024).await;
        Err(Self::error_from_response(status, &body))
    }

    async fn chat(&self, call: &PluginChatCall) -> Result<PluginChatResult, PluginTransportError> {
        #[cfg(feature = "sqlite-kv")]
        self.check_external_policy(&call.binding.account_id).await?;
        let response = self
            .post("/chat", &serde_json::to_value(call).unwrap_or(Value::Null))
            .await?;
        let status = response.status().as_u16();
        let body = super::read_body_capped(response, 4 * 1024 * 1024).await;
        if !(200..300).contains(&status) {
            return Err(Self::error_from_response(status, &body));
        }
        serde_json::from_slice(&body).map_err(|error| PluginTransportError {
            message: format!("Invalid plugin chat response: {error}"),
            retryable: false,
            pre_send: false,
            status: None,
            auth: false,
            aborted: false,
        })
    }

    async fn chat_stream(
        &self,
        call: &PluginChatCall,
    ) -> Result<PluginEventStream, PluginTransportError> {
        #[cfg(feature = "sqlite-kv")]
        self.check_external_policy(&call.binding.account_id).await?;
        let response = self
            .post("/chat", &serde_json::to_value(call).unwrap_or(Value::Null))
            .await?;
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            let body = super::read_body_capped(response, 64 * 1024).await;
            return Err(Self::error_from_response(status, &body));
        }
        let bytes = response.bytes_stream();
        let stream = futures::stream::unfold(
            (bytes, Vec::<u8>::new(), 0usize, 0usize, false, false),
            |(mut bytes, mut buffer, mut start, mut scan, mut finished, mut aborted)| async move {
                loop {
                    if aborted {
                        return None;
                    }
                    if let Some(rel) = buffer[scan..].iter().position(|byte| *byte == b'\n') {
                        let pos = scan + rel;
                        let line = String::from_utf8_lossy(&buffer[start..pos]).into_owned();
                        start = pos + 1;
                        scan = start;
                        if start == buffer.len() {
                            buffer.clear();
                            start = 0;
                            scan = 0;
                        } else if start >= 16 * 1024 {
                            buffer.drain(..start);
                            start = 0;
                            scan = 0;
                        }
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let parsed =
                            serde_json::from_str::<PluginStreamEvent>(trimmed).map_err(|error| {
                                PluginTransportError {
                                    message: format!("Invalid plugin stream event: {error}"),
                                    retryable: false,
                                    pre_send: false,
                                    status: None,
                                    auth: false,
                                    aborted: true,
                                }
                            });
                        let event = match parsed {
                            Ok(event) => Ok(event),
                            Err(error) => {
                                aborted = true;
                                finished = true;
                                buffer.clear();
                                start = 0;
                                scan = 0;
                                Err(error)
                            }
                        };
                        return Some((event, (bytes, buffer, start, scan, finished, aborted)));
                    }
                    scan = buffer.len();
                    if finished {
                        let rest = String::from_utf8_lossy(&buffer[start..]).trim().to_string();
                        buffer.clear();
                        start = 0;
                        scan = 0;
                        if rest.is_empty() {
                            return None;
                        }
                        let event =
                            serde_json::from_str::<PluginStreamEvent>(&rest).map_err(|error| {
                                PluginTransportError {
                                    message: format!("Invalid plugin stream event: {error}"),
                                    retryable: false,
                                    pre_send: false,
                                    status: None,
                                    auth: false,
                                    aborted: true,
                                }
                            });
                        return Some((event, (bytes, buffer, start, scan, true, true)));
                    }
                    match bytes.next().await {
                        Some(Ok(chunk)) => {
                            buffer.extend_from_slice(&chunk);
                            if buffer.len() - start > crate::sse::MAX_EVENT_BYTES {
                                buffer.clear();
                                start = 0;
                                scan = 0;
                                return Some((
                                    Err(PluginTransportError {
                                        message: format!(
                                            "Plugin stream line exceeds {} bytes",
                                            crate::sse::MAX_EVENT_BYTES
                                        ),
                                        retryable: false,
                                        pre_send: false,
                                        status: None,
                                        auth: false,
                                        aborted: true,
                                    }),
                                    (bytes, buffer, start, scan, true, true),
                                ));
                            }
                        }
                        Some(Err(error)) => {
                            buffer.clear();
                            start = 0;
                            scan = 0;
                            return Some((
                                Err(PluginTransportError {
                                    message: format!("Plugin stream interrupted: {error}"),
                                    retryable: false,
                                    pre_send: false,
                                    status: None,
                                    auth: false,
                                    aborted: true,
                                }),
                                (bytes, buffer, start, scan, true, true),
                            ));
                        }
                        None => finished = true,
                    }
                }
            },
        );
        Ok(Box::pin(stream))
    }
}

fn chat_format_to_plugin_request(req: &ChatFormat, model: &str) -> Value {
    let messages: Vec<Value> = req
        .messages
        .iter()
        .map(|message| {
            let mut object = serde_json::Map::new();
            object.insert(
                "role".to_string(),
                Value::String(
                    match message.role {
                        Role::System => "system",
                        Role::User => "user",
                        Role::Assistant => "assistant",
                        Role::Tool => "tool",
                    }
                    .to_string(),
                ),
            );
            if let Some(content) = &message.content {
                object.insert("content".to_string(), Value::String(content.clone()));
            }
            if let Some(blocks) = &message.content_blocks {
                object.insert("content".to_string(), Value::Array(blocks.clone()));
            }
            if let Some(name) = &message.name {
                object.insert("name".to_string(), Value::String(name.clone()));
            }
            if let Some(tool_call_id) = &message.tool_call_id {
                object.insert(
                    "tool_call_id".to_string(),
                    Value::String(tool_call_id.clone()),
                );
            }
            if let Some(tool_calls) = &message.tool_calls {
                object.insert(
                    "tool_calls".to_string(),
                    Value::Array(
                        tool_calls
                            .iter()
                            .map(|call| {
                                json!({
                                    "id": call.id,
                                    "type": "function",
                                    "function": {
                                        "name": call.function_name,
                                        "arguments": call.arguments,
                                    }
                                })
                            })
                            .collect(),
                    ),
                );
            }
            if let Some(reasoning) = &message.reasoning {
                object.insert(
                    "reasoning_content".to_string(),
                    Value::String(reasoning.clone()),
                );
            }
            Value::Object(object)
        })
        .collect();
    let mut body = serde_json::Map::new();
    body.insert("model".to_string(), Value::String(model.to_string()));
    body.insert("messages".to_string(), Value::Array(messages));
    body.insert("stream".to_string(), Value::Bool(req.stream));
    if let Some(tools) = &req.tools {
        body.insert("tools".to_string(), Value::Array(tools.clone()));
    }
    if let Some(max_tokens) = req.max_tokens {
        body.insert("max_tokens".to_string(), json!(max_tokens));
    }
    if let Some(temperature) = req.temperature {
        body.insert("temperature".to_string(), json!(temperature));
    }
    if let Some(top_p) = req.top_p {
        body.insert("top_p".to_string(), json!(top_p));
    }
    if let Some(top_k) = req.top_k {
        body.insert("top_k".to_string(), json!(top_k));
    }
    if let Some(stop) = &req.stop {
        body.insert("stop".to_string(), json!(stop));
    }
    if let Some(tool_choice) = &req.tool_choice {
        body.insert("tool_choice".to_string(), tool_choice.clone());
    }
    if let Some(reasoning_effort) = &req.reasoning_effort {
        body.insert(
            "reasoning_effort".to_string(),
            Value::String(reasoning_effort.clone()),
        );
    }
    if let Some(web_search_options) = &req.web_search_options {
        body.insert("web_search_options".to_string(), web_search_options.clone());
    }
    if let Some(extra) = &req.extra {
        if let Some(extra) = extra.as_object() {
            for (key, value) in extra {
                body.entry(key.clone()).or_insert_with(|| value.clone());
            }
        }
    }
    Value::Object(body)
}

fn plugin_finish_reason(raw: Option<&str>, has_tools: bool) -> FinishReason {
    match raw {
        Some(value) if super::is_length_finish(value) => FinishReason::Length,
        Some("tool_calls") | Some("function_call") => FinishReason::ToolCalls,
        Some("content_filter") => FinishReason::ContentFilter,
        Some(_) => FinishReason::Stop,
        None if has_tools => FinishReason::ToolCalls,
        None => FinishReason::Stop,
    }
}

fn map_tool_call_delta(call: PluginToolCallDelta) -> ToolCallDelta {
    ToolCallDelta {
        index: call.index,
        id: call.id,
        function_name: call.name,
        arguments: call.arguments,
        signature: None,
    }
}

pub(crate) struct PluginBridge {
    receipt: super::logical_accounts::Receipt,
    transport: std::sync::Arc<dyn PluginTransport>,
    binding: PluginRouteBinding,
}

impl PluginBridge {
    pub(crate) fn new(
        transport: std::sync::Arc<dyn PluginTransport>,
        binding: PluginRouteBinding,
    ) -> Self {
        Self {
            transport,
            binding,
            receipt: Default::default(),
        }
    }

    fn call(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
        model: &str,
        stream: bool,
    ) -> PluginChatCall {
        let mut request = chat_format_to_plugin_request(req, model);
        if let Some(object) = request.as_object_mut() {
            object.insert("stream".to_string(), Value::Bool(stream));
            object.insert(
                "model".to_string(),
                Value::String(self.binding.model_id.clone()),
            );
        }
        PluginChatCall {
            binding: self.binding.clone(),
            request,
            stream,
            request_id: ctx.request_id.clone(),
        }
    }

    fn response_from_result(&self, result: PluginChatResult) -> ChatResponse {
        let tool_calls: Vec<ToolCall> = result
            .tool_calls
            .into_iter()
            .map(|call| ToolCall {
                id: call.id,
                function_name: call.name,
                arguments: call.arguments,
            })
            .collect();
        let has_tools = !tool_calls.is_empty();
        let finish = plugin_finish_reason(result.finish_reason.as_deref(), has_tools);
        let mut message = ChatMessage {
            role: Role::Assistant,
            content: result.content,
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: has_tools.then_some(tool_calls),
            reasoning: result.reasoning,
        };
        if message.content.is_none() && message.tool_calls.is_none() {
            message.content = Some(String::new());
        }
        ChatResponse {
            id: if result.id.is_empty() {
                format!("plugin-{}", self.binding.account_id)
            } else {
                result.id
            },
            model: if result.model.is_empty() {
                self.binding.public_model.clone()
            } else {
                result.model
            },
            message,
            finish_reason: finish,
            usage: result.usage.into_stats(),
        }
    }
}

#[async_trait]
impl Bridge for PluginBridge {
    fn native_winner_receipt(&self) -> Option<super::logical_accounts::Receipt> {
        Some(self.receipt.clone())
    }
    fn name(&self) -> &'static str {
        "plugin"
    }

    async fn chat(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let call = self.call(req, ctx, &self.binding.model_id, false);
        let result = self
            .receipt
            .scope(self.transport.chat(&call))
            .await
            .map_err(PluginTransportError::into_bridge_error)?;
        Ok(self.response_from_result(result))
    }

    async fn chat_stream(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        let call = self.call(req, ctx, &self.binding.model_id, true);
        let events = self
            .receipt
            .scope(self.transport.chat_stream(&call))
            .await
            .map_err(PluginTransportError::into_bridge_error)?;
        let default_id = format!("plugin-{}", self.binding.account_id);
        let default_model = self.binding.public_model.clone();
        let stream = futures::stream::unfold(
            (events, default_id, default_model, false, false),
            |(mut events, mut id, mut model, mut finished, mut completed)| async move {
                loop {
                    if finished {
                        return None;
                    }
                    match events.next().await {
                        None => {
                            finished = true;
                            if completed {
                                return None;
                            }
                            // A stream that ends without an explicit finish
                            // reason, [DONE] or terminal event is a truncation,
                            // never a successful empty/partial completion.
                            return Some((
                                Err(BridgeError::UpstreamDecode(
                                    "plugin stream ended before completion".into(),
                                )),
                                (events, id, model, finished, completed),
                            ));
                        }
                        Some(Err(error)) => {
                            finished = true;
                            return Some((
                                Err(error.into_bridge_error()),
                                (events, id, model, finished, completed),
                            ));
                        }
                        Some(Ok(event)) => match event {
                            PluginStreamEvent::Head {
                                id: next_id,
                                model: next_model,
                            } => {
                                if let Some(next_id) = next_id.filter(|value| !value.is_empty()) {
                                    id = next_id;
                                }
                                if let Some(next_model) =
                                    next_model.filter(|value| !value.is_empty())
                                {
                                    model = next_model;
                                }
                            }
                            // Heartbeat keeps the connection alive and is never
                            // allowed to become visible model content.
                            PluginStreamEvent::Heartbeat => {}
                            PluginStreamEvent::Terminated => {
                                return None;
                            }
                            PluginStreamEvent::Error {
                                code: _,
                                message,
                                retryable: _,
                                status,
                            } => {
                                finished = true;
                                let status = status
                                    .filter(|code| (400..600).contains(code))
                                    .unwrap_or(502);
                                let error = BridgeError::UpstreamStatus {
                                    status,
                                    message,
                                    parsed: None,
                                    wire: super::UpstreamWire::Unknown,
                                    retry_after: None,
                                };
                                return Some((
                                    Err(error),
                                    (events, id, model, finished, completed),
                                ));
                            }
                            PluginStreamEvent::Usage { usage } => {
                                let chunk = ChatChunk {
                                    id: id.clone(),
                                    model: model.clone(),
                                    delta: ChatDelta::default(),
                                    finish_reason: None,
                                    usage: Some(usage.into_stats()),
                                };
                                return Some((Ok(chunk), (events, id, model, finished, completed)));
                            }
                            PluginStreamEvent::Finish { finish_reason } => {
                                completed = true;
                                let chunk = ChatChunk {
                                    id: id.clone(),
                                    model: model.clone(),
                                    delta: ChatDelta::default(),
                                    finish_reason: Some(plugin_finish_reason(
                                        Some(&finish_reason),
                                        false,
                                    )),
                                    usage: None,
                                };
                                return Some((Ok(chunk), (events, id, model, finished, completed)));
                            }
                            PluginStreamEvent::Delta {
                                content,
                                reasoning,
                                tool_calls,
                            } => {
                                let tool_calls = tool_calls.map(|calls| {
                                    calls
                                        .into_iter()
                                        .map(map_tool_call_delta)
                                        .collect::<Vec<_>>()
                                });
                                let chunk = ChatChunk {
                                    id: id.clone(),
                                    model: model.clone(),
                                    delta: ChatDelta {
                                        content,
                                        reasoning,
                                        tool_calls,
                                    },
                                    finish_reason: None,
                                    usage: None,
                                };
                                return Some((Ok(chunk), (events, id, model, finished, completed)));
                            }
                        },
                    }
                }
            },
        );
        Ok(Box::pin(stream))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn binding() -> PluginRouteBinding {
        PluginRouteBinding {
            public_model: "plugin-public".into(),
            model_id: "plugin-upstream-model".into(),
            account_id: "00000000-0000-4000-8000-000000000001".into(),
            plugin_id: "fixture".into(),
            plugin_version: "1.0.0".into(),
            target: "wasm32-unknown-unknown".into(),
            catalog_revision: 2,
            route_version: 1,
            channel_id: "route-a".into(),
            channel_name: "Route A".into(),
            mode: PluginRouteMode::Ordinary,
            role: PluginRouteRole::Primary,
            priority: 10,
            weight: 1,
        }
    }

    struct ScriptedTransport {
        events: Mutex<Vec<PluginStreamEvent>>,
        calls: Mutex<Vec<PluginChatCall>>,
    }

    #[async_trait]
    impl PluginTransport for ScriptedTransport {
        fn ready(&self) -> bool {
            true
        }

        async fn validate(&self, _call: &PluginValidationCall) -> Result<(), PluginTransportError> {
            Ok(())
        }

        async fn chat(
            &self,
            call: &PluginChatCall,
        ) -> Result<PluginChatResult, PluginTransportError> {
            self.calls.lock().unwrap().push(call.clone());
            Ok(PluginChatResult {
                id: "resp-1".into(),
                model: "plugin-public".into(),
                content: Some("ok".into()),
                reasoning: None,
                tool_calls: Vec::new(),
                finish_reason: Some("stop".into()),
                usage: PluginUsage {
                    prompt_tokens: 3,
                    completion_tokens: 4,
                    ..Default::default()
                },
            })
        }

        async fn chat_stream(
            &self,
            call: &PluginChatCall,
        ) -> Result<PluginEventStream, PluginTransportError> {
            self.calls.lock().unwrap().push(call.clone());
            let events = self.events.lock().unwrap().clone();
            Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
        }
    }

    #[tokio::test]
    async fn bridge_binds_exact_identity_and_never_sends_credentials() {
        let transport = std::sync::Arc::new(ScriptedTransport {
            events: Mutex::new(Vec::new()),
            calls: Mutex::new(Vec::new()),
        });
        let bridge = PluginBridge::new(transport.clone(), binding());
        let req = ChatFormat {
            model: "plugin-public".into(),
            messages: vec![ChatMessage::user("hello")],
            tools: None,
            max_tokens: Some(32),
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let mut ctx = BridgeContext::new("req-plugin", "plugin-public");
        ctx.account_id = Some("unrelated".into());
        ctx.api_token = Some("must-not-leak".into());
        let response = bridge.chat(&req, &ctx).await.unwrap();
        assert_eq!(response.message.content_str(), "ok");
        let calls = transport.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        let call = &calls[0];
        assert_eq!(
            call.binding.account_id,
            "00000000-0000-4000-8000-000000000001"
        );
        assert_eq!(call.binding.model_id, "plugin-upstream-model");
        assert_eq!(call.binding.plugin_id, "fixture");
        assert_eq!(call.binding.plugin_version, "1.0.0");
        assert_eq!(call.binding.route_version, 1);
        assert_eq!(call.request["model"], "plugin-upstream-model");
        assert_eq!(call.request["messages"][0]["content"], "hello");
        let serialized = serde_json::to_string(call).unwrap();
        assert!(!serialized.contains("must-not-leak"));
        assert!(!serialized.contains("unrelated"));
    }

    #[tokio::test]
    async fn heartbeat_is_never_visible_content_and_midstream_error_is_reported() {
        let transport = std::sync::Arc::new(ScriptedTransport {
            events: Mutex::new(vec![
                PluginStreamEvent::Head {
                    id: Some("stream-1".into()),
                    model: Some("plugin-public".into()),
                },
                PluginStreamEvent::Heartbeat,
                PluginStreamEvent::Delta {
                    content: Some("visible".into()),
                    reasoning: None,
                    tool_calls: None,
                },
                PluginStreamEvent::Heartbeat,
                PluginStreamEvent::Error {
                    code: Some("stream_failed".into()),
                    message: "upstream interrupted".into(),
                    retryable: Some(false),
                    status: Some(502),
                },
            ]),
            calls: Mutex::new(Vec::new()),
        });
        let bridge = PluginBridge::new(transport, binding());
        let req = ChatFormat {
            model: "plugin-public".into(),
            messages: vec![ChatMessage::user("hello")],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext::new("req-stream", "plugin-public");
        let mut stream = bridge.chat_stream(&req, &ctx).await.unwrap();
        let first = stream.next().await.unwrap().unwrap();
        assert_eq!(first.delta.content.as_deref(), Some("visible"));
        assert_eq!(first.id, "stream-1");
        let second = stream.next().await.unwrap();
        assert!(matches!(
            second,
            Err(BridgeError::UpstreamStatus { status: 502, .. })
        ));
        assert!(stream.next().await.is_none());
    }

    #[tokio::test]
    async fn tool_call_starts_response_and_heartbeat_before_it_is_metadata_only() {
        let transport = std::sync::Arc::new(ScriptedTransport {
            events: Mutex::new(vec![
                PluginStreamEvent::Heartbeat,
                PluginStreamEvent::Delta {
                    content: None,
                    reasoning: None,
                    tool_calls: Some(vec![PluginToolCallDelta {
                        index: 0,
                        id: Some("call-1".into()),
                        name: Some("lookup".into()),
                        arguments: Some("{}".into()),
                    }]),
                },
                PluginStreamEvent::Terminated,
            ]),
            calls: Mutex::new(Vec::new()),
        });
        let bridge = PluginBridge::new(transport, binding());
        let req = ChatFormat {
            model: "plugin-public".into(),
            messages: vec![ChatMessage::user("hello")],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext::new("req-tool", "plugin-public");
        let mut stream = bridge.chat_stream(&req, &ctx).await.unwrap();
        let first = stream.next().await.unwrap().unwrap();
        assert!(first.starts_response());
        assert_eq!(first.delta.content, None);
        assert_eq!(
            first.delta.tool_calls.as_ref().unwrap()[0]
                .function_name
                .as_deref(),
            Some("lookup")
        );
        assert!(stream.next().await.is_none());
    }

    #[tokio::test]
    async fn stream_without_completion_marker_is_reported_as_truncated() {
        let transport = std::sync::Arc::new(ScriptedTransport {
            events: Mutex::new(vec![
                PluginStreamEvent::Head {
                    id: Some("stream-truncated".into()),
                    model: Some("plugin-public".into()),
                },
                PluginStreamEvent::Delta {
                    content: Some("partial".into()),
                    reasoning: None,
                    tool_calls: None,
                },
                PluginStreamEvent::Usage {
                    usage: PluginUsage {
                        prompt_tokens: 5,
                        completion_tokens: 7,
                        ..Default::default()
                    },
                },
            ]),
            calls: Mutex::new(Vec::new()),
        });
        let bridge = PluginBridge::new(transport, binding());
        let req = ChatFormat {
            model: "plugin-public".into(),
            messages: vec![ChatMessage::user("hello")],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext::new("req-truncated", "plugin-public");
        let mut stream = bridge.chat_stream(&req, &ctx).await.unwrap();
        let first = stream.next().await.unwrap().unwrap();
        assert_eq!(first.delta.content.as_deref(), Some("partial"));
        let usage = stream.next().await.unwrap().unwrap();
        assert!(usage.usage.is_some());
        let error = stream.next().await.unwrap().unwrap_err();
        assert!(matches!(error, BridgeError::UpstreamDecode(_)));
        assert!(stream.next().await.is_none());
    }

    #[tokio::test]
    async fn finish_marker_completes_stream_even_when_transport_ends_cleanly() {
        let transport = std::sync::Arc::new(ScriptedTransport {
            events: Mutex::new(vec![
                PluginStreamEvent::Delta {
                    content: Some("complete".into()),
                    reasoning: None,
                    tool_calls: None,
                },
                PluginStreamEvent::Finish {
                    finish_reason: "stop".into(),
                },
            ]),
            calls: Mutex::new(Vec::new()),
        });
        let bridge = PluginBridge::new(transport, binding());
        let req = ChatFormat {
            model: "plugin-public".into(),
            messages: vec![ChatMessage::user("hello")],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let ctx = BridgeContext::new("req-complete", "plugin-public");
        let mut stream = bridge.chat_stream(&req, &ctx).await.unwrap();
        let first = stream.next().await.unwrap().unwrap();
        assert_eq!(first.delta.content.as_deref(), Some("complete"));
        let second = stream.next().await.unwrap().unwrap();
        assert!(matches!(second.finish_reason, Some(FinishReason::Stop)));
        assert!(stream.next().await.is_none());
    }
}
