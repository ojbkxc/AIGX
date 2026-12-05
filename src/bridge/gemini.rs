//! Google Gemini 原生 Bridge — 对接 Google Gemini `/v1beta/models/{model}:generateContent`。
//!
//! 参照 burncloud `crates/router/src/adaptor/gemini.rs` 的协议适配 + AIGX
//! `bridge::anthropic` 的 Bridge trait 实现模式：
//! - 鉴权头：`x-goog-api-key: <key>`（现代方式，等价于 `?key=<key>` query param）
//! - 端点：`{base_url}/models/{model}:generateContent`（非流式）/
//!   `:streamGenerateContent?alt=sse`（流式 SSE）
//! - 请求体：`{contents: [{role, parts: [{text}]}], generationConfig: {...}}`
//! - 角色：OpenAI `assistant` → Gemini `model`，`system` 提升为顶层
//!   `systemInstruction`（Gemini 1.5+ 支持）
//! - 响应：`{candidates: [{content: {parts: [{text}], role}, finishReason, index}],
//!   usageMetadata: {promptTokenCount, candidatesTokenCount, totalTokenCount}}`
//! - 流式：SSE `data: {...}`，每帧是一个完整 candidate 对象（非数组），
//!   `finishReason` 为 `STOP`/`MAX_TOKENS`/`SAFETY` → stop/length/content_filter
//!
//! 与 `OpenaiCompatibleBridge` 的区别：Gemini 用原生协议（contents/parts/generationConfig），
//! 不是 OpenAI chat.completions 形状，必须经 `ChatFormat` 归一化后翻译。

use async_trait::async_trait;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;

use super::vertex_auth::{self, VertexCredentials};
use super::{
    capture_upstream_error_http, is_length_finish, Bridge, BridgeContext, BridgeError, ChatChunk,
    ChatChunkStream, ChatDelta, ChatFormat, ChatMessage, ChatResponse, FinishReason, Role,
    UpstreamErrorView, UpstreamWire, UsageStats,
};

/// Gemini 默认 base_url（含 `/v1beta` 版本前缀）。
const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta";

/// 鉴权形态：AI Studio API key（默认）或 Vertex 服务账号。
enum GeminiAuth {
    /// `x-goog-api-key` + `{base}/models/{model}:...`（AI Studio / Express）
    ApiKey,
    /// OAuth Bearer + `projects/{project}/locations/{location}/publishers/google/models/...`
    Vertex {
        credentials: VertexCredentials,
        project: String,
        location: String,
    },
}

/// Gemini 原生上游 Bridge。
///
/// 持有上游 base_url 与 api_key，将归一化 `ChatFormat` 转为 Gemini
/// `generateContent` 请求体，执行 HTTP 调用并解析响应（含 SSE 流式）。
pub struct GeminiBridge {
    base_url: String,
    api_key: String,
    client: reqwest::Client,
    auth: GeminiAuth,
}

impl GeminiBridge {
    /// 构造 Bridge，复用外部传入的 `reqwest::Client`（应来自 AppState.http_client）。
    pub fn with_client(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        client: reqwest::Client,
    ) -> Self {
        let url = base_url.into();
        let base_url = if url.trim().is_empty() {
            DEFAULT_GEMINI_BASE_URL.to_string()
        } else {
            url.trim_end_matches('/').to_string()
        };
        Self {
            base_url,
            api_key: api_key.into(),
            client,
            auth: GeminiAuth::ApiKey,
        }
    }

    /// 构造 Vertex 模式 Bridge：服务账号 OAuth + `publishers/google` 端点。
    ///
    /// `project` 为空时回落到服务账号 JSON 的 `project_id`；`location` 为空
    /// 视为 `global`。`base_url` 为空时按 location 选 Google 官方 host。
    pub fn with_vertex(
        base_url: impl Into<String>,
        project: impl Into<String>,
        location: impl Into<String>,
        credentials: VertexCredentials,
        client: reqwest::Client,
    ) -> Self {
        let project = {
            let p = project.into();
            if p.trim().is_empty() {
                credentials.project_id.clone()
            } else {
                p.trim().to_string()
            }
        };
        let location = {
            let l = location.into();
            let l = l.trim();
            if l.is_empty() {
                "global".to_string()
            } else {
                l.to_ascii_lowercase()
            }
        };
        Self {
            base_url: base_url.into().trim().trim_end_matches('/').to_string(),
            api_key: String::new(),
            client,
            auth: GeminiAuth::Vertex {
                credentials,
                project,
                location,
            },
        }
    }

