//! Cloudflare Workers AI 桥接实现
//!
//! 将 AIGX 的 CfApiClient 适配为 Bridge trait 实现，
//! 使 Cloudflare 提供商可以通过统一的 Bridge/Hub 架构进行调度。
//!
//! ## 架构说明：AI Binding 方式
//!
//! 本模块通过 HTTP 调用 cf-ai-gw Worker（Cloudflare Workers 上部署的网关），
//! cf-ai-gw 内部使用 **AI Binding**（`env.AI.run(model, input)`）直接调用
//! Cloudflare Workers AI 模型，而非通过 REST API 调用 `api.cloudflare.com`。
//!
//! 架构链路：
//! ```text
//! AIGX (Rust) --HTTP--> cf-ai-gw Worker --AI Binding--> Cloudflare Workers AI
//! ```
//!
//! 优势：
//! - AI Binding 在 Worker 内部零延迟调用，无需额外 API Token
//! - 自动享受 Cloudflare 免费额度（@cf/ 开头的模型）
//! - 多账号负载均衡在 AIGX 层面实现，cf-ai-gw Worker 保持无状态

use async_trait::async_trait;
use futures::StreamExt;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

use super::{
    is_length_finish, Bridge, BridgeContext, BridgeError, ChatChunk, ChatChunkStream, ChatDelta,
    ChatFormat, ChatMessage, ChatResponse, EmbeddingObject, EmbeddingRequest, EmbeddingResponse,
    EmbeddingUsage, FinishReason, ResponsesPassthrough, Role, UpstreamErrorView, UpstreamWire,
    UsageStats,
};

/// Cloudflare finish_reason → 内部 FinishReason。
///
/// length 族走共享别名表（续写判据依赖它，见 `crate::bridge::is_length_finish`），
/// 其余按 OpenAI 语义映射。
fn map_finish(s: &str) -> FinishReason {
    if is_length_finish(s) {
        return FinishReason::Length;
    }
    match s {
        "content_filter" => FinishReason::ContentFilter,
        "tool_calls" => FinishReason::ToolCalls,
        _ => FinishReason::Stop,
    }
}

use crate::model::ModelMapper;
use crate::proxy::CfApiClient;

/// 将 OpenAI 消息格式转换为 CF 消息格式
fn convert_to_cf_messages(msgs: &[ChatMessage]) -> Vec<Value> {
    msgs.iter()
        .map(|m| {
            let role = match m.role {
                Role::System => "system",
                Role::User => "user",
                Role::Assistant => "assistant",
                Role::Tool => "tool",
            };
            let mut msg = serde_json::json!({
                "role": role,
                "content": m.content_str(),
            });
            if let Some(tid) = &m.tool_call_id {
                msg["tool_call_id"] = Value::String(tid.clone());
            }
            if let Some(tool_calls) = &m.tool_calls {
                msg["tool_calls"] = Value::Array(
                    tool_calls
                        .iter()
                        .map(|tc| {
                            serde_json::json!({
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": tc.function_name,
                                    "arguments": tc.arguments,
                                }
                            })
                        })
                        .collect(),
                );
            }
            msg
        })
        .collect()
}

