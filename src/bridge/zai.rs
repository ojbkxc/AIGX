//! 智谱 AI（Z.AI）Bridge — 对接智谱 AI Anthropic 兼容 API。
//!
//! 参照 burncloud `crates/router/src/adaptor/zai.rs` 的协议适配 + AIGX
//! `bridge::anthropic` 的 Bridge trait 实现模式：
//! - 鉴权头：`Authorization: Bearer <key>`（与 Anthropic 的 `x-api-key` 不同）
//! - 端点：`{base_url}/messages`（Anthropic 兼容形状）
//! - 请求体：`{model, messages, max_tokens, system?, temperature?, stream?}`
//! - `system` 提升为顶层字段，不混入 messages
//! - `max_tokens` 必填，缺失时兜底 4096
//! - 响应：`{content: [{type: "text", text: "..."}], usage: {input_tokens, output_tokens}}`
//! - 流式：Anthropic 风格 SSE（`event: content_block_delta` + `data: {...}`）
//!
//! 与 `AnthropicBridge` 的区别：智谱 AI 用 Bearer 鉴权而非 `x-api-key`，
//! 不需要 `anthropic-version` 头。协议形状与 Anthropic 兼容，
//! 但鉴权方式不同，故独立实现。

use async_trait::async_trait;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;

use super::{
    capture_upstream_error_http, is_length_finish, Bridge, BridgeContext, BridgeError, ChatChunk,
    ChatChunkStream, ChatDelta, ChatFormat, ChatMessage, ChatResponse, FinishReason, Role,
    UpstreamErrorView, UpstreamWire, UsageStats,
};

/// 智谱 AI 默认 base_url（Anthropic 兼容端点）。
const DEFAULT_ZAI_BASE_URL: &str = "https://api.z.ai/api/v2";

/// 智谱 AI 原生上游 Bridge。
///
/// 持有上游 base_url 与 api_key，将归一化 `ChatFormat` 转为智谱 AI
/// `/messages` 请求体（Anthropic 兼容形状），执行 HTTP 调用并解析响应。
pub struct ZaiBridge {
    base_url: String,
    api_key: String,
    client: reqwest::Client,
    /// 渠道级上游特判（urlSuffix / 静态头 / anthropicToolType）
    quirks: crate::channel::ChannelQuirks,
}