    /// 非流式端点：
    /// - API key 模式：`{base_url}/models/{model}:generateContent`
    /// - Vertex 模式：`{api_base}/publishers/google/models/{model}:generateContent`
    fn generate_url(&self, model: &str) -> String {
        match &self.auth {
            GeminiAuth::ApiKey => format!(
                "{}/models/{}:generateContent",
                self.base_url.trim_end_matches('/'),
                model
            ),
            GeminiAuth::Vertex {
                project, location, ..
            } => vertex_auth::publisher_model_url(
                &self.base_url,
                project,
                location,
                "google",
                model,
                "generateContent",
            ),
        }
    }

    /// 流式端点：`...:streamGenerateContent?alt=sse`。
    ///
    /// `alt=sse` 让 Gemini 返回标准 SSE 格式（`data: {...}\n\n`），
    /// 否则返回 JSON 数组流（每帧是数组元素，非 SSE）。
    fn stream_url(&self, model: &str) -> String {
        match &self.auth {
            GeminiAuth::ApiKey => format!(
                "{}/models/{}:streamGenerateContent?alt=sse",
                self.base_url.trim_end_matches('/'),
                model
            ),
            GeminiAuth::Vertex {
                project, location, ..
            } => vertex_auth::publisher_model_url(
                &self.base_url,
                project,
                location,
                "google",
                model,
                "streamGenerateContent?alt=sse",
            ),
        }
    }

    /// 本次请求的鉴权头：
    /// - API key：`x-goog-api-key`（空 key 不发，兼容免鉴权上游）
    /// - Vertex：`Authorization: Bearer <access token>` + `x-goog-user-project`
    async fn auth_headers(&self) -> Result<Vec<(&'static str, String)>, BridgeError> {
        match &self.auth {
            GeminiAuth::ApiKey => {
                if self.api_key.is_empty() {
                    Ok(Vec::new())
                } else {
                    Ok(vec![("x-goog-api-key", self.api_key.clone())])
                }
            }
            GeminiAuth::Vertex {
                credentials,
                project,
                ..
            } => {
                let token = vertex_auth::access_token(credentials, &self.client)
                    .await
                    .map_err(BridgeError::AuthError)?;
                let mut headers = vec![("authorization", format!("Bearer {token}"))];
                if !project.trim().is_empty() {
                    headers.push(("x-goog-user-project", project.clone()));
                }
                Ok(headers)
            }
        }
    }