/// 从 CF 响应中提取文本
fn extract_text_from_cf_response(result: &Value) -> Option<String> {
    if let Some(choices) = result.get("choices").and_then(|c| c.as_array()) {
        if let Some(first) = choices.first() {
            if let Some(content) = first
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
            {
                return Some(content.to_string());
            }
            if let Some(text) = first.get("text").and_then(|t| t.as_str()) {
                return Some(text.to_string());
            }
        }
    }
    if let Some(response) = result.get("response") {
        return match response {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
    }
    None
}

/// 200 响应体 → 结论文本；**未知形状一律 UpstreamDecode**（不得假成功）。
///
/// 判据与 chat 一致：`choices`/`response` 存在但内容为 null（如纯 tool_calls）
/// 视为合法空文本；两者都不存在说明协议漂移/上游错误体混进 200，必须报错
/// —— 旧实现 `unwrap_or_default()` 会把错误体吞成空串「成功」（B5 同类）。
fn cf_text_or_decode(result: &Value, context: &str) -> Result<String, BridgeError> {
    let recognizable = result.get("choices").is_some() || result.get("response").is_some();
    match extract_text_from_cf_response(result) {
        Some(text) => Ok(text),
        None if recognizable => Ok(String::new()),
        None => Err(BridgeError::UpstreamDecode(format!(
            "cf-ai-gw returned an unrecognized {context} response body"
        ))),
    }
}

/// cf-ai-gw embeddings 响应体 → 向量列表（B5 同类：200 未知体不得假成功）。
///
/// - 无 `data` 数组 → `UpstreamDecode`（协议漂移/错误体混进 200）；
/// - 有 `data` 但解析不出任何向量（如 base64 编码向量）→ `UpstreamDecode`
///   ——返回空 data + usage 的「零向量成功」比报错更糟。
fn parse_cf_embeddings(result: &Value) -> Result<Vec<EmbeddingObject>, BridgeError> {
    let Some(data) = result.get("data").and_then(|d| d.as_array()) else {
        return Err(BridgeError::UpstreamDecode(
            "cf-ai-gw returned an unrecognized embeddings response body".into(),
        ));
    };
    let mut embeddings = Vec::new();
    for embedding_data in data {
        if let Some(vector) = embedding_data.get("embedding").and_then(|e| e.as_array()) {
            let vec_f64: Vec<f64> = vector.iter().filter_map(|v| v.as_f64()).collect();
            embeddings.push(EmbeddingObject {
                index: embedding_data
                    .get("index")
                    .and_then(|i| i.as_u64())
                    .unwrap_or(0) as usize,
                embedding: vec_f64,
            });
        }
    }
    if embeddings.is_empty() {
        return Err(BridgeError::UpstreamDecode(
            "cf-ai-gw embeddings response contained no vectors".into(),
        ));
    }
    Ok(embeddings)
}

/// 估算 token 数（简化：每 4 字符算 1 token）
fn estimate_tokens(text: &str) -> u64 {
    (text.len() as f64 / 4.0).ceil() as u64
}

/// 解析 OpenAI 风格 SSE chunk（CF stream:true 输出格式），转为内部 ChatChunk
fn parse_openai_chunk(
    json_str: &str,
    id: &str,
    model: &str,
) -> Option<std::result::Result<ChatChunk, BridgeError>> {
    let v: Value = match serde_json::from_str(json_str) {
        Ok(v) => v,
        Err(e) => {
            return Some(Err(BridgeError::UpstreamDecode(format!(
                "failed to parse SSE chunk: {e}"
            ))));
        }
    };

    // 流内 error 帧（P1-1）：上游 200 后中途失败时 cf-ai-gw/聚合中转会在流里
    // 发 `{"error":{…}}`。旧实现因四个字段全 None 直接丢帧（return None），
    // 下游按正常收尾发 [DONE] 并扣费——必须转成 Err。
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        return Some(Err(super::stream_error_from_value(
            err,
            super::UpstreamWire::OpenAI,
        )));
    }
    if v.get("type").and_then(|t| t.as_str()) == Some("error") {
        return Some(Err(BridgeError::upstream_status(
            502,
            "upstream reported a stream error",
        )));
    }

    let delta_content = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("delta"))
        .and_then(|d| d.get("content"))
        .and_then(|c| c.as_str())
        .map(|s| s.to_string());

    // 流式推理内容增量（OpenAI delta.reasoning_content，Anthropic thinking）
    let delta_reasoning = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("delta"))
        .and_then(|d| d.get("reasoning_content"))
        .and_then(|r| r.as_str())
        .map(|s| s.to_string());

    let tool_calls = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("delta"))
        .and_then(|d| d.get("tool_calls"))
        .and_then(|tc| tc.as_array())
        .map(|arr| {
            arr.iter()
                .map(|t| super::ToolCallDelta {
                    index: t.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize,
                    id: t.get("id").and_then(|i| i.as_str()).map(String::from),
                    function_name: t
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str())
                        .map(String::from),
                    arguments: t
                        .get("function")
                        .and_then(|f| f.get("arguments"))
                        .and_then(|a| a.as_str())
                        .map(String::from),
                    signature: None,
                })
                .collect()
        });

    let finish_reason = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("finish_reason"))
        .and_then(|f| f.as_str())
        .map(map_finish);

    if delta_content.is_none()
        && delta_reasoning.is_none()
        && tool_calls.is_none()
        && finish_reason.is_none()
    {
        return None;
    }

    Some(Ok(ChatChunk {
        id: id.to_string(),
        model: model.to_string(),
        delta: ChatDelta {
            content: delta_content,
            tool_calls,
            reasoning: delta_reasoning,
        },
        finish_reason,
        usage: None,
    }))
}