impl ZaiBridge {
    /// 构造 Bridge，复用外部传入的 `reqwest::Client`（应来自 AppState.http_client）。
    pub fn with_client(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        client: reqwest::Client,
    ) -> Self {
        let url = base_url.into();
        let base_url = if url.trim().is_empty() {
            DEFAULT_ZAI_BASE_URL.to_string()
        } else {
            url.trim_end_matches('/').to_string()
        };
        Self {
            base_url,
            api_key: api_key.into(),
            client,
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    /// 挂上渠道级特判。
    pub fn with_quirks(mut self, quirks: crate::channel::ChannelQuirks) -> Self {
        self.quirks = quirks;
        self
    }

    /// 消息端点：`{base_url}/messages`
    fn messages_url(&self) -> String {
        self.quirks
            .append_suffix(&format!("{}/messages", self.base_url.trim_end_matches('/')))
    }

    /// 构建带鉴权头的 POST 请求（`Authorization: Bearer`）。
    ///
    /// 与 AnthropicBridge 不同：智谱 AI 用 Bearer 而非 `x-api-key`，
    /// 不需要 `anthropic-version` 头。
    fn post(&self, url: &str, body: &Value) -> reqwest::RequestBuilder {
        let mut req = self.client.post(url).json(body);
        if !self.api_key.is_empty() {
            req = req.header("authorization", format!("Bearer {}", self.api_key));
        }
        self.quirks.apply_headers(req)
    }

    /// 将归一化 `ChatFormat` 转为智谱 AI `/messages` 请求体。
    ///
    /// 参照 burncloud `ZaiAdaptor::convert_request`：
    /// - `system` 消息提升为顶层 `system` 字段
    /// - 其他消息保留 `role` + `content`（不转 content blocks）
    /// - `max_tokens` 必填，缺失兜底 4096
    /// - `temperature` 可选
    /// - `stream` 标志透传
    fn build_body(&self, req: &ChatFormat, stream: bool, model: &str) -> Value {
        let mut system_parts: Vec<String> = Vec::new();
        let mut messages: Vec<Value> = Vec::new();

        for m in &req.messages {
            match m.role {
                Role::System => {
                    system_parts.push(m.content_str().to_string());
                }
                Role::User | Role::Assistant | Role::Tool => {
                    let role = match m.role {
                        Role::User => "user",
                        Role::Assistant => "assistant",
                        Role::Tool => "user",
                        _ => "user",
                    };
                    let content = m.content_str().to_string();
                    let mut msg = serde_json::json!({
                        "role": role,
                        "content": content,
                    });
                    // 工具调用回放（assistant 消息携带 tool_calls）
                    if let Some(tool_calls) = &m.tool_calls {
                        let content_blocks: Vec<Value> = tool_calls
                            .iter()
                            .map(|tc| {
                                serde_json::json!({
                                    "type": "tool_use",
                                    "id": tc.id,
                                    "name": tc.function_name,
                                    "input": serde_json::from_str::<Value>(&tc.arguments)
                                        .unwrap_or(Value::Null),
                                })
                            })
                            .collect();
                        msg["content"] = Value::Array(content_blocks);
                    }
                    // tool 结果消息
                    if matches!(m.role, Role::Tool) {
                        let tool_use_id = m.tool_call_id.as_deref().unwrap_or("");
                        msg = serde_json::json!({
                            "role": "user",
                            "content": [{
                                "type": "tool_result",
                                "tool_use_id": tool_use_id,
                                "content": content,
                            }]
                        });
                    }
                    messages.push(msg);
                }
            }
        }

        let mut body = serde_json::json!({
            "model": model,
            "messages": messages,
            // 智谱 AI 要求 max_tokens 必填；缺失兜底 4096
            "max_tokens": req.max_tokens.unwrap_or(4096),
            "stream": stream,
        });

        // 系统提示
        if !system_parts.is_empty() {
            body["system"] = Value::String(system_parts.join("\n\n"));
        }

        if let Some(t) = req.temperature {
            body["temperature"] = serde_json::json!(t);
        }
        if let Some(p) = req.top_p {
            body["top_p"] = serde_json::json!(p);
        }
        if let Some(k) = req.top_k {
            body["top_k"] = serde_json::json!(k);
        }
        if let Some(stop) = &req.stop {
            body["stop_sequences"] = serde_json::json!(stop);
        }

        // 透传额外字段
        if let Some(extra) = &req.extra {
            if let Some(obj) = extra.as_object() {
                for (k, v) in obj {
                    body[k] = v.clone();
                }
            }
        }

        body
    }
}

impl ZaiBridge {
    /// chat 的实际实现；`model` 为上游模型名（failover 可覆盖），消息体按引用共享。
    async fn chat_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let body = self.build_body(req, false, model);
        let resp = crate::debug_traffic::traced(self.post(&self.messages_url(), &body), ctx)
            .send()
            .await
            .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::Anthropic,
                parse_zai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        parse_response(&json, model)
    }

    /// chat_stream 的实际实现；语义同 [`ZaiBridge::chat_impl`]。
    async fn chat_stream_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        let body = self.build_body(req, true, model);
        // 流式请求放宽总超时（共享 client 的 300s 是累计上限，会掐断长流）；
        // 响应头等待与 body 空闲分别由 `send_stream_request` /
        // `idle_timeout_stream` 约束。
        let resp = crate::bridge::send_stream_request(crate::debug_traffic::traced(
            self.post(&self.messages_url(), &body)
                .timeout(crate::bridge::stream_request_timeout()),
            ctx,
        ))
        .await?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::Anthropic,
                parse_zai_error,
            )
            .await);
        }

        let id = format!("zai_{}", uuid::Uuid::new_v4());
        let model = model.to_string();
        let byte_stream = resp.bytes_stream();

        // 参照 anthropic.rs 的 unfold 模式
        let stream = futures::stream::unfold(
            (
                byte_stream,
                crate::sse::SseDecoder::new(),
                StreamState {
                    id: id.clone(),
                    model: model.clone(),
                    ..Default::default()
                },
                id,
                model,
                VecDeque::<std::result::Result<ChatChunk, BridgeError>>::new(),
                Vec::<crate::sse::SseEvent>::new(),
                false,
            ),
            |(
                mut byte_stream,
                mut decoder,
                mut state,
                id,
                model,
                mut pending,
                mut events,
                mut ended,
            )| async move {
                use futures::StreamExt;
                loop {
                    // 优先吐出上一批积压的 chunk。用 VecDeque 从头部弹出：
                    // 单批解析出 N 帧时 `Vec::remove(0)` 每次都 O(N) 搬移，整批
                    // 吐出是 O(N²)；pop_front 是 O(1)。吐出顺序与积压顺序一致。
                    if let Some(first) = pending.pop_front() {
                        return Some((
                            first,
                            (
                                byte_stream,
                                decoder,
                                state,
                                id,
                                model,
                                pending,
                                events,
                                ended,
                            ),
                        ));
                    }
                    if ended {
                        return None;
                    }
                    match byte_stream.next().await {
                        Some(Ok(bytes)) => {
                            events.clear();
                            decoder.feed_into(bytes.as_ref(), &mut events);
                            for ev in events.drain(..) {
                                match ev {
                                    crate::sse::SseEvent::Data(payload) => {
                                        if let Some(chunk) =
                                            parse_stream_event(&payload, &id, &model, &mut state)
                                        {
                                            match chunk {
                                                Ok(c) => pending.push_back(Ok(c)),
                                                Err(e) => pending.push_back(Err(e)),
                                            }
                                        }
                                    }
                                    crate::sse::SseEvent::Done => {
                                        // 流结束
                                        if !state.sent_finish {
                                            pending.push_back(Ok(ChatChunk {
                                                id: state.id.clone(),
                                                model: state.model.clone(),
                                                delta: ChatDelta::default(),
                                                finish_reason: Some(FinishReason::Stop),
                                                usage: None,
                                            }));
                                        }
                                    }
                                    crate::sse::SseEvent::Error(msg) => {
                                        ended = true;
                                        pending.push_back(Err(BridgeError::UpstreamDecode(msg)));
                                        break;
                                    }
                                }
                            }
                        }
                        Some(Err(e)) => {
                            ended = true;
                            pending.push_back(Err(BridgeError::Transport(e.to_string())));
                        }
                        None => {
                            return None;
                        }
                    }
                }
            },
        );

        Ok(Box::pin(stream))
    }
}