    /// 构建带鉴权头的 POST 请求。
    fn post(
        &self,
        url: &str,
        body: &Value,
        headers: &[(&'static str, String)],
    ) -> reqwest::RequestBuilder {
        let mut req = self.client.post(url).json(body);
        for (name, value) in headers {
            req = req.header(*name, value);
        }
        req
    }

    /// 将归一化 `ChatFormat` 转为 Gemini `generateContent` 请求体。
    ///
    /// 参照 burncloud `GeminiAdaptor::convert_request` + Gemini 官方文档：
    /// - `system` 消息提升为顶层 `systemInstruction`（Gemini 1.5+）
    /// - `assistant` → `model`，其他角色 → `user`
    /// - `content` → `parts: [{text}]`
    /// - `temperature`/`max_tokens` → `generationConfig`（camelCase）
    /// - `tools` → `functionDeclarations`；assistant `tool_calls` →
    ///   `functionCall` parts；tool 角色消息 → `functionResponse` part
    fn build_body(&self, req: &ChatFormat, stream: bool) -> Value {
        let mut system_parts: Vec<String> = Vec::new();
        let mut contents: Vec<Value> = Vec::new();

        for m in &req.messages {
            match m.role {
                Role::System => {
                    // 系统消息合并为顶层 systemInstruction
                    system_parts.push(m.content_str().to_string());
                }
                Role::User | Role::Assistant | Role::Tool => {
                    // Gemini 角色：assistant → model，其他 → user
                    let role = if matches!(m.role, Role::Assistant) {
                        "model"
                    } else {
                        "user"
                    };
                    let mut parts: Vec<Value> = Vec::new();
                    // tool 角色消息 → functionResponse part（content 是工具结果，
                    // 不作为纯文本 part）
                    if matches!(m.role, Role::Tool) {
                        let name = m.name.as_deref().unwrap_or("");
                        let response: Value = serde_json::from_str(m.content_str())
                            .unwrap_or_else(|_| serde_json::json!({ "result": m.content_str() }));
                        parts.push(serde_json::json!({
                            "functionResponse": { "name": name, "response": response }
                        }));
                    } else {
                        let text = m.content_str();
                        if !text.is_empty() {
                            parts.push(serde_json::json!({ "text": text }));
                        }
                    }
                    // assistant 轮的 tool_calls → functionCall parts（多轮工具回放）
                    if let Some(tool_calls) = &m.tool_calls {
                        for tc in tool_calls {
                            let args: Value = serde_json::from_str(&tc.arguments)
                                .unwrap_or_else(|_| serde_json::json!({}));
                            parts.push(serde_json::json!({
                                "functionCall": { "name": tc.function_name, "args": args }
                            }));
                        }
                    }
                    if parts.is_empty() {
                        parts.push(serde_json::json!({ "text": "" }));
                    }
                    contents.push(serde_json::json!({
                        "role": role,
                        "parts": parts
                    }));
                }
            }
        }

        let mut body = serde_json::json!({
            "contents": contents,
        });

        // 系统指令（Gemini 1.5+ 支持）
        if !system_parts.is_empty() {
            body["systemInstruction"] = serde_json::json!({
                "parts": [{"text": system_parts.join("\n\n")}]
            });
        }

        // 生成配置（camelCase）
        let mut gen_config = serde_json::Map::new();
        if let Some(t) = req.temperature {
            gen_config.insert("temperature".into(), serde_json::json!(t));
        }
        if let Some(mt) = req.max_tokens {
            gen_config.insert("maxOutputTokens".into(), serde_json::json!(mt));
        }
        if let Some(p) = req.top_p {
            gen_config.insert("topP".into(), serde_json::json!(p));
        }
        if let Some(stop) = &req.stop {
            gen_config.insert("stopSequences".into(), serde_json::json!(stop));
        }
        if !gen_config.is_empty() {
            body["generationConfig"] = Value::Object(gen_config);
        }

        // 工具定义：OpenAI 形状 → Gemini functionDeclarations
        if let Some(tools) = &req.tools {
            let declarations = translate_tools(tools);
            if !declarations.is_empty() {
                body["tools"] = serde_json::json!([{ "functionDeclarations": declarations }]);
            }
        }

        // 流式标志（Gemini 用 URL 区分，但部分代理需要 body 中 stream=true）
        if stream {
            body["stream"] = serde_json::json!(true);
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

/// OpenAI 形状 tools → Gemini `functionDeclarations` 形状：
/// `{type:"function",function:{name,description,parameters}}`
/// → `{name, description?, parameters?}`
fn translate_tools(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter_map(|t| {
            if t.get("type").and_then(|v| v.as_str()) != Some("function") {
                return None;
            }
            let function = t.get("function")?.as_object()?;
            let name = function.get("name")?.as_str()?;
            let mut tool = serde_json::Map::new();
            tool.insert("name".into(), Value::String(name.to_string()));
            if let Some(desc) = function.get("description") {
                tool.insert("description".into(), desc.clone());
            }
            if let Some(params) = function.get("parameters") {
                tool.insert("parameters".into(), params.clone());
            }
            Some(Value::Object(tool))
        })
        .collect()
}

impl GeminiBridge {
    /// Vertex 模式目前只实现 `publishers/google`（Gemini）端点；Claude 在 Vertex
    /// 走 `publishers/anthropic/...:rawPredict`，请求体是 Anthropic Messages，
    /// 不是本 Bridge 的 Gemini 形状 —— 明确报错，避免被拼成 google 路径后 404。
    fn ensure_vertex_model_supported(&self, model: &str) -> Result<(), BridgeError> {
        if matches!(&self.auth, GeminiAuth::Vertex { .. }) {
            let lower = model.to_ascii_lowercase();
            if lower.starts_with("claude") || lower.starts_with("anthropic/") {
                return Err(BridgeError::Config(
                    "Vertex Claude 模型暂不支持（当前仅支持 publishers/google 的 Gemini 模型）"
                        .into(),
                ));
            }
        }
        Ok(())
    }

    /// chat 的实际实现；`model` 为上游模型名（failover 可覆盖），消息体按引用共享。
    async fn chat_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        self.ensure_vertex_model_supported(model)?;
        let body = self.build_body(req, false);
        let url = self.generate_url(model);
        let headers = self.auth_headers().await?;
        let resp = crate::debug_traffic::traced(
            self.post(&url, &body, &headers)
                .timeout(crate::bridge::nonstream_request_timeout()),
            ctx,
        )
        .send()
        .await
        .map_err(|e| BridgeError::Transport(e.to_string()))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::Vertex,
                parse_gemini_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        Ok(parse_response(&json, model))
    }

    /// chat_stream 的实际实现；语义同 [`GeminiBridge::chat_impl`]。
    async fn chat_stream_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        self.ensure_vertex_model_supported(model)?;
        let body = self.build_body(req, true);
        let url = self.stream_url(model);
        let headers = self.auth_headers().await?;
        let resp = crate::debug_traffic::traced(self.post(&url, &body, &headers), ctx)
            // 流式请求放宽总超时（共享 client 的 300s 是累计上限，会掐断长流）
            .timeout(crate::bridge::stream_request_timeout())
            .send()
            .await
            .map_err(|e| BridgeError::Transport(e.to_string()))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::Vertex,
                parse_gemini_error,
            )
            .await);
        }

        let id = format!("gemini_{}", uuid::Uuid::new_v4());
        let model = model.to_string();
        let byte_stream = resp.bytes_stream();

        // 参照 anthropic.rs 的 unfold 模式：把 SSE 解码器与流状态作为种子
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
            ),
            |(mut byte_stream, mut decoder, mut state, id, model, mut pending)| async move {
                use futures::StreamExt;
                loop {
                    // 优先吐出上一批积压的 chunk。用 VecDeque 从头部弹出：
                    // 单批解析出 N 帧时 `Vec::remove(0)` 每次都 O(N) 搬移，整批
                    // 吐出是 O(N²)；pop_front 是 O(1)。吐出顺序与积压顺序一致。
                    if let Some(first) = pending.pop_front() {
                        return Some((first, (byte_stream, decoder, state, id, model, pending)));
                    }
                    match byte_stream.next().await {
                        Some(Ok(bytes)) => {
                            let events = decoder.feed(bytes.as_ref());
                            for ev in events {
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
                                        // 流结束：产出带 finish_reason=Stop 的终帧
                                        // （若尚未发过 finish_reason）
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
                                        return Some((
                                            Err(BridgeError::UpstreamDecode(msg)),
                                            (byte_stream, decoder, state, id, model, pending),
                                        ));
                                    }
                                }
                            }
                        }
                        Some(Err(e)) => {
                            return Some((
                                Err(BridgeError::Transport(e.to_string())),
                                (byte_stream, decoder, state, id, model, pending),
                            ));
                        }
                        None => {
                            // 流结束：补解析缓冲区里没有尾随空行的最后一帧
                            // （部分上游省略最后的 `\n\n`，直接丢弃会丢 usage）。
                            match decoder.finish() {
                                Some(crate::sse::SseEvent::Data(payload)) => {
                                    if let Some(chunk) =
                                        parse_stream_event(&payload, &id, &model, &mut state)
                                    {
                                        return Some((
                                            chunk,
                                            (byte_stream, decoder, state, id, model, pending),
                                        ));
                                    }
                                }
                                Some(crate::sse::SseEvent::Error(msg)) => {
                                    return Some((
                                        Err(BridgeError::UpstreamDecode(msg)),
                                        (byte_stream, decoder, state, id, model, pending),
                                    ));
                                }
                                _ => {}
                            }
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
impl Bridge for GeminiBridge {
    fn name(&self) -> &'static str {
        match &self.auth {
            GeminiAuth::ApiKey => "gemini",
            GeminiAuth::Vertex { .. } => "vertex",
        }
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
    /// 是否已发送 finish_reason（避免 [DONE] 时重复发）
    sent_finish: bool,
    /// 已产出的工具调用累计数（跨帧递增）。
    ///
    /// Gemini 的 `functionCall` 每帧从 0 开始给 parts，不能直接用帧内下标当
    /// OpenAI 的 `tool_calls[].index` —— 否则跨帧的多个调用都落到 index 0，
    /// 客户端按 index 合并参数时会把两个工具调用的 JSON 拼坏。
    tool_call_count: usize,
}

/// Gemini finishReason → 内部 FinishReason
///
/// 参照 burncloud `gemini.rs`：
/// - `STOP` → stop
/// - `MAX_TOKENS` → length
/// - `SAFETY` → content_filter
/// - 其他 → stop
fn parse_finish_reason(s: &str) -> FinishReason {
    if is_length_finish(s) {
        return FinishReason::Length;
    }
    match s {
        "STOP" => FinishReason::Stop,
        "SAFETY" => FinishReason::ContentFilter,
        _ => FinishReason::Stop,
    }
}

/// 从 Gemini 响应解析 usage（usageMetadata）
///
/// Gemini 字段：`promptTokenCount` / `candidatesTokenCount` / `totalTokenCount`
/// （camelCase，与 OpenAI 的 snake_case 不同）。
fn parse_usage(json: &Value) -> UsageStats {
    let u = json.get("usageMetadata");
    let prompt = u
        .and_then(|u| u.get("promptTokenCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let completion = u
        .and_then(|u| u.get("candidatesTokenCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let total = u
        .and_then(|u| u.get("totalTokenCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(prompt + completion);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cached_prompt_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
    }
}

/// 解析 Gemini 非流式响应为 `ChatResponse`。
///
/// 参照 burncloud `GeminiAdaptor::convert_response`：
/// - `candidates[0].content.parts[*].text` 拼接为 message.content
/// - `candidates[0].finishReason` → FinishReason
/// - `usageMetadata` → UsageStats
/// - 错误响应 `{error: {code, message, status}}` → BridgeError（由调用方处理）
fn parse_response(json: &Value, fallback_model: &str) -> ChatResponse {
    // 错误响应由 capture_upstream_error_http 处理，此处仅解析成功响应
    let candidate = json.get("candidates").and_then(|c| c.get(0));

    // 拼接所有 parts 的 text（多 part 情况），同时收集 functionCall（工具调用）
    let mut text = String::new();
    let mut tool_calls: Vec<super::ToolCall> = Vec::new();
    if let Some(parts) = candidate
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                text.push_str(t);
            }
            if let Some(fc) = p.get("functionCall") {
                let name = fc.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let args = fc.get("args").cloned().unwrap_or(serde_json::json!({}));
                tool_calls.push(super::ToolCall {
                    id: format!("call_{}", uuid::Uuid::new_v4().simple()),
                    function_name: name.to_string(),
                    arguments: args.to_string(),
                });
            }
        }
    }

    let finish_reason = candidate
        .and_then(|c| c.get("finishReason"))
        .and_then(|s| s.as_str())
        .map(parse_finish_reason)
        .unwrap_or(FinishReason::Stop);

    let usage = parse_usage(json);

    let mut msg = ChatMessage::assistant(text);
    if !tool_calls.is_empty() {
        msg.tool_calls = Some(tool_calls);
    }

    ChatResponse {
        id: format!("gemini_{}", uuid::Uuid::new_v4()),
        model: fallback_model.to_string(),
        message: msg,
        finish_reason,
        usage,
    }
}

/// 解析 Gemini 错误响应：`{error: {code, message, status}}`
///
/// Gemini 错误形状与 Vertex AI 一致（`status` 为 gRPC 规范码字符串，
/// 如 `INVALID_ARGUMENT`、`PERMISSION_DENIED`）。
fn parse_gemini_error(body: &[u8]) -> Option<UpstreamErrorView> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let err = v.get("error")?;
    Some(UpstreamErrorView {
        kind: err.get("status").and_then(|t| t.as_str()).map(String::from),
        message: err
            .get("message")
            .and_then(|m| m.as_str())
            .map(String::from),
        code: err
            .get("code")
            .and_then(|c| c.as_i64())
            .map(|i| i.to_string()),
        param: None,
    })
}

/// 解析单条 Gemini SSE 事件 JSON 为 0 或 1 个 `ChatChunk`。
///
/// 参照 burncloud `GeminiAdaptor::convert_stream_response`：
/// - 每帧是完整 candidate 对象（非数组，`alt=sse` 模式下）
/// - `candidates[0].content.parts[0].text` → delta.content
/// - `candidates[0].finishReason` → finish_reason
/// - `usageMetadata` → usage（终帧携带）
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
                "failed to parse Gemini SSE event: {e}"
            ))));
        }
    };

    // 流内 error 帧
    if let Some(err) = v.get("error") {
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("upstream reported a stream error")
            .to_string();
        return Some(Err(BridgeError::UpstreamStatus {
            status: 502,
            message,
            parsed: None,
            wire: UpstreamWire::Vertex,
            retry_after: None,
        }));
    }

    let candidate = v.get("candidates").and_then(|c| c.get(0));

    // 提取文本增量与 functionCall（工具调用，通常单帧完整到达）
    let mut text: Option<String> = None;
    let mut tool_calls: Vec<super::ToolCallDelta> = Vec::new();
    if let Some(parts) = candidate
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                text = Some(match text.take() {
                    Some(prev) => format!("{}{}", prev, t),
                    None => t.to_string(),
                });
            }
            if let Some(fc) = p.get("functionCall") {
                let name = fc.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let args = fc.get("args").cloned().unwrap_or(serde_json::json!({}));
                // 跨帧递增：每帧的 parts 从 0 重排，直接用帧内下标会让不同帧
                // 的多个工具调用撞到同一个 index，客户端按 index 合并参数时
                // 会把两份 JSON 拼坏。用累计计数保证全局唯一。
                let index = state.tool_call_count;
                state.tool_call_count += 1;
                tool_calls.push(super::ToolCallDelta {
                    index,
                    id: Some(format!("call_{}", uuid::Uuid::new_v4().simple())),
                    function_name: Some(name.to_string()),
                    arguments: Some(args.to_string()),
                    signature: None,
                });
            }
        }
    }

    // 提取 finishReason
    let finish = candidate
        .and_then(|c| c.get("finishReason"))
        .and_then(|s| s.as_str())
        .map(parse_finish_reason);

    // 提取 usageMetadata（终帧携带）
    let usage = v.get("usageMetadata").map(parse_usage_from_value);

    // 跳过空帧（无文本、无 finish、无 usage、无工具调用）
    if text.is_none() && finish.is_none() && usage.is_none() && tool_calls.is_empty() {
        return None;
    }

    // 标记已发送 finish_reason
    if finish.is_some() {
        state.sent_finish = true;
    }

    Some(Ok(ChatChunk {
        id: id.to_string(),
        model: model.to_string(),
        delta: ChatDelta {
            content: text,
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            reasoning: None,
        },
        finish_reason: finish,
        usage,
    }))
}