/// Cloudflare Workers AI Bridge
pub struct CloudflareBridge {
    client: Arc<CfApiClient>,
    model_mapper: Arc<ModelMapper>,
}

impl CloudflareBridge {
    pub fn new(client: Arc<CfApiClient>, model_mapper: Arc<ModelMapper>) -> Self {
        Self {
            client,
            model_mapper,
        }
    }

    /// 构建 CF 聊天请求体
    fn build_cf_body(&self, req: &ChatFormat) -> Value {
        let messages = convert_to_cf_messages(&req.messages);
        let mut body = serde_json::json!({
            "messages": messages,
            "max_tokens": req.max_tokens.unwrap_or(2048),
            "temperature": req.temperature.unwrap_or(1.0),
            "top_p": req.top_p.unwrap_or(1.0),
        });
        if let Some(tools) = &req.tools {
            body["tools"] = serde_json::json!(tools);
        }
        body
    }

    /// 将 CF 错误映射为 BridgeError
    fn map_cf_error(e: &crate::proxy::CfError) -> BridgeError {
        match e {
            // 网关到 cf-ai-gw Worker 的鉴权失败（含空凭证匿名调用）**不是**
            // 客户端 API Key 错误：映射成 502 + `upstream_auth_error`，
            // 绝不渲染 `invalid_api_key` / 401（那会把真实的
            // 404/503/凭证缺失掩盖成「客户端 key 错」——生产事故根因）。
            crate::proxy::CfError::AuthError(msg) => BridgeError::UpstreamStatus {
                status: 502,
                message: format!("upstream auth failed: {msg}"),
                parsed: Some(Box::new(UpstreamErrorView {
                    kind: Some("upstream_auth_error".to_string()),
                    message: Some(format!(
                        "cf-ai-gw Worker rejected the gateway credentials: {msg}"
                    )),
                    code: Some("upstream_auth_error".to_string()),
                    param: None,
                })),
                wire: UpstreamWire::Unknown,
                retry_after: None,
            },
            // B3：403 = Worker 明确拒绝（模型未授权/账号受限/策略拒绝），
            // 与 401 凭证失效分开渲染：保留 403 状态码 + `upstream_forbidden`。
            crate::proxy::CfError::Forbidden(msg) => BridgeError::UpstreamStatus {
                status: 403,
                message: format!("upstream forbidden: {msg}"),
                parsed: Some(Box::new(UpstreamErrorView {
                    kind: Some("upstream_forbidden".to_string()),
                    message: Some(msg.clone()),
                    code: Some("upstream_forbidden".to_string()),
                    param: None,
                })),
                wire: UpstreamWire::Unknown,
                retry_after: None,
            },
            crate::proxy::CfError::RateLimited { retry_after } => {
                if let Some(secs) = retry_after {
                    BridgeError::UpstreamStatus {
                        status: 429,
                        message: format!("rate limited, retry after {secs}s"),
                        parsed: None,
                        wire: UpstreamWire::Unknown,
                        retry_after: Some(Duration::from_secs(*secs)),
                    }
                } else {
                    BridgeError::RateLimited
                }
            }
            // 保留 Worker 的真实状态码（旧实现一律折成 502，掩盖真实错误）。
            crate::proxy::CfError::ServerError { status, message } => BridgeError::UpstreamStatus {
                status: *status,
                message: message.clone(),
                parsed: None,
                wire: UpstreamWire::Unknown,
                retry_after: None,
            },
            crate::proxy::CfError::ModelNotFound(name) => BridgeError::ModelNotFound(name.clone()),
            crate::proxy::CfError::QuotaExceeded => BridgeError::UpstreamStatus {
                status: 429,
                message: "quota exceeded".into(),
                parsed: None,
                wire: UpstreamWire::Unknown,
                retry_after: None,
            },
            crate::proxy::CfError::AllAccountsFailed(msg) => {
                BridgeError::AllAccountsFailed(msg.clone())
            }
            crate::proxy::CfError::NetworkError(msg) => {
                if msg.contains("timeout") {
                    BridgeError::Timeout {
                        elapsed_ms: 120_000,
                        cause: msg.clone(),
                    }
                } else {
                    BridgeError::Transport(msg.clone())
                }
            }
        }
    }
}