#[async_trait]
impl Bridge for ZaiBridge {
    fn name(&self) -> &'static str {
        "zai"
    }

    async fn chat(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        self.chat_impl(req, &req.model, ctx).await
    }

    async fn chat_with_model(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        self.chat_impl(req, model, ctx).await
    }
    async fn chat_stream(
        &self,
        req: &ChatFormat,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        self.chat_stream_impl(req, &req.model, ctx).await
    }

    async fn chat_stream_with_model(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        self.chat_stream_impl(req, model, ctx).await
    }
}

/// 流式状态：跨事件携带 id / model / usage 计数
#[derive(Clone, Default)]
struct StreamState {
    id: String,
    model: String,
    input_tokens: u64,
    sent_finish: bool,
}

/// 智谱 AI stop_reason → 内部 FinishReason
///
/// 与 Anthropic 兼容：`end_turn`/`stop_sequence` → stop，
/// `max_tokens` → length，`tool_use` → tool_calls。
fn parse_stop_reason(s: &str) -> FinishReason {
    if is_length_finish(s) {
        return FinishReason::Length;
    }
    match s {
        "end_turn" | "stop_sequence" => FinishReason::Stop,
        "tool_use" => FinishReason::ToolCalls,
        _ => FinishReason::Stop,
    }
}