/// 从 usageMetadata 子对象解析（流式终帧）
fn parse_usage_from_value(u: &Value) -> UsageStats {
    let prompt = u
        .get("promptTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let completion = u
        .get("candidatesTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let total = u
        .get("totalTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(prompt + completion);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cached_prompt_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
    }
}

/// 构造一个 Gemini 原生 Bridge 的 `Arc` 实例（供 ChannelStore/Hub 调度使用）。
pub fn make_bridge(base_url: &str, api_key: &str, client: &reqwest::Client) -> Arc<dyn Bridge> {
    Arc::new(GeminiBridge::with_client(base_url, api_key, client.clone()))
}

/// 构造 Vertex 渠道的 Bridge（服务账号 JSON → OAuth）。
///
/// 解析失败返回 `Err(message)`，由调用方转成渠道配置错误（不进入候选）。
pub fn make_vertex_bridge(
    base_url: &str,
    project: &str,
    location: &str,
    credentials_json: &str,
    client: &reqwest::Client,
) -> Result<Arc<dyn Bridge>, String> {
    let credentials = vertex_auth::parse_service_account(credentials_json)?;
    Ok(Arc::new(GeminiBridge::with_vertex(
        base_url,
        project,
        location,
        credentials,
        client.clone(),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::vertex_auth;
    use crate::bridge::ToolCall;
    use serde_json::json;

    #[test]
    fn build_body_converts_messages_to_contents() {
        let req = ChatFormat {
            model: "gemini-pro".to_string(),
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
                ChatMessage {
                    role: Role::Assistant,
                    content: Some("Hi there".to_string()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
            ],
            tools: None,
            max_tokens: Some(100),
            temperature: Some(0.5),
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };

        let bridge = GeminiBridge::with_client("", "test-key", crate::test_http_client());
        let body = bridge.build_body(&req, false);

        // 系统消息提升为 systemInstruction
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "Be helpful");
        // user → user
        assert_eq!(body["contents"][0]["role"], "user");
        assert_eq!(body["contents"][0]["parts"][0]["text"], "Hello");
        // assistant → model
        assert_eq!(body["contents"][1]["role"], "model");
        assert_eq!(body["contents"][1]["parts"][0]["text"], "Hi there");
        // generationConfig（camelCase）
        assert_eq!(body["generationConfig"]["temperature"], 0.5);
        assert_eq!(body["generationConfig"]["maxOutputTokens"], 100);
    }

    #[test]
    fn parse_response_extracts_text_and_usage() {
        let gemini_resp = json!({
            "candidates": [
                {
                    "content": {
                        "parts": [{"text": "Hi there!"}],
                        "role": "model"
                    },
                    "finishReason": "STOP",
                    "index": 0
                }
            ],
            "usageMetadata": {
                "promptTokenCount": 5,
                "candidatesTokenCount": 10,
                "totalTokenCount": 15
            }
        });

        let resp = parse_response(&gemini_resp, "gemini-pro");
        assert_eq!(resp.message.content.as_deref(), Some("Hi there!"));
        assert_eq!(resp.finish_reason, FinishReason::Stop);
        assert_eq!(resp.usage.prompt_tokens, 5);
        assert_eq!(resp.usage.completion_tokens, 10);
        assert_eq!(resp.usage.total_tokens, 15);
    }

    #[test]
    fn parse_finish_reason_maps_gemini_codes() {
        assert_eq!(parse_finish_reason("STOP"), FinishReason::Stop);
        assert_eq!(parse_finish_reason("MAX_TOKENS"), FinishReason::Length);
        assert_eq!(parse_finish_reason("SAFETY"), FinishReason::ContentFilter);
        // 未知 → stop
        assert_eq!(parse_finish_reason("OTHER"), FinishReason::Stop);
    }

    #[test]
    fn parse_gemini_error_extracts_fields() {
        let err_body = br#"{"error": {"code": 400, "message": "API key not valid", "status": "INVALID_ARGUMENT"}}"#;
        let view = parse_gemini_error(err_body).expect("should parse");
        assert_eq!(view.kind.as_deref(), Some("INVALID_ARGUMENT"));
        assert_eq!(view.message.as_deref(), Some("API key not valid"));
        assert_eq!(view.code.as_deref(), Some("400"));
    }

    #[test]
    fn parse_stream_event_extracts_delta_text() {
        let payload = r#"{"candidates": [{"content": {"parts": [{"text": "Hello"}], "role": "model"}, "index": 0}]}"#;
        let mut state = StreamState {
            id: "test".to_string(),
            model: "gemini-pro".to_string(),
            sent_finish: false,
            ..Default::default()
        };
        let chunk = parse_stream_event(payload, "test", "gemini-pro", &mut state)
            .expect("should parse")
            .expect("should be ok");
        assert_eq!(chunk.delta.content.as_deref(), Some("Hello"));
        assert!(chunk.finish_reason.is_none());
    }

    #[test]
    fn parse_stream_event_extracts_finish_and_usage() {
        let payload = r#"{"candidates": [{"finishReason": "STOP", "index": 0}], "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 10, "totalTokenCount": 15}}"#;
        let mut state = StreamState {
            id: "test".to_string(),
            model: "gemini-pro".to_string(),
            sent_finish: false,
            ..Default::default()
        };
        let chunk = parse_stream_event(payload, "test", "gemini-pro", &mut state)
            .expect("should parse")
            .expect("should be ok");
        assert_eq!(chunk.finish_reason, Some(FinishReason::Stop));
        assert_eq!(chunk.usage.as_ref().unwrap().prompt_tokens, 5);
        assert_eq!(chunk.usage.as_ref().unwrap().completion_tokens, 10);
        assert!(state.sent_finish);
    }

    #[test]
    fn build_body_translates_tools_and_tool_calls() {
        let req = ChatFormat {
            model: "gemini-pro".to_string(),
            messages: vec![
                ChatMessage {
                    role: Role::User,
                    content: Some("What's the weather?".to_string()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
                ChatMessage {
                    role: Role::Assistant,
                    content: None,
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: Some(vec![ToolCall {
                        id: "call_1".to_string(),
                        function_name: "get_weather".to_string(),
                        arguments: r#"{"city":"Beijing"}"#.to_string(),
                    }]),
                    reasoning: None,
                },
                ChatMessage {
                    role: Role::Tool,
                    content: Some(r#"{"temp":25}"#.to_string()),
                    content_blocks: None,
                    name: Some("get_weather".to_string()),
                    tool_call_id: Some("call_1".to_string()),
                    tool_calls: None,
                    reasoning: None,
                },
            ],
            tools: Some(vec![serde_json::json!({
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "description": "Get weather",
                    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}}
                }
            })]),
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

        let bridge = GeminiBridge::with_client("", "test-key", crate::test_http_client());
        let body = bridge.build_body(&req, false);

        // 工具定义翻译为 functionDeclarations
        assert_eq!(
            body["tools"][0]["functionDeclarations"][0]["name"],
            "get_weather"
        );
        // assistant 的 tool_calls 翻译为 functionCall
        assert_eq!(
            body["contents"][1]["parts"][0]["functionCall"]["name"],
            "get_weather"
        );
        // tool 消息翻译为 functionResponse（parts[0] 即 functionResponse，无文本 part）
        assert_eq!(
            body["contents"][2]["parts"][0]["functionResponse"]["name"],
            "get_weather"
        );
        assert_eq!(
            body["contents"][2]["parts"][0]["functionResponse"]["response"]["temp"],
            25
        );
    }

    #[test]
    fn parse_response_extracts_function_calls() {
        let gemini_resp = json!({
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {"text": "Let me check. "},
                            {"functionCall": {"name": "get_weather", "args": {"city": "Beijing"}}}
                        ],
                        "role": "model"
                    },
                    "finishReason": "STOP",
                    "index": 0
                }
            ]
        });

        let resp = parse_response(&gemini_resp, "gemini-pro");
        assert_eq!(resp.message.content.as_deref(), Some("Let me check. "));
        let tool_calls = resp.message.tool_calls.expect("should have tool calls");
        assert_eq!(tool_calls[0].function_name, "get_weather");
        assert_eq!(tool_calls[0].arguments, r#"{"city":"Beijing"}"#);
    }

    #[test]
    fn parse_stream_event_extracts_function_call() {
        let payload = r#"{"candidates": [{"content": {"parts": [{"functionCall": {"name": "get_weather", "args": {"city": "Beijing"}}}], "role": "model"}, "index": 0}]}"#;
        let mut state = StreamState::default();
        let chunk = parse_stream_event(payload, "test", "gemini-pro", &mut state)
            .expect("should parse")
            .expect("should be ok");
        let tool_calls = chunk.delta.tool_calls.expect("should have tool calls");
        assert_eq!(tool_calls[0].function_name.as_deref(), Some("get_weather"));
        assert_eq!(
            tool_calls[0].arguments.as_deref(),
            Some(r#"{"city":"Beijing"}"#)
        );
    }

    #[test]
    fn parse_stream_event_returns_none_for_empty_chunk() {
        let payload = r#"{"candidates": [{"index": 0}]}"#;
        let mut state = StreamState::default();
        assert!(parse_stream_event(payload, "test", "gemini-pro", &mut state).is_none());
    }

    #[test]
    fn generate_url_and_stream_url_format() {
        let bridge = GeminiBridge::with_client("", "key", crate::test_http_client());
        assert_eq!(
            bridge.generate_url("gemini-pro"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent"
        );
        assert_eq!(
            bridge.stream_url("gemini-pro"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent?alt=sse"
        );
    }

    #[test]
    fn with_client_uses_default_base_url_when_empty() {
        let bridge = GeminiBridge::with_client("", "key", crate::test_http_client());
        assert_eq!(
            bridge.base_url,
            "https://generativelanguage.googleapis.com/v1beta"
        );
    }

    #[test]
    fn vertex_mode_uses_publisher_urls_and_bearer_name() {
        let creds = vertex_auth::parse_service_account(
            r#"{"client_email":"svc@example.com","private_key":"pk","project_id":"p1"}"#,
        )
        .unwrap();
        let bridge =
            GeminiBridge::with_vertex("", "", "us-central1", creds, crate::test_http_client());
        assert_eq!(bridge.name(), "vertex");
        assert_eq!(
            bridge.generate_url("gemini-2.5-flash"),
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent"
        );
        assert_eq!(
            bridge.stream_url("gemini-2.5-flash"),
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );

        // 表单 Project ID 覆盖 JSON 的 project_id
        let creds = vertex_auth::parse_service_account(
            r#"{"client_email":"svc@example.com","private_key":"pk","project_id":"ignored"}"#,
        )
        .unwrap();
        let bridge =
            GeminiBridge::with_vertex("", "form-project", "", creds, crate::test_http_client());
        assert!(bridge
            .generate_url("m")
            .contains("/projects/form-project/locations/global/"));
    }

    #[test]
    fn vertex_mode_rejects_claude_models_explicitly() {
        let creds = vertex_auth::parse_service_account(
            r#"{"client_email":"svc@example.com","private_key":"pk","project_id":"p1"}"#,
        )
        .unwrap();
        let bridge = GeminiBridge::with_vertex("", "", "", creds, crate::test_http_client());
        assert!(bridge
            .ensure_vertex_model_supported("gemini-2.5-flash")
            .is_ok());
        assert!(matches!(
            bridge.ensure_vertex_model_supported("claude-sonnet-4@20250514"),
            Err(BridgeError::Config(_))
        ));
    }

    #[test]
    fn with_client_preserves_custom_base_url() {
        let bridge = GeminiBridge::with_client(
            "https://custom.example.com/v1beta/",
            "key",
            crate::test_http_client(),
        );
        assert_eq!(bridge.base_url, "https://custom.example.com/v1beta");
    }
}