impl CloudflareBridge {
    /// chat 的实际实现；`model` 为上游模型名（failover 可覆盖），消息体按引用共享。
    async fn chat_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        _ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let cf_model = self.model_mapper.resolve(model);
        let cf_body = self.build_cf_body(req);

        let result = self
            .client
            .run_text(&cf_model, cf_body)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        // 200 但响应体既无 choices 也无 response → 协议漂移/错误体，不能当
        // 空串「假成功」（旧实现 `unwrap_or_default()` 吞掉上游错误）。
        // 有 choices/response 但 content 为 null（如纯 tool_calls）仍按空文本处理。
        let response_text = cf_text_or_decode(&result, "chat")?;

        // 提取 CF 非流式响应中的工具调用（OpenAI 兼容结构）
        let tool_calls = result
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("message"))
            .and_then(|m| m.get("tool_calls"))
            .and_then(|tc| tc.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|t| super::ToolCall {
                        id: t
                            .get("id")
                            .and_then(|i| i.as_str())
                            .unwrap_or("")
                            .to_string(),
                        function_name: t
                            .get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(|n| n.as_str())
                            .unwrap_or("")
                            .to_string(),
                        arguments: t
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(|a| a.as_str())
                            .unwrap_or("")
                            .to_string(),
                    })
                    .collect()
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

        let prompt_tokens = req
            .messages
            .iter()
            .map(|m| estimate_tokens(m.content_str()))
            .sum();
        let completion_tokens = estimate_tokens(&response_text);

        let mut msg = ChatMessage::assistant(&response_text);
        msg.tool_calls = tool_calls;

        let finish_reason = result
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("finish_reason"))
            .and_then(|f| f.as_str())
            .map(map_finish)
            .unwrap_or(FinishReason::Stop);

        Ok(ChatResponse {
            id: format!("chatcmpl-{}", uuid::Uuid::new_v4()),
            model: model.to_string(),
            message: msg,
            finish_reason,
            usage: UsageStats::new(prompt_tokens, completion_tokens),
        })
    }

    /// chat_stream 的实际实现；语义同 [`CloudflareBridge::chat_impl`]。
    async fn chat_stream_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        _ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        let cf_model = self.model_mapper.resolve(model);
        let mut cf_body = self.build_cf_body(req);
        // CF Workers AI: 流式输出需显式带 stream:true，返回 OpenAI 风格 SSE
        cf_body["stream"] = Value::Bool(true);

        let byte_stream = self
            .client
            .run_text_stream(&cf_model, cf_body)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        let id = format!("chatcmpl-{}", uuid::Uuid::new_v4());
        let model = model.to_string();

        let mut decoder = crate::sse::SseDecoder::new();
        let mut events = Vec::<crate::sse::SseEvent>::new();
        let id_clone = id.clone();
        let model_clone = model.clone();

        let stream = byte_stream.flat_map(
            move |res: std::result::Result<bytes::Bytes, crate::proxy::CfError>| {
                let id = id_clone.clone();
                let model = model_clone.clone();
                let iter: Vec<std::result::Result<ChatChunk, BridgeError>> = match res {
                    Ok(bytes) => {
                        events.clear();
                        decoder.feed_into(bytes.as_ref(), &mut events);
                        events
                            .drain(..)
                            .filter_map(|ev| match ev {
                                crate::sse::SseEvent::Data(json_str) => {
                                    parse_openai_chunk(&json_str, &id, &model)
                                }
                                crate::sse::SseEvent::Done => Some(Ok(ChatChunk {
                                    id: id.clone(),
                                    model: model.clone(),
                                    delta: ChatDelta::default(),
                                    finish_reason: Some(FinishReason::Stop),
                                    usage: None,
                                })),
                                crate::sse::SseEvent::Error(msg) => {
                                    Some(Err(BridgeError::UpstreamDecode(msg)))
                                }
                            })
                            .collect()
                    }
                    Err(e) => vec![Err(Self::map_cf_error(&e))],
                };
                futures::stream::iter(iter)
            },
        );

        Ok(Box::pin(stream))
    }
}