/// 解析智谱 AI 非流式响应为 `ChatResponse`。
///
/// 参照 burncloud `ZaiAdaptor::convert_response`：
/// - `content` 数组中 `type: "text"` 块的 `text` 拼接为 message.content
/// - `stop_reason` → FinishReason
/// - `usage: {input_tokens, output_tokens}` → UsageStats
fn parse_response(json: &Value, fallback_model: &str) -> Result<ChatResponse, BridgeError> {
    // 200 成功体形状校验（P1-2）：Zai 与 Anthropic 同形，`content` 必为数组。
    if json.get("content").and_then(|c| c.as_array()).is_none() {
        return Err(BridgeError::UpstreamDecode(
            "zai upstream returned a 200 body without a 'content' array".into(),
        ));
    }
    // 拼接所有 text 块
    let text = json
        .get("content")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|b| {
                    if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                        b.get("text").and_then(|t| t.as_str()).map(String::from)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();

    // 工具调用
    let tool_calls = json
        .get("content")
        .and_then(|c| c.as_array())
        .and_then(|arr| {
            let calls: Vec<super::ToolCall> = arr
                .iter()
                .filter_map(|b| {
                    if b.get("type").and_then(|t| t.as_str()) != Some("tool_use") {
                        return None;
                    }
                    Some(super::ToolCall {
                        id: b
                            .get("id")
                            .and_then(|i| i.as_str())
                            .unwrap_or("")
                            .to_string(),
                        function_name: b
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or("")
                            .to_string(),
                        arguments: b
                            .get("input")
                            .map(|i| match i {
                                Value::Null => "{}".to_string(),
                                other => serde_json::to_string(other)
                                    .unwrap_or_else(|_| "{}".to_string()),
                            })
                            .unwrap_or_else(|| "{}".to_string()),
                    })
                })
                .collect();
            if calls.is_empty() {
                None
            } else {
                Some(calls)
            }
        })
        .map(|calls: Vec<super::ToolCall>| {
            calls
                .into_iter()
                .map(|mut tc| {
                    tc.arguments = super::tool_repair::repair_tool_arguments(&tc.arguments);
                    tc
                })
                .collect()
        });

    let mut msg = ChatMessage::assistant(text);
    msg.tool_calls = tool_calls;

    let finish_reason = json
        .get("stop_reason")
        .and_then(|s| s.as_str())
        .map(parse_stop_reason)
        .unwrap_or(FinishReason::Stop);

    let usage = parse_usage(json);

    Ok(ChatResponse {
        id: json
            .get("id")
            .and_then(|i| i.as_str())
            .unwrap_or("zai")
            .to_string(),
        model: json
            .get("model")
            .and_then(|m| m.as_str())
            .unwrap_or(fallback_model)
            .to_string(),
        message: msg,
        finish_reason,
        usage,
    })
}

/// 从智谱 AI 响应解析 usage
///
/// 智谱 AI 用 Anthropic 形状：`{input_tokens, output_tokens}`。
fn parse_usage(json: &Value) -> UsageStats {
    let u = json.get("usage");
    let prompt = u
        .and_then(|u| u.get("input_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let completion = u
        .and_then(|u| u.get("output_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        cached_prompt_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
    }
}

/// 解析智谱 AI 错误响应：`{type: "error", error: {type, message}}`
///
/// 与 Anthropic 错误形状一致。
fn parse_zai_error(body: &[u8]) -> Option<UpstreamErrorView> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let err = v.get("error")?;
    Some(UpstreamErrorView {
        kind: err.get("type").and_then(|t| t.as_str()).map(String::from),
        message: err
            .get("message")
            .and_then(|m| m.as_str())
            .map(String::from),
        code: None,
        param: None,
    })
}

/// 解析单条智谱 AI SSE 事件 JSON 为 0 或 1 个 `ChatChunk`。
///
/// 参照 burncloud `ZaiAdaptor::convert_stream_chunk`：
/// - `content_block_delta` + `delta.text_delta.text` → delta.content
/// - `content_block_delta` + `delta.input_json_delta` → tool_calls 增量
/// - `message_delta` + `delta.stop_reason` → finish_reason
/// - `message_stop` → finish_reason=Stop
/// - `message_start` → 捕获 input_tokens
fn parse_stream_event(
    payload: &str,
    id: &str,
    model: &str,
    state: &mut StreamState,
) -> Option<std::result::Result<ChatChunk, BridgeError>> {
    let v: Value = match serde_json::from_str(payload) {
        Ok(v) => v,
        Err(e) => {
            return Some(Err(BridgeError::UpstreamDecode(format!(
                "failed to parse ZAI SSE event: {e}"
            ))));
        }
    };

    let event_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

    // message_start：捕获 input_tokens
    if event_type == "message_start" {
        if let Some(message) = v.get("message") {
            state.id = message
                .get("id")
                .and_then(|i| i.as_str())
                .unwrap_or(id)
                .to_string();
            state.model = message
                .get("model")
                .and_then(|m| m.as_str())
                .unwrap_or(model)
                .to_string();
            if let Some(usage) = message.get("usage") {
                state.input_tokens = usage
                    .get("input_tokens")
                    .and_then(|t| t.as_u64())
                    .unwrap_or(0);
            }
        }
        return None;
    }

    // message_delta：产出 finish_reason + usage
    if event_type == "message_delta" {
        let finish = v
            .get("delta")
            .and_then(|d| d.get("stop_reason"))
            .and_then(|s| s.as_str())
            .map(parse_stop_reason);
        let completion = v
            .get("usage")
            .and_then(|u| u.get("output_tokens"))
            .and_then(|t| t.as_u64());
        let usage = completion.map(|c| UsageStats {
            prompt_tokens: state.input_tokens,
            completion_tokens: c,
            total_tokens: state.input_tokens + c,
            cached_prompt_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
        });
        if finish.is_none() && usage.is_none() {
            return None;
        }
        if finish.is_some() {
            state.sent_finish = true;
        }
        return Some(Ok(ChatChunk {
            id: state.id.clone(),
            model: state.model.clone(),
            delta: ChatDelta::default(),
            finish_reason: finish,
            usage,
        }));
    }

    // message_stop：流结束
    if event_type == "message_stop" {
        if !state.sent_finish {
            state.sent_finish = true;
            return Some(Ok(ChatChunk {
                id: state.id.clone(),
                model: state.model.clone(),
                delta: ChatDelta::default(),
                finish_reason: Some(FinishReason::Stop),
                usage: None,
            }));
        }
        return None;
    }

    // 流内 error 帧
    if event_type == "error" {
        let err = v.get("error").cloned().unwrap_or(Value::Null);
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("upstream reported a stream error")
            .to_string();
        // P2-9：按 error.type 推导状态（限流/过载不再统一记 502）。
        let err_type = err.get("type").and_then(|t| t.as_str());
        let status = match err_type {
            Some("rate_limit_error") => 429,
            Some("overloaded_error") => 503,
            Some("authentication_error") => 401,
            Some("permission_error") => 403,
            Some("not_found_error") => 404,
            Some("invalid_request_error") => 400,
            _ => 502,
        };
        return Some(Err(BridgeError::UpstreamStatus {
            status,
            message: message.clone(),
            parsed: Some(Box::new(super::UpstreamErrorView {
                kind: err_type.map(String::from),
                message: Some(message),
                code: err.get("code").and_then(|c| c.as_str()).map(String::from),
                param: None,
            })),
            wire: UpstreamWire::Anthropic,
            retry_after: None,
        }));
    }

    // content_block_delta：文本增量或工具调用增量
    if event_type == "content_block_delta" {
        if let Some(delta) = v.get("delta") {
            match delta.get("type").and_then(|t| t.as_str()) {
                Some("text_delta") => {
                    if let Some(text) = delta.get("text").and_then(|t| t.as_str()) {
                        return Some(Ok(ChatChunk {
                            id: state.id.clone(),
                            model: state.model.clone(),
                            delta: ChatDelta {
                                content: Some(text.to_string()),
                                tool_calls: None,
                                reasoning: None,
                            },
                            finish_reason: None,
                            usage: None,
                        }));
                    }
                }
                Some("input_json_delta") => {
                    // tool_use 参数增量
                    if let Some(pj) = delta.get("partial_json").and_then(|p| p.as_str()) {
                        let block_index =
                            v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                        return Some(Ok(ChatChunk {
                            id: state.id.clone(),
                            model: state.model.clone(),
                            delta: ChatDelta {
                                content: None,
                                tool_calls: Some(vec![super::ToolCallDelta {
                                    index: block_index,
                                    id: None,
                                    function_name: None,
                                    arguments: Some(pj.to_string()),
                                    signature: None,
                                }]),
                                reasoning: None,
                            },
                            finish_reason: None,
                            usage: None,
                        }));
                    }
                }
                _ => {}
            }
        }
    }

    // content_block_start（tool_use）：开启工具调用
    if event_type == "content_block_start" {
        if let Some(block) = v.get("content_block") {
            if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                let block_index = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                let id = block.get("id").and_then(|i| i.as_str()).map(String::from);
                let name = block.get("name").and_then(|n| n.as_str()).map(String::from);
                return Some(Ok(ChatChunk {
                    id: state.id.clone(),
                    model: state.model.clone(),
                    delta: ChatDelta {
                        content: None,
                        tool_calls: Some(vec![super::ToolCallDelta {
                            index: block_index,
                            id,
                            function_name: name,
                            arguments: None,
                            signature: None,
                        }]),
                        reasoning: None,
                    },
                    finish_reason: None,
                    usage: None,
                }));
            }
        }
    }

    None
}

/// 带渠道级特判的构造（Z.ai Coding 预置卡用）。
pub fn make_bridge_with_quirks(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    quirks: crate::channel::ChannelQuirks,
) -> Arc<dyn Bridge> {
    Arc::new(ZaiBridge::with_client(base_url, api_key, client.clone()).with_quirks(quirks))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_body_separates_system_and_messages() {
        let req = ChatFormat {
            model: "glm-5".to_string(),
            messages: vec![
                ChatMessage {
                    role: Role::System,
                    content: Some("Be helpful".to_string()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
                ChatMessage {
                    role: Role::User,
                    content: Some("Hello".to_string()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
            ],
            tools: None,
            max_tokens: Some(100),
            temperature: Some(0.7),
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };

        let bridge = ZaiBridge::with_client("", "test-key", crate::test_http_client());
        let body = bridge.build_body(&req, false, &req.model);

        assert_eq!(body["model"], "glm-5");
        assert_eq!(body["system"], "Be helpful");
        assert_eq!(body["max_tokens"], 100);
        assert_eq!(body["temperature"], 0.7);
        let messages = body["messages"]
            .as_array()
            .expect("messages should be array");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], "Hello");
    }

    #[test]
    fn build_body_defaults_max_tokens_to_4096() {
        let req = ChatFormat {
            model: "glm-5".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("Hi".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: None,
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

        let bridge = ZaiBridge::with_client("", "key", crate::test_http_client());
        let body = bridge.build_body(&req, false, &req.model);
        assert_eq!(body["max_tokens"], 4096);
    }

    #[test]
    fn build_body_includes_stream_flag() {
        let req = ChatFormat {
            model: "glm-5".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("Hi".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: Some(100),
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

        let bridge = ZaiBridge::with_client("", "key", crate::test_http_client());
        let body = bridge.build_body(&req, true, &req.model);
        assert_eq!(body["stream"], true);
    }

    #[test]
    fn parse_response_extracts_text_and_usage() {
        let zai_resp = json!({
            "id": "msg_123",
            "type": "message",
            "role": "assistant",
            "model": "glm-5",
            "content": [{
                "type": "text",
                "text": "Hello! How can I help you today?"
            }],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 7,
                "output_tokens": 10
            }
        });

        let resp = parse_response(&zai_resp, "glm-5").expect("合法 200 体必须解析成功");
        assert_eq!(
            resp.message.content.as_deref(),
            Some("Hello! How can I help you today?")
        );
        assert_eq!(resp.model, "glm-5");
        assert_eq!(resp.finish_reason, FinishReason::Stop);
        assert_eq!(resp.usage.prompt_tokens, 7);
        assert_eq!(resp.usage.completion_tokens, 10);
        assert_eq!(resp.usage.total_tokens, 17);

        // P1-2：无 content 数组（错误体混进 200）必须 UpstreamDecode，
        // 不能吞成空助手消息成功。
        match parse_response(&json!({"type":"error","error":{"message":"boom"}}), "glm-5") {
            Err(BridgeError::UpstreamDecode(msg)) => assert!(msg.contains("content"), "{msg}"),
            other => panic!("无 content 必须 UpstreamDecode，实际：{:?}", other.err()),
        }
        // 反向对照：空 content 数组是合法空完成
        assert!(parse_response(&json!({"content":[],"stop_reason":"end_turn"}), "glm-5").is_ok());
    }

    #[test]
    fn parse_stop_reason_maps_anthropic_codes() {
        assert_eq!(parse_stop_reason("end_turn"), FinishReason::Stop);
        assert_eq!(parse_stop_reason("stop_sequence"), FinishReason::Stop);
        assert_eq!(parse_stop_reason("max_tokens"), FinishReason::Length);
        assert_eq!(parse_stop_reason("tool_use"), FinishReason::ToolCalls);
        assert_eq!(parse_stop_reason("other"), FinishReason::Stop);
    }

    #[test]
    fn parse_zai_error_extracts_fields() {
        let err_body = br#"{"type":"error","error":{"type":"invalid_request_error","message":"Invalid model"}}"#;
        let view = parse_zai_error(err_body).expect("should parse");
        assert_eq!(view.kind.as_deref(), Some("invalid_request_error"));
        assert_eq!(view.message.as_deref(), Some("Invalid model"));
    }

    #[test]
    fn parse_stream_event_text_delta() {
        let payload = r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}"#;
        let mut state = StreamState {
            id: "test".to_string(),
            model: "glm-5".to_string(),
            input_tokens: 0,
            sent_finish: false,
        };
        let chunk = parse_stream_event(payload, "test", "glm-5", &mut state)
            .expect("should parse")
            .expect("should be ok");
        assert_eq!(chunk.delta.content.as_deref(), Some("Hello"));
        assert!(chunk.finish_reason.is_none());
    }

    #[test]
    fn parse_stream_event_message_delta_with_finish_and_usage() {
        let payload = r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}"#;
        let mut state = StreamState {
            id: "test".to_string(),
            model: "glm-5".to_string(),
            input_tokens: 5,
            sent_finish: false,
        };
        let chunk = parse_stream_event(payload, "test", "glm-5", &mut state)
            .expect("should parse")
            .expect("should be ok");
        assert_eq!(chunk.finish_reason, Some(FinishReason::Stop));
        assert_eq!(chunk.usage.as_ref().unwrap().prompt_tokens, 5);
        assert_eq!(chunk.usage.as_ref().unwrap().completion_tokens, 15);
        assert!(state.sent_finish);
    }

    #[test]
    fn parse_stream_event_message_start_captures_input_tokens() {
        let payload = r#"{"type":"message_start","message":{"id":"msg_abc","model":"glm-5","usage":{"input_tokens":10}}}"#;
        let mut state = StreamState::default();
        // message_start 不产出 chunk，但更新 state
        let result = parse_stream_event(payload, "test", "glm-5", &mut state);
        assert!(result.is_none());
        assert_eq!(state.id, "msg_abc");
        assert_eq!(state.model, "glm-5");
        assert_eq!(state.input_tokens, 10);
    }

    #[test]
    fn parse_stream_event_returns_none_for_unhandled_events() {
        let payload =
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#;
        let mut state = StreamState::default();
        // text 类型的 content_block_start 不产出 chunk（仅 tool_use 才产出）
        assert!(parse_stream_event(payload, "test", "glm-5", &mut state).is_none());
    }

    #[test]
    fn messages_url_format() {
        let bridge = ZaiBridge::with_client("", "key", crate::test_http_client());
        assert_eq!(bridge.messages_url(), "https://api.z.ai/api/v2/messages");
    }

    #[test]
    fn with_client_uses_default_base_url_when_empty() {
        let bridge = ZaiBridge::with_client("", "key", crate::test_http_client());
        assert_eq!(bridge.base_url, "https://api.z.ai/api/v2");
    }

    #[test]
    fn with_client_preserves_custom_base_url() {
        let bridge = ZaiBridge::with_client(
            "https://custom.example.com/v1/",
            "key",
            crate::test_http_client(),
        );
        assert_eq!(bridge.base_url, "https://custom.example.com/v1");
    }
}