#[async_trait]
impl Bridge for CloudflareBridge {
    fn name(&self) -> &'static str {
        "cloudflare"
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
    async fn embed(
        &self,
        req: &EmbeddingRequest,
        _ctx: &BridgeContext,
    ) -> Result<EmbeddingResponse, BridgeError> {
        let mut embeddings = Vec::new();

        // AI Binding 方式：cf-ai-gw 的 /v1/embeddings 一次接收 input 数组
        let cf_body = serde_json::json!({ "input": req.input });
        let result = self
            .client
            .run_embedding(&req.model, cf_body)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        // cf-ai-gw 返回 OpenAI 格式 { object:"list", data:[{embedding,index}] }；
        // 200 未知体/无向量 → UpstreamDecode（不再假成功，B5 同类）。
        let parsed = parse_cf_embeddings(&result)?;
        embeddings.extend(parsed);

        // 用量从响应 usage 提取，否则估算
        let total_tokens = if let Some(usage) = result.get("usage") {
            usage
                .get("total_tokens")
                .or_else(|| usage.get("prompt_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or_else(|| req.input.iter().map(|t| estimate_tokens(t)).sum())
        } else {
            req.input.iter().map(|t| estimate_tokens(t)).sum()
        };

        Ok(EmbeddingResponse {
            data: embeddings,
            usage: EmbeddingUsage {
                prompt_tokens: total_tokens,
                total_tokens,
            },
        })
    }

    async fn complete(&self, body: &Value, _ctx: &BridgeContext) -> Result<Value, BridgeError> {
        let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("");
        let prompt = body.get("prompt").and_then(|p| p.as_str()).unwrap_or("");

        let cf_body = serde_json::json!({
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": body.get("max_tokens").or(Some(&Value::from(256))),
            "temperature": body.get("temperature").or(Some(&Value::from(1.0))),
        });

        let result = self
            .client
            .run_text(model, cf_body)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        // 200 未知体 → UpstreamDecode（与 chat 同口径，不假成功）
        let text = cf_text_or_decode(&result, "completion")?;

        Ok(serde_json::json!({
            "id": format!("cmpl-{}", uuid::Uuid::new_v4()),
            "object": "text_completion",
            "created": chrono::Utc::now().timestamp(),
            "model": model,
            "choices": [
                {
                    "text": text,
                    "index": 0,
                    "finish_reason": "stop"
                }
            ],
            "usage": {
                "prompt_tokens": estimate_tokens(prompt),
                "completion_tokens": estimate_tokens(&text),
                "total_tokens": estimate_tokens(prompt) + estimate_tokens(&text),
            }
        }))
    }

    async fn generate_image(
        &self,
        body: &Value,
        _ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("sdxl");
        let prompt = body
            .get("prompt")
            .and_then(|p| p.as_str())
            .ok_or_else(|| BridgeError::Config("missing prompt field".into()))?;

        // AI Binding 方式：cf-ai-gw 的 /v1/images/generations 返回
        // OpenAI 格式 { data: [ { b64_json | url } ] }（内部经 AI Binding 生成）
        let cf_body = serde_json::json!({ "prompt": prompt });
        let result = self
            .client
            .run_image(model, cf_body)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        extract_cf_image_payload(&result)
    }

    /// Responses API 透传：body 原样转发给 cf-ai-gw Worker 的 /v1/responses
    async fn responses_passthrough(
        &self,
        body: &Value,
        stream: bool,
        _ctx: &BridgeContext,
    ) -> Result<ResponsesPassthrough, BridgeError> {
        // body 含 model 字段，透传时原样保留；映射仅用于错误信息展示
        let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("");
        let cf_model = self.model_mapper.resolve(model);

        let outcome = self
            .client
            .run_responses_passthrough(&cf_model, body.clone(), stream)
            .await
            .map_err(|e| Self::map_cf_error(&e))?;

        Ok(match outcome {
            crate::proxy::CfResponsesOutcome::Json(v) => ResponsesPassthrough::Json(v),
            crate::proxy::CfResponsesOutcome::Stream(s) => {
                // 字节流中的 CfError 惰性映射为 BridgeError（复用统一映射）
                ResponsesPassthrough::Stream(Box::pin(
                    s.map(|res| res.map_err(|e| Self::map_cf_error(&e))),
                ))
            }
        })
    }
}

/// cf-ai-gw 生图响应 → OpenAI 兼容载荷（B5）。
///
/// 识别三种真实形状：原生 `data` 数组（原样透传）、单图 `image`（b64）、
/// `url`。**其余形状一律 [`BridgeError::UpstreamDecode`]**——旧实现把整个
/// 响应 JSON 塞进 `b64_json`（`{"b64_json": "{...上游错误体...}"}`），
/// 客户端会拿到一段非法 base64 的「假成功图片」，上游错误被彻底吞掉。
fn extract_cf_image_payload(result: &Value) -> Result<Value, BridgeError> {
    // cf-ai-gw 已按 OpenAI 兼容格式返回 data 数组
    if let Some(data) = result.get("data").and_then(|d| d.as_array()) {
        return Ok(serde_json::json!({
            "created": chrono::Utc::now().timestamp(),
            "data": data
        }));
    }
    // 兜底：单张图片结果
    let image_data = if let Some(img) = result.get("image").and_then(|i| i.as_str()) {
        serde_json::json!({ "b64_json": img })
    } else if let Some(url) = result.get("url").and_then(|u| u.as_str()) {
        serde_json::json!({ "url": url })
    } else {
        // 错误摘要截断，避免把超大错误体整段灌进日志/客户端错误
        let preview: String = result.to_string().chars().take(200).collect();
        return Err(BridgeError::UpstreamDecode(format!(
            "cf-ai-gw returned an unrecognized image response body: {preview}"
        )));
    };
    Ok(serde_json::json!({
        "created": chrono::Utc::now().timestamp(),
        "data": [image_data]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy::CfError;

    /// ★CF 网关侧鉴权失败不再渲染成「客户端 key 错」：502 + upstream_auth_error。
    #[test]
    fn cf_auth_error_is_upstream_5xx_not_client_401() {
        let mapped = CloudflareBridge::map_cf_error(&CfError::AuthError("Auth failed: 401".into()));
        assert_eq!(
            mapped.http_status(),
            502,
            "网关侧凭证失败必须是 5xx，不能是 401 invalid_api_key"
        );
        match mapped {
            BridgeError::UpstreamStatus {
                status,
                parsed,
                message,
                ..
            } => {
                assert_eq!(status, 502);
                assert!(message.contains("upstream auth failed"));
                let view = parsed.expect("必须带结构化错误码");
                assert_eq!(view.code.as_deref(), Some("upstream_auth_error"));
            }
            other => panic!("应为 UpstreamStatus，实际：{other:?}"),
        }
    }

    /// Worker 真实状态码透传：503 保留 503，500 折成 502（与既有 5xx 口径一致）。
    #[test]
    fn cf_server_error_preserves_status_semantics() {
        let unavailable = CloudflareBridge::map_cf_error(&CfError::ServerError {
            status: 503,
            message: "worker unavailable".into(),
        });
        assert_eq!(unavailable.http_status(), 503);
        let internal = CloudflareBridge::map_cf_error(&CfError::ServerError {
            status: 500,
            message: "worker boom".into(),
        });
        assert_eq!(internal.http_status(), 502);
        // 404 仍按 ModelNotFound 语义
        let not_found = CloudflareBridge::map_cf_error(&CfError::ModelNotFound("m".to_string()));
        assert_eq!(not_found.http_status(), 404);
    }

    /// B3：403 与 401 语义分开——403 是「无权限」，渲染 upstream_forbidden
    /// 且状态码原样 403，不折成 502/upstream_auth_error。
    #[test]
    fn cf_forbidden_is_distinct_from_auth_error() {
        let mapped = CloudflareBridge::map_cf_error(&CfError::Forbidden("Forbidden: 403".into()));
        assert_eq!(mapped.http_status(), 403);
        match mapped {
            BridgeError::UpstreamStatus { status, parsed, .. } => {
                assert_eq!(status, 403);
                let view = parsed.expect("403 必须带结构化错误码");
                assert_eq!(view.code.as_deref(), Some("upstream_forbidden"));
                assert_eq!(view.kind.as_deref(), Some("upstream_forbidden"));
            }
            other => panic!("应为 UpstreamStatus，实际：{other:?}"),
        }
    }

    /// B5：生图响应识别三种真实形状；未知 body 必须 UpstreamDecode，
    /// 绝不把整段 JSON 冒充成 b64_json。
    #[test]
    fn cf_image_payload_recognizes_data_image_url_and_rejects_unknown() {
        let data = serde_json::json!({ "data": [{"b64_json": "AAA"}] });
        let out = extract_cf_image_payload(&data).expect("data 数组应透传");
        assert_eq!(out["data"][0]["b64_json"], "AAA");

        let image = serde_json::json!({ "image": "BBB" });
        let out = extract_cf_image_payload(&image).expect("image 字段应为单图 b64");
        assert_eq!(out["data"][0]["b64_json"], "BBB");

        let url = serde_json::json!({ "url": "https://example.com/x.png" });
        let out = extract_cf_image_payload(&url).expect("url 字段应透传");
        assert_eq!(out["data"][0]["url"], "https://example.com/x.png");

        let unknown = serde_json::json!({ "success": false, "errors": [{"message": "boom"}] });
        match extract_cf_image_payload(&unknown) {
            Err(BridgeError::UpstreamDecode(msg)) => {
                assert!(msg.contains("unrecognized image response body"));
            }
            other => panic!("未知 body 必须是 UpstreamDecode，实际：{other:?}"),
        }
    }

    /// ★verifier 终局项：`complete`/`embed` 的 200 未知体不再假成功——
    /// 与 chat 同口径（UpstreamDecode），content 为 null 的合法形状仍放行。
    #[test]
    fn cf_completion_unknown_body_is_upstream_decode() {
        let ok = serde_json::json!({ "choices": [{ "text": "hi" }] });
        assert_eq!(cf_text_or_decode(&ok, "completion").unwrap(), "hi");
        // choices 存在但 content 为 null（纯 tool_calls 等）：合法空文本
        let empty = serde_json::json!({ "choices": [{ "message": { "content": null } }] });
        assert_eq!(cf_text_or_decode(&empty, "completion").unwrap(), "");
        let response = serde_json::json!({ "response": "from worker" });
        assert_eq!(
            cf_text_or_decode(&response, "completion").unwrap(),
            "from worker"
        );
        // 未知 200 体：必须报错，不能吞成空串
        let unknown = serde_json::json!({ "success": false, "errors": [{"message": "boom"}] });
        match cf_text_or_decode(&unknown, "completion") {
            Err(BridgeError::UpstreamDecode(msg)) => {
                assert!(
                    msg.contains("unrecognized completion response body"),
                    "{msg}"
                );
            }
            other => panic!("未知 200 体必须 UpstreamDecode，实际：{other:?}"),
        }
    }

    /// P1-1：流内 error 帧不得被静默丢弃（旧实现四字段全 None → return None，
    /// 下游按正常收尾发 [DONE] 并扣费）。
    #[test]
    fn cf_stream_error_frame_is_err_not_dropped() {
        let parsed = parse_openai_chunk(
            r#"{"error":{"message":"worker boom","type":"internal_error"}}"#,
            "id",
            "m",
        )
        .expect("error 帧必须被识别");
        match parsed {
            Err(BridgeError::UpstreamStatus {
                status,
                message,
                parsed,
                ..
            }) => {
                assert_eq!(status, 502);
                assert!(message.contains("worker boom"), "{message}");
                assert_eq!(
                    parsed.expect("结构化错误").kind.as_deref(),
                    Some("internal_error")
                );
            }
            other => panic!("流内 error 帧必须转 Err，实际：{other:?}"),
        }
        // 反向对照：常规增量帧仍 Ok
        let ok = parse_openai_chunk(r#"{"choices":[{"delta":{"content":"hi"}}]}"#, "id", "m")
            .expect("常规帧存在")
            .expect("常规帧不是错误");
        assert_eq!(ok.delta.content.as_deref(), Some("hi"));
    }

    /// ★verifier 终局项：embeddings 200 未知体/无向量 → UpstreamDecode。
    #[test]
    fn cf_embeddings_unknown_body_or_no_vectors_is_upstream_decode() {
        let ok = serde_json::json!({
            "data": [{ "index": 0, "embedding": [0.1, 0.2] }]
        });
        let parsed = parse_cf_embeddings(&ok).expect("合法 data 数组应解析");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].embedding, vec![0.1, 0.2]);

        let unknown = serde_json::json!({ "success": false });
        match parse_cf_embeddings(&unknown) {
            Err(BridgeError::UpstreamDecode(msg)) => {
                assert!(
                    msg.contains("unrecognized embeddings response body"),
                    "{msg}"
                );
            }
            other => panic!("未知 200 体必须 UpstreamDecode，实际：{other:?}"),
        }
        // data 存在但没有任何向量（如 base64 编码）：同样不许假成功
        let no_vectors = serde_json::json!({ "data": [{ "index": 0, "embedding": "AAAA" }] });
        match parse_cf_embeddings(&no_vectors) {
            Err(BridgeError::UpstreamDecode(msg)) => {
                assert!(msg.contains("contained no vectors"), "{msg}");
            }
            other => panic!("无向量必须 UpstreamDecode，实际：{other:?}"),
        }
    }
}
