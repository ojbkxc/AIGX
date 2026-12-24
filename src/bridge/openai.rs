//! OpenAI 兼容 Bridge — 对接第三方 OpenAI 兼容上游（DeepSeek/OpenRouter/Together 等）。
//!
//! 参照 aisix provider-openai 的 wire-shape 适配 + VFaka PaymentProvider trait 模式
//! （统一 trait 抽象，每个上游一个实现）。复用 bridge::mod 中已定义的 Bridge trait。
//!
//! 该 Bridge 持有上游 base_url 与 api_key，将归一化 ChatFormat 转为 OpenAI chat.completions
//! 请求体，执行 HTTP 调用，解析响应。流式响应转为 ChatChunk 流。

use async_trait::async_trait;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

use super::{
    apply_conditional_bearer, is_length_finish, Bridge, BridgeContext, BridgeError, ChatChunk,
    ChatChunkStream, ChatFormat, ChatMessage, ChatResponse, EmbeddingRequest, EmbeddingResponse,
    FinishReason, ImageEditFormPart, RerankRequest, RerankResponse, RerankResult,
    ResponsesPassthrough, Role, UpstreamWire, UsageStats,
};

/// 上游鉴权方式。
///
/// 大部分供应商是 `Bearer`（API Key 或 JWT 同形）；登录态型供应商
/// （Cline / Qoder / Trae 等）用 Cookie 或「专用请求头 + 凭证模板」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    /// `Authorization: Bearer {credential}`（默认）
    Bearer,
    /// 凭证原样作为 `Cookie` 头发送（登录态抓包得到的整段 cookie）
    #[allow(dead_code)] // 登录态供应商运行时未接线（仅单测构造，见 with_session_auth）
    Cookie,
    /// 只用自定义请求头（凭证已由模板注入到具体头里）
    #[allow(dead_code)] // 同上（仅单测构造）
    Headers,
}

/// OpenAI 兼容上游 Bridge。
///
/// 每个 Channel（openai_compatible 类型）对应一个 OpenaiCompatibleBridge 实例。
/// 由 ChannelStore 在调度时构造（或缓存）。
///
/// 性能：`client` 由调用方共享传入（AppState.http_client），避免每次请求新建
/// reqwest::Client（含连接池/TLS 握手开销）。reqwest::Client 内部已基于 Arc，
/// clone 廉价。
pub struct OpenaiCompatibleBridge {
    base_url: String,
    api_key: String,
    client: reqwest::Client,
    auth_mode: AuthMode,
    /// 登录态型供应商要求的专用请求头（已做凭证模板替换）
    session_headers: Vec<(String, String)>,
    /// 对话路径覆盖（登录态型供应商的私有接口路径）；空 = `/chat/completions`
    chat_path: Option<String>,
    /// 上游**只接受流式**对话请求（会话供应商如 workbuddy）：非流式入口
    /// `chat()` 改发流式再本地聚合成一个响应，见 [`Self::chat_via_stream_aggregation`]。
    force_stream_aggregate: bool,
    request_only: bool,
    /// 渠道级上游特判（预置供应商写入；缺省 = 无特判）
    quirks: crate::channel::ChannelQuirks,
}

impl OpenaiCompatibleBridge {
    /// 构造 Bridge，复用外部传入的 `reqwest::Client`（推荐从 AppState.http_client 取）。
    pub fn with_client(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        client: reqwest::Client,
    ) -> Self {
        Self {
            // 归一化 base_url：去掉末尾斜杠；若不带路径（host 直连，如
            // `https://cf-ai-gw.pages.dev`）则自动补 `/v1`，与 OpenAI SDK 约定一致，
            // 避免构造出 `https://host/chat/completions`（上游 404）。
            base_url: normalize_base_url(base_url.into()),
            api_key: api_key.into(),
            client,
            auth_mode: AuthMode::Bearer,
            session_headers: Vec::new(),
            chat_path: None,
            force_stream_aggregate: false,
            request_only: false,
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    /// Protected channels leave all retries to the request budget.
    pub(crate) fn with_request_only(mut self, enabled: bool) -> Self {
        self.request_only = enabled;
        self
    }

    /// 挂上渠道级特判（urlSuffix / 静态头 / OpenCode 客户端伪装）。
    pub fn with_quirks(mut self, quirks: crate::channel::ChannelQuirks) -> Self {
        self.quirks = quirks;
        self
    }

    /// 标记「该上游只接受流式对话请求」：`chat()`（非流式入口）改发流式并在
    /// 本地聚合成一个非流式响应，对下游语义不变。
    #[allow(dead_code)] // 仅单测使用：登录态/聚合供应商运行时未接线
    pub fn with_force_stream_aggregate(mut self, on: bool) -> Self {
        self.force_stream_aggregate = on;
        self
    }

    /// 构造「登录态型供应商」Bridge：Cookie / 专用请求头鉴权。
    ///
    /// `credential` 为用户粘贴的 Cookie 或 JWT；`headers` 中的 `{credential}`
    /// 占位符会被替换成凭证明文（账号级额外头已在调用方合并进来）。
    #[allow(dead_code)] // 仅单测使用：登录态供应商运行时未接线
    pub fn with_session_auth(
        base_url: impl Into<String>,
        credential: impl Into<String>,
        client: reqwest::Client,
        auth_mode: AuthMode,
        headers: Vec<(String, String)>,
        chat_path: Option<String>,
    ) -> Self {
        let credential = credential.into();
        let params: Vec<(String, String)> = headers
            .into_iter()
            .map(|(name, value)| (name, value.replace("{credential}", &credential)))
            .collect();
        let chat_path = chat_path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        // 归一化 base_url 只在**未显式给出对话路径**时进行：此时按 OpenAI SDK
        // 约定给裸 host 补 `/v1`（`https://host` → `https://host/v1`）。
        //
        // 一旦显式给了 `chat_path`（workbuddy 的 `/v2/chat/completions`、
        // modelscope 的 `/api/v1/chat/completions` 等），**路径才是权威** ——
        // 再补 `/v1` 会拼出 `https://copilot.tencent.com/v1/v2/chat/completions`，
        // 上游直接 404（实测 `{"error_msg":"404 Route Not Found"}`）。
        let base_url = if chat_path.is_some() {
            base_url.into().trim().trim_end_matches('/').to_string()
        } else {
            normalize_base_url(base_url.into())
        };
        Self {
            base_url,
            api_key: credential,
            client,
            auth_mode,
            session_headers: params,
            chat_path,
            force_stream_aggregate: false,
            request_only: false,
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    fn chat_url(&self) -> String {
        let url = if let Some(path) = &self.chat_path {
            // 绝对路径覆盖：`/api/chat` → `<base>/api/chat`
            format!(
                "{}/{}",
                self.base_url.trim_end_matches('/'),
                path.trim_start_matches('/')
            )
        } else {
            format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
        };
        self.quirks.append_suffix(&url)
    }

    /// Responses API 端点。与 chat_url 同规则：渠道 base_url 习惯上已含
    /// `/v1` 前缀（chat 拼接 `/chat/completions`），此处对称拼接
    /// `/responses`，避免对已含 `/v1` 的 base_url 重复拼出
    /// `/v1/v1/responses`（SDK 双前缀问题，参考 aisix build_v1_url）。
    fn responses_url(&self) -> String {
        self.quirks.append_suffix(&format!(
            "{}/responses",
            self.base_url.trim_end_matches('/')
        ))
    }

    fn completions_url(&self) -> String {
        self.quirks.append_suffix(&format!(
            "{}/completions",
            self.base_url.trim_end_matches('/')
        ))
    }

    fn images_url(&self) -> String {
        self.quirks.append_suffix(&format!(
            "{}/images/generations",
            self.base_url.trim_end_matches('/')
        ))
    }

    fn images_edits_url(&self) -> String {
        self.quirks.append_suffix(&format!(
            "{}/images/edits",
            self.base_url.trim_end_matches('/')
        ))
    }

    /// 按鉴权方式附加请求头：
    /// - `Bearer`：空密钥不发送 Authorization（见 `apply_conditional_bearer`）
    /// - `Cookie`：凭证原样放进 `Cookie` 头
    /// - `Headers`：只用登录态供应商要求的专用头
    ///
    /// 之后再叠加渠道级静态头（`quirks.headers`，同名覆盖），OpenCode 伪装
    /// 在 `apply_emulation` 里单独处理（它需要请求体参与）。
    fn auth_conditional(&self, mut req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        for (name, value) in &self.session_headers {
            req = req.header(name.as_str(), value.as_str());
        }
        let req = match self.auth_mode {
            AuthMode::Bearer => apply_conditional_bearer(req, &self.api_key),
            AuthMode::Cookie => {
                if self.api_key.is_empty() {
                    req
                } else {
                    req.header("cookie", &self.api_key)
                }
            }
            AuthMode::Headers => req,
        };
        self.quirks.apply_headers(req)
    }

    /// OpenCode 客户端伪装：按官方 CLI 形状补齐出站头与请求体。
    ///
    /// 只在 `quirks.client_emulation = "opencode"` 且**非 Go 面**时生效
    /// （Go 面按端点判，只补会话头 —— 见 `channel::emulation`）。
    /// 返回补齐后的请求体（非伪装路径原样返回）。
    fn apply_emulation(&self, mut body: Value) -> (reqwest::RequestBuilder, Value) {
        if !self.quirks.emulates_opencode() {
            return (
                self.auth_conditional(self.client.post(self.chat_url())),
                body,
            );
        }
        let go_face = crate::channel::emulation::is_opencode_go_endpoint(&self.base_url);
        let session = crate::channel::emulation::session_id(
            &crate::channel::emulation::conversation_seed(&body),
        );
        let mut headers: Vec<(String, String)> = Vec::new();
        if go_face {
            crate::channel::emulation::apply_go_headers(&mut headers, &session);
        } else {
            crate::channel::emulation::apply_headers(&mut headers, &self.api_key, &session);
            crate::channel::emulation::ensure_agent_shape(&mut body);
        }
        let mut req = self.client.post(self.chat_url());
        for (name, value) in &headers {
            req = req.header(name.as_str(), value.as_str());
        }
        req = self.quirks.apply_headers(req);
        (req, body)
    }

    /// 发流式请求并在本地聚合成一个非流式响应。
    ///
    /// 只为 OpenCode 免费档：上游拒绝非流式请求（`stream: true` 是过检条件
    /// 之一），而下游调用的是 `chat()`。聚合口径与下游 SSE 聚合器一致：
    /// 文本 / 推理 / 工具调用按 index 拼接，usage 取终帧。
    async fn chat_via_stream_aggregation(
        &self,
        req: &ChatFormat,
        upstream_model: &str,
    ) -> Result<ChatResponse, BridgeError> {
        let mut stream = self
            .chat_stream_impl(
                req,
                upstream_model,
                &BridgeContext::new("aggregate", upstream_model),
            )
            .await?;
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut calls: std::collections::BTreeMap<usize, super::ToolCall> =
            std::collections::BTreeMap::new();
        let mut usage = super::UsageStats::default();
        let mut finish = super::FinishReason::Stop;
        let mut id = String::new();
        let mut model = upstream_model.to_string();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if !chunk.id.is_empty() {
                id = chunk.id.clone();
            }
            if !chunk.model.is_empty() {
                model = chunk.model.clone();
            }
            if let Some(text) = chunk.delta.content {
                content.push_str(&text);
            }
            if let Some(text) = chunk.delta.reasoning {
                reasoning.push_str(&text);
            }
            if let Some(deltas) = chunk.delta.tool_calls {
                for delta in deltas {
                    let entry = calls.entry(delta.index).or_default();
                    if let Some(call_id) = delta.id {
                        entry.id = call_id;
                    }
                    if let Some(name) = delta.function_name {
                        entry.function_name = name;
                    }
                    if let Some(args) = delta.arguments {
                        entry.arguments.push_str(&args);
                    }
                }
            }
            if let Some(reason) = chunk.finish_reason {
                finish = reason;
            }
            if let Some(stats) = chunk.usage {
                usage = stats;
            }
        }
        let tool_calls: Vec<super::ToolCall> = calls
            .into_values()
            .map(|mut call| {
                call.arguments = super::tool_repair::repair_tool_arguments(&call.arguments);
                call
            })
            .collect();
        let mut message = ChatMessage {
            role: Role::Assistant,
            content: if content.is_empty() {
                None
            } else {
                Some(content)
            },
            content_blocks: None,
            name: None,
            tool_call_id: None,
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            reasoning: if reasoning.is_empty() {
                None
            } else {
                Some(reasoning)
            },
        };
        // 空 content 兜底：下游 OpenAI 客户端对 `content: null` 且无工具的
        // 响应会报错，与 SSE 聚合器的处置保持一致
        if message.content.is_none() && message.tool_calls.is_none() {
            message.content = Some(String::new());
        }
        Ok(ChatResponse {
            id: if id.is_empty() {
                format!("chatcmpl-{}", uuid::Uuid::new_v4())
            } else {
                id
            },
            model,
            message,
            finish_reason: finish,
            usage,
        })
    }

    /// 将 ChatFormat 转为 OpenAI 请求体。`model` 为上游真实模型名（可被调用方覆盖）。
    fn build_body(&self, req: &ChatFormat, model: &str) -> Value {
        let messages: Vec<Value> = req
            .messages
            .iter()
            .map(|m| {
                let role = match m.role {
                    Role::System => "system",
                    Role::User => "user",
                    Role::Assistant => "assistant",
                    Role::Tool => "tool",
                };
                // 优先转发 content_blocks（vision/多模态 typed-block 数组），
                // 否则用 content（含 None → null，保留 OpenAI assistant
                // with tool_calls 的 content:null 历史回放形状）。
                // Map 直建：替代每条消息 json! 建树的逐字段 Map 分配
                let mut msg = serde_json::Map::with_capacity(4);
                msg.insert("role".to_string(), Value::String(role.to_string()));
                msg.insert(
                    "content".to_string(),
                    match &m.content_blocks {
                        Some(blocks) => Value::Array(blocks.clone()),
                        None => m.content.clone().map(Value::String).unwrap_or(Value::Null),
                    },
                );
                if let Some(tid) = &m.tool_call_id {
                    msg.insert("tool_call_id".to_string(), Value::String(tid.clone()));
                }
                if let Some(tool_calls) = &m.tool_calls {
                    msg.insert(
                        "tool_calls".to_string(),
                        Value::Array(
                            tool_calls
                                .iter()
                                .map(|tc| {
                                    let mut f = serde_json::Map::with_capacity(2);
                                    f.insert(
                                        "name".to_string(),
                                        Value::String(tc.function_name.clone()),
                                    );
                                    f.insert(
                                        "arguments".to_string(),
                                        Value::String(tc.arguments.clone()),
                                    );
                                    let mut item = serde_json::Map::with_capacity(3);
                                    item.insert("id".to_string(), Value::String(tc.id.clone()));
                                    item.insert(
                                        "type".to_string(),
                                        Value::String("function".into()),
                                    );
                                    item.insert("function".to_string(), Value::Object(f));
                                    Value::Object(item)
                                })
                                .collect(),
                        ),
                    );
                }
                Value::Object(msg)
            })
            .collect();

        // Map 直建 + 预分配：旧路径每个 json!() 条件插入都新建一棵 Map
        // （每请求 ~12 次），此处按已知字段数一次分配；字段形状与 json!
        // 逐字段一致（含透传 extra 覆盖写）。
        let mut body = serde_json::Map::with_capacity(16);
        body.insert("model".to_string(), Value::String(model.to_string()));
        body.insert("messages".to_string(), Value::Array(messages));
        body.insert("stream".to_string(), Value::Bool(req.stream));
        if let Some(tools) = &req.tools {
            body.insert("tools".to_string(), Value::Array(tools.clone()));
        }
        if let Some(tool_choice) = &req.tool_choice {
            body.insert("tool_choice".to_string(), tool_choice.clone());
        }
        if let Some(effort) = &req.reasoning_effort {
            body.insert(
                "reasoning_effort".to_string(),
                Value::String(effort.clone()),
            );
        }
        if let Some(web) = &req.web_search_options {
            body.insert("web_search_options".to_string(), web.clone());
        }
        if let Some(mt) = req.max_tokens {
            body.insert("max_tokens".to_string(), Value::Number(mt.into()));
        }
        if let Some(t) = req.temperature {
            body.insert("temperature".to_string(), Value::from(t));
        }
        if let Some(p) = req.top_p {
            body.insert("top_p".to_string(), Value::from(p));
        }
        if let Some(stop) = &req.stop {
            body.insert(
                "stop".to_string(),
                Value::Array(stop.iter().map(|s| Value::String(s.clone())).collect()),
            );
        }
        if let Some(extra) = &req.extra {
            if let Some(obj) = extra.as_object() {
                for (k, v) in obj {
                    body.insert(k.clone(), v.clone());
                }
            }
        }
        // 渠道级自定义请求体（quirks.extra_body，自定义 provider 的 extraBody）：
        // default = 只补缺失/null，override = 强制覆盖；受保护键由基类型跳过。
        let mut body = Value::Object(body);
        self.quirks.apply_extra_body(&mut body);
        body
    }
}

/// B-07：流式请求确保带 `stream_options.include_usage=true`。
///
/// OpenAI 兼容上游只有收到该字段才会在流尾发 usage 终帧；此前本桥只在
/// `extra` 里被动透传（数据面仅当客户端自己带了才带，账号池 chat_test 则
/// 完全没带），导致 `ChatChunk.usage` 恒 None，调用方只能自报估算
/// （尾帧 estimated=true）。数据面 chat.rs 与 bridge/session/codearts.rs
/// 都已有无条件注入先例。
///
/// 只在**流式**入口（`chat_stream_impl`）调用，且调用方显式给了
/// `stream_options` 时以调用方为准；非流式不注入（上游会当非法参数）。
fn ensure_include_usage(body: &mut Value) {
    let Some(obj) = body.as_object_mut() else {
        return;
    };
    if !obj.contains_key("stream_options") {
        obj.insert(
            "stream_options".to_string(),
            serde_json::json!({ "include_usage": true }),
        );
    }
}

impl OpenaiCompatibleBridge {
    /// chat 的实际实现；`model` 为上游模型名（failover 可覆盖），消息体按引用共享。
    async fn chat_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let mut body = self.build_body(req, model);
        body["stream"] = serde_json::json!(false);

        // OpenCode 免费档只接受流式请求（见 channel::emulation）；会话供应商
        // 里也有只收流式的家（workbuddy，见 registry::requires_stream）——
        // 两者都改发流式再在本地聚合成一个响应，对下游仍是「非流式」语义。
        if self.force_stream_aggregate
            || (self.quirks.emulates_opencode()
                && !crate::channel::emulation::is_opencode_go_endpoint(&self.base_url))
        {
            return self.chat_via_stream_aggregation(req, model).await;
        }

        let (request, body) = self.apply_emulation(body);
        let resp = crate::debug_traffic::traced(
            request
                .timeout(crate::bridge::nonstream_request_timeout())
                .json(&body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        // 200 成功体形状校验（P1-2，与 CF 桥 `cf_text_or_decode` 同口径）：
        // `choices` 数组都不存在说明这是协议漂移/错误体混进 200（如
        // `{"error":{…}}`）—— 旧实现 `unwrap_or("")` + `FinishReason::Stop`
        // 会把错误体吞成「空助手消息成功」。
        if json.get("choices").and_then(|c| c.as_array()).is_none() {
            return Err(BridgeError::UpstreamDecode(
                "openai-compatible upstream returned a 200 body without a 'choices' array".into(),
            ));
        }

        let id = json
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("chatcmpl")
            .to_string();
        let model = json
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or(model)
            .to_string();

        let message = {
            let content = json
                .get("choices")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string();
            let tool_calls = json
                .get("choices")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("message"))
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
                    // 对上游返回的参数做健壮化，保证下游拿到合法 JSON
                    calls
                        .into_iter()
                        .map(|mut tc| {
                            tc.arguments = super::tool_repair::repair_tool_arguments(&tc.arguments);
                            tc
                        })
                        .collect()
                });
            let reasoning = json
                .get("choices")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("reasoning_content"))
                .or_else(|| {
                    json.get("choices")
                        .and_then(|c| c.get(0))
                        .and_then(|c| c.get("message"))
                        .and_then(|m| m.get("reasoning"))
                })
                .and_then(|r| r.as_str())
                .map(String::from);
            let mut msg = ChatMessage::assistant(content);
            msg.reasoning = reasoning;
            msg.tool_calls = tool_calls;
            msg
        };

        let finish_reason = json
            .get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("finish_reason"))
            .and_then(|f| f.as_str())
            .map(parse_finish_reason)
            .unwrap_or(FinishReason::Stop);

        let usage = parse_usage(&json);

        Ok(ChatResponse {
            id,
            model,
            message,
            finish_reason,
            usage,
        })
    }

    /// chat_stream 的实际实现；语义同 [`OpenaiCompatibleBridge::chat_impl`]。
    async fn chat_stream_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        let mut body = self.build_body(req, model);
        body["stream"] = serde_json::json!(true);
        // B-07：流式请求默认索取 usage 终帧（调用方显式配置优先）。
        ensure_include_usage(&mut body);

        let (request, body) = self.apply_emulation(body);
        // 流式请求改用宽松的总超时（详见 `bridge::stream_request_timeout`）：
        // 共享 client 的 300s 是累计上限，会掐断长流；响应头等待与 body 空闲
        // 分别由 `send_stream_request` / `idle_timeout_stream` 约束。
        let resp = crate::bridge::send_stream_request(crate::debug_traffic::traced(
            request
                .timeout(crate::bridge::stream_request_timeout())
                .json(&body),
            ctx,
        ))
        .await?;
        crate::debug_traffic::traced_response(&resp, ctx);

        // B-07 兜底：个别老 vLLM/自建网关不识别 `stream_options` 直接 400。
        // 与 chat_test 直连路径（legacy.rs 的同款兜底）对齐：只在「请求确实带了
        // stream_options 且上游返回 400」时去掉该字段**单次**重试；重试仍失败
        // 则保留原 400 响应走统一错误分支（不无限重试）。
        let resp = if !self.request_only
            && resp.status() == reqwest::StatusCode::BAD_REQUEST
            && body.get("stream_options").is_some()
        {
            let mut stripped = body.clone();
            if let Some(obj) = stripped.as_object_mut() {
                obj.remove("stream_options");
            }
            // 重新走 emulation（模拟头/会话与 body 整形可能依赖字段），保证
            // 重试请求与首请求除 stream_options 外完全一致。
            let (retry_req, retry_body) = self.apply_emulation(stripped);
            match crate::bridge::send_stream_request(crate::debug_traffic::traced(
                retry_req
                    .timeout(crate::bridge::stream_request_timeout())
                    .json(&retry_body),
                ctx,
            ))
            .await
            {
                Ok(retry) => {
                    crate::debug_traffic::traced_response(&retry, ctx);
                    if retry.status().is_success() {
                        tracing::warn!(
                            "bridge 上游 400（疑似不识别 stream_options），去字段重试成功: {}",
                            self.base_url
                        );
                        retry
                    } else {
                        resp
                    }
                }
                Err(e) => {
                    tracing::warn!(
                        "bridge stream_options 重试发送失败: {e}，保留原 400 响应: {}",
                        self.base_url
                    );
                    resp
                }
            }
        } else {
            resp
        };

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let id = format!("chatcmpl-{}", uuid::Uuid::new_v4());
        let model = model.to_string();
        let byte_stream = resp.bytes_stream();

        let chunk_stream = futures::stream::unfold(
            (
                byte_stream,
                Vec::<u8>::new(),
                0usize,
                0usize,
                id,
                model,
                false,
                false,
                false,
            ),
            |(
                mut byte_stream,
                mut buf,
                mut start,
                mut scan,
                id,
                model,
                mut started,
                mut ended,
                mut aborted,
            )| async move {
                use futures::StreamExt;
                loop {
                    if aborted {
                        return None;
                    }
                    // start=已消费起点；scan=已扫描上限。不变量：start>0 时 scan==start。
                    // 以字节方式缓冲，多字节 UTF-8 字符跨 chunk 边界不会被截断损坏。
                    // 事件分隔符兼容 \n\n / \r\n\r\n / \r\r（部分上游输出 CRLF 行尾）。
                    let search_at = if scan > start {
                        scan.saturating_sub(3)
                    } else {
                        start
                    };
                    if let Some(end) = crate::sse::find_event_end_bytes_from(&buf, search_at) {
                        // 零拷贝事件切片：直接借用 [start..end] 解析，省去每事件一次
                        // String 分配；仅在遇到非法字节（损坏流）时回退 lossy 重建。
                        let lossy;
                        let event: &str = match std::str::from_utf8(&buf[start..end]) {
                            Ok(s) => s,
                            Err(_) => {
                                lossy = String::from_utf8_lossy(&buf[start..end]).into_owned();
                                &lossy
                            }
                        };
                        // 换行保活帧：开关开启时直接丢（关掉时不做任何解析）
                        let keepalive = crate::config::strip_newline_keepalive()
                            && is_newline_keepalive_event(event);
                        let chunk = if keepalive {
                            None
                        } else {
                            parse_chat_stream_event(event, &id, &model, &mut started)
                        };
                        start = end;
                        scan = end;
                        // 已消费前缀按阈值批量移除，避免逐事件 drain 搬移
                        if start == buf.len() {
                            buf.clear();
                            start = 0;
                            scan = 0;
                        } else if start >= 16 * 1024 {
                            buf.drain(..start);
                            start = 0;
                            scan = 0;
                        }
                        if let Some(chunk) = chunk {
                            ended |= !matches!(&chunk, Ok(frame) if frame.finish_reason.is_none());
                            return Some((
                                chunk,
                                (
                                    byte_stream,
                                    buf,
                                    start,
                                    scan,
                                    id,
                                    model,
                                    started,
                                    ended,
                                    aborted,
                                ),
                            ));
                        }
                        continue;
                    }
                    // 无终结符：记住扫描进度，下次续扫而非从 0 重来
                    scan = buf.len();
                    // 拉取更多数据
                    match byte_stream.next().await {
                        Some(Ok(bytes)) => {
                            buf.extend_from_slice(&bytes);
                            // 上限：自 start 起的未消费残余就是「正在攒的那个事件」，
                            // 上游不发终结符时它会无限增长（OOM）。超限即清空缓冲并终止本流，
                            // 与 SseDecoder 的单事件上限同口径（8MB）。
                            if buf.len() - start > crate::sse::MAX_EVENT_BYTES {
                                tracing::warn!(
                                    "openai stream: 单事件超过 {} 字节上限（{} 字节未等到终结符），终止本流",
                                    crate::sse::MAX_EVENT_BYTES,
                                    buf.len() - start
                                );
                                buf.clear();
                                start = 0;
                                scan = 0;
                                return Some((
                                    Err(BridgeError::UpstreamDecode(format!(
                                        "SSE event exceeds {} bytes without terminator",
                                        crate::sse::MAX_EVENT_BYTES
                                    ))),
                                    (
                                        byte_stream,
                                        buf,
                                        start,
                                        scan,
                                        id,
                                        model,
                                        started,
                                        true,
                                        true,
                                    ),
                                ));
                            }
                        }
                        Some(Err(e)) => {
                            ended = true;
                            aborted = true;
                            buf.clear();
                            start = 0;
                            scan = 0;
                            return Some((
                                Err(BridgeError::Transport(e.to_string())),
                                (
                                    byte_stream,
                                    buf,
                                    start,
                                    scan,
                                    id,
                                    model,
                                    started,
                                    ended,
                                    aborted,
                                ),
                            ));
                        }
                        None => {
                            // 流结束：缓冲区里可能还有**最后一帧没有尾随空行**
                            // （部分上游省略最后的 `\n\n`）。直接丢弃会丢掉终帧
                            // 的 usage / finish_reason，因此这里补解析一次。
                            if start < buf.len() {
                                let lossy;
                                let tail: &str = match std::str::from_utf8(&buf[start..]) {
                                    Ok(s) => s,
                                    Err(_) => {
                                        lossy = String::from_utf8_lossy(&buf[start..]).into_owned();
                                        &lossy
                                    }
                                };
                                let chunk = if crate::config::strip_newline_keepalive()
                                    && is_newline_keepalive_event(tail)
                                {
                                    None
                                } else {
                                    parse_chat_stream_event(tail, &id, &model, &mut started)
                                };
                                buf.clear();
                                start = 0;
                                scan = 0;
                                if let Some(chunk) = chunk {
                                    ended |= !matches!(&chunk, Ok(frame) if frame.finish_reason.is_none());
                                    return Some((
                                        chunk,
                                        (
                                            byte_stream,
                                            buf,
                                            start,
                                            scan,
                                            id,
                                            model,
                                            started,
                                            ended,
                                            aborted,
                                        ),
                                    ));
                                }
                            }
                            // Clean HTTP EOF alone is not an OpenAI SSE completion.
                            // After content, surface the truncation without replaying it.
                            if started && !ended {
                                return Some((
                                    Err(BridgeError::StreamAborted),
                                    (
                                        byte_stream,
                                        buf,
                                        start,
                                        scan,
                                        id,
                                        model,
                                        started,
                                        true,
                                        true,
                                    ),
                                ));
                            }
                            return None;
                        }
                    }
                }
            },
        );

        Ok(Box::pin(chunk_stream))
    }
}

#[async_trait]
impl Bridge for OpenaiCompatibleBridge {
    fn name(&self) -> &'static str {
        "openai_compatible"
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
        ctx: &BridgeContext,
    ) -> Result<EmbeddingResponse, BridgeError> {
        let url = format!("{}/embeddings", self.base_url.trim_end_matches('/'));
        let body = serde_json::json!({
            "model": req.model,
            "input": req.input,
        });
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(&url)).json(&body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        // 200 成功体形状校验（P1-2）：无 `data` 数组 = 协议漂移/错误体混进
        // 200，旧实现 `unwrap_or_default()` 会返回「零向量成功」并按 0 token
        // 计费；`data` 存在但无可解析向量同样不得假成功（与 CF 桥同口径）。
        let Some(data_field) = json.get("data").and_then(|d| d.as_array()) else {
            return Err(BridgeError::UpstreamDecode(
                "openai-compatible upstream returned a 200 body without a 'data' array".into(),
            ));
        };
        let data: Vec<_> = data_field
            .iter()
            .map(|obj| super::EmbeddingObject {
                index: obj.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                embedding: obj
                    .get("embedding")
                    .and_then(|e| e.as_array())
                    .map(|vals| vals.iter().filter_map(|v| v.as_f64()).collect())
                    .unwrap_or_default(),
            })
            .collect();
        // 空输入（`input: []`）返回空 data 是合法的；非空输入却零向量 =
        // 上游假成功（与 CF 桥同口径）。
        if data.is_empty() && !req.input.is_empty() {
            return Err(BridgeError::UpstreamDecode(
                "openai-compatible embeddings response contained no vectors".into(),
            ));
        }

        let prompt_tokens = json
            .get("usage")
            .and_then(|u| u.get("prompt_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let total_tokens = json
            .get("usage")
            .and_then(|u| u.get("total_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        Ok(EmbeddingResponse {
            data,
            usage: super::EmbeddingUsage {
                prompt_tokens,
                total_tokens,
            },
        })
    }

    /// 重排序：POST {base}/rerank，兼容 Cohere/Jina 风格的请求与响应形状。
    ///
    /// 请求体：{model, query, documents: [{content}...], top_n?}；
    /// 响应体：{results: [{index, relevance_score}...], usage?}——
    /// 宽容解析：缺失字段一律默认（index=0 / score=0 / usage=0），
    /// 兼容不同上游把 document 写成纯字符串或 score 字段名不同的变体。
    async fn rerank(
        &self,
        req: &RerankRequest,
        ctx: &BridgeContext,
    ) -> Result<RerankResponse, BridgeError> {
        let url = format!("{}/rerank", self.base_url.trim_end_matches('/'));
        let body = serde_json::json!({
            "model": req.model,
            "query": req.query,
            "documents": req.documents.iter()
                .map(|d| serde_json::json!({ "content": d.content }))
                .collect::<Vec<_>>(),
            "top_n": req.top_n,
        });
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(&url)).json(&body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        // 200 成功体形状校验（P1-2）：无 `results` 数组 = 协议漂移/错误体
        // 混进 200，旧实现 `unwrap_or_default()` 会返回空结果成功。
        let Some(results_field) = json.get("results").and_then(|r| r.as_array()) else {
            return Err(BridgeError::UpstreamDecode(
                "openai-compatible upstream returned a 200 body without a 'results' array".into(),
            ));
        };
        let results: Vec<RerankResult> = results_field
            .iter()
            .map(|obj| RerankResult {
                index: obj.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                relevance_score: obj
                    .get("relevance_score")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0),
            })
            .collect();

        let usage = super::EmbeddingUsage {
            prompt_tokens: json
                .get("usage")
                .and_then(|u| u.get("prompt_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            total_tokens: json
                .get("usage")
                .and_then(|u| u.get("total_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
        };

        Ok(RerankResponse { results, usage })
    }

    /// 文本补全：透传 /completions 请求体，返回 OpenAI 格式结果。
    ///
    /// 与 Chat Completions 不同，text_completion 使用顶层 `prompt` 字段。
    /// body 原样转发给上游的 /completions 端点，上游 2xx 时返回完整 JSON。
    async fn complete(&self, body: &Value, ctx: &BridgeContext) -> Result<Value, BridgeError> {
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(self.completions_url()))
                .json(body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;
        Ok(json)
    }

    /// 图片生成：透传 /images/generations 请求体，返回 OpenAI 格式结果。
    async fn generate_image(
        &self,
        body: &Value,
        ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(self.images_url()))
                .json(body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;
        Ok(json)
    }

    /// 图片编辑：把 handler 解析好的 multipart 表单项重组为上游
    /// `/images/edits` 请求。字段值/文件字节原样转发（model 已由
    /// handler 按渠道映射改写），返回 OpenAI 格式结果。
    async fn edit_image(
        &self,
        parts: &[ImageEditFormPart],
        ctx: &BridgeContext,
    ) -> Result<Value, BridgeError> {
        let mut form = reqwest::multipart::Form::new();
        for part in parts {
            match part {
                ImageEditFormPart::Text { name, value } => {
                    form = form.text(name.clone(), value.clone());
                }
                ImageEditFormPart::File {
                    name,
                    filename,
                    content_type,
                    data,
                } => {
                    // 客户端声明的 content-type 可能畸形（mime_str 拒绝），
                    // 退回 application/octet-stream 重建，文件字节不受影响。
                    // 注：`Part::bytes` 的入参约束是 `Into<Cow<'static, [u8]>>`，
                    // 而 `bytes::Bytes` 没有实现该转换 —— 必须显式 `to_vec()`。
                    let file_part = reqwest::multipart::Part::bytes(data.to_vec())
                        .file_name(filename.clone())
                        .mime_str(content_type)
                        .unwrap_or_else(|_| {
                            reqwest::multipart::Part::bytes(data.to_vec())
                                .file_name(filename.clone())
                                .mime_str("application/octet-stream")
                                .expect("octet-stream is a valid mime type")
                        });
                    form = form.part(name.clone(), file_part);
                }
            }
        }
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(self.images_edits_url()))
                .multipart(form),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;
        Ok(json)
    }
    ///
    /// body（含 model/input/stream 等全部字段）不重写、不增删，
    /// 上游 2xx 时非流式返回完整 JSON、流式返回 SSE 原始字节流；
    /// 非流式默认共享 Client 的 120s 请求超时（与 chat 一致）。
    async fn responses_passthrough(
        &self,
        body: &Value,
        stream: bool,
        ctx: &BridgeContext,
    ) -> Result<ResponsesPassthrough, BridgeError> {
        // 渠道级自定义请求体（quirks.extra_body）同样作用于 Responses 透传：
        // 与 chat 路径共用同一套 default/override 语义；无 extraBody 时零拷贝。
        let owned_body;
        let body = if self.quirks.has_extra_body() {
            let mut value = body.clone();
            self.quirks.apply_extra_body(&mut value);
            owned_body = value;
            &owned_body
        } else {
            body
        };
        let resp = crate::debug_traffic::traced(
            self.auth_conditional(self.client.post(self.responses_url()))
                .json(body),
            ctx,
        )
        .send()
        .await
        .map_err(|e| super::transport_error(&e))?;
        crate::debug_traffic::traced_response(&resp, ctx);

        if !resp.status().is_success() {
            return Err(super::capture_upstream_error_http(
                ctx,
                resp.status(),
                resp,
                UpstreamWire::OpenAI,
                parse_openai_error,
            )
            .await);
        }

        if stream {
            // 上游未声明 `text/event-stream` 时按前缀探测决定按 SSE 回放还是按
            // JSON 解析（对齐 A2A 5b07f27e）。某些上游（Codex 订阅 / 中转代理）
            // 返回 SSE 流却省略或改写了 Content-Type；只信请求的 `stream` 布尔会
            // 把 JSON 当 SSE 透传（客户端解析失败），或把 SSE 当 JSON 缓冲到 EOF。
            // 先取 Content-Type 判定（`bytes_stream` 按值消费 resp，之后拿不到头）。
            let kind = responses_stream_kind(resp.headers());
            let byte_stream = resp
                .bytes_stream()
                .map(|chunk| chunk.map_err(|e| BridgeError::Transport(e.to_string())))
                .boxed();
            match kind {
                Some(ResponsesStreamKind::Json) => {
                    // 上游声明了非 SSE 的 Content-Type（如 application/json）：
                    // 直接按 JSON 解析返回，不走流式。
                    let json = collect_responses_json(byte_stream).await?;
                    Ok(ResponsesPassthrough::Json(json))
                }
                Some(ResponsesStreamKind::Sse) => {
                    // 上游声明了 SSE：原样透传（保留 wire 格式）。
                    Ok(ResponsesPassthrough::Stream(byte_stream))
                }
                None => {
                    // 未声明 / 声明不明：peek 前缀判定（不多读不丢字节）。
                    peek_responses_stream(byte_stream).await
                }
            }
        } else {
            let json: Value = resp
                .json()
                .await
                .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;
            Ok(ResponsesPassthrough::Json(json))
        }
    }
}

/// Responses 流式响应的判定类别（由 `Content-Type` 或前缀探测得出）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResponsesStreamKind {
    Sse,
    Json,
}

/// 按上游 `Content-Type` 给出确定判定；未声明/不明返回 `None`（交给前缀探测）。
fn responses_stream_kind(headers: &reqwest::header::HeaderMap) -> Option<ResponsesStreamKind> {
    let content_type = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })?;
    match content_type.as_str() {
        "text/event-stream" => Some(ResponsesStreamKind::Sse),
        // 明确的非 SSE 文本/JSON 类型：按 JSON 处理
        "application/json" | "text/json" | "application/problem+json" => {
            Some(ResponsesStreamKind::Json)
        }
        _ => None,
    }
}

/// 把字节流收拢成 JSON（上游声明了非 SSE 的 Content-Type 但请求要求流式）。
async fn collect_responses_json(
    mut stream: futures::stream::BoxStream<'static, Result<bytes::Bytes, BridgeError>>,
) -> Result<Value, BridgeError> {
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        buf.extend_from_slice(&chunk);
        if buf.len() > crate::sse::MAX_EVENT_BYTES {
            return Err(BridgeError::UpstreamDecode(format!(
                "Responses 非 SSE 响应体超过 {} 字节上限",
                crate::sse::MAX_EVENT_BYTES
            )));
        }
    }
    serde_json::from_slice::<Value>(&buf).map_err(|e| BridgeError::UpstreamDecode(e.to_string()))
}

/// 上游未声明 SSE 时的前缀探测（对齐 A2A 5b07f27e `native/sniff.rs`）。
///
/// 预读**最小必要前缀**判定是 SSE 还是 JSON，并把已读字节原样回放（不多读、
/// 不丢字节）：SSE 走 [`ResponsesPassthrough::Stream`] 原样透传；JSON 收拢后走
/// [`ResponsesPassthrough::Json`]。
///
/// peek 受现有**首事件超时**约束（`sse_first_event_deadline`）：`responses_passthrough`
/// 的返回发生在 `first_event_or_timeout` 之前，若不在这里设上限，上游不发任何
/// 字节时 peek 会一直挂住（外层守卫拿不到流，超时永远不触发）。
async fn peek_responses_stream(
    mut stream: futures::stream::BoxStream<'static, Result<bytes::Bytes, BridgeError>>,
) -> Result<ResponsesPassthrough, BridgeError> {
    const MAX_PEEK: usize = 16 * 1024;
    let deadline = crate::bridge::sse_first_event_deadline();
    let mut peeked: Vec<bytes::Bytes> = Vec::new();
    let mut prefix: Vec<u8> = Vec::new();
    let kind = match tokio::time::timeout(
        deadline,
        peek_prefix_loop(&mut stream, &mut peeked, &mut prefix, MAX_PEEK),
    )
    .await
    {
        Ok(kind) => kind,
        Err(_) => {
            return Err(BridgeError::Timeout {
                elapsed_ms: deadline.as_millis() as u64,
                cause: "Responses 响应前缀未在等待上限内到达，上游疑似挂起".into(),
            });
        }
    };
    let replayed = futures::stream::iter(peeked.into_iter().map(Ok)).chain(stream);
    match kind {
        PrefixKind::Sse | PrefixKind::NeedMore => {
            Ok(ResponsesPassthrough::Stream(Box::pin(replayed)))
        }
        PrefixKind::Json => {
            let json = collect_responses_json(Box::pin(replayed)).await?;
            Ok(ResponsesPassthrough::Json(json))
        }
    }
}

/// peek 主循环：逐块预读直至前缀可判定、流结束或达到 `MAX_PEEK`。
async fn peek_prefix_loop(
    stream: &mut futures::stream::BoxStream<'static, Result<bytes::Bytes, BridgeError>>,
    peeked: &mut Vec<bytes::Bytes>,
    prefix: &mut Vec<u8>,
    max_peek: usize,
) -> PrefixKind {
    loop {
        match stream.next().await {
            Some(Ok(chunk)) => {
                if chunk.is_empty() {
                    continue;
                }
                let remain = max_peek.saturating_sub(prefix.len());
                if remain > 0 {
                    prefix.extend_from_slice(&chunk[..chunk.len().min(remain)]);
                }
                peeked.push(chunk);
                match classify_responses_prefix(prefix) {
                    PrefixKind::Sse => return PrefixKind::Sse,
                    PrefixKind::Json => return PrefixKind::Json,
                    PrefixKind::NeedMore => {
                        if prefix.len() >= max_peek {
                            // 前缀足够长仍判不出 SSE：按 JSON 处理（收拢后解析，
                            // 解析失败会给出明确错误）。
                            return PrefixKind::Json;
                        }
                    }
                }
            }
            // 首块即错误 / 上游空流：原样回放，交给下游（首事件守卫）处理。
            Some(Err(_)) | None => return PrefixKind::NeedMore,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrefixKind {
    Sse,
    Json,
    NeedMore,
}

const UTF8_BOM: &[u8] = b"\xEF\xBB\xBF";

/// 判定 Responses 响应前缀属于 SSE 还是 JSON（纯函数，便于单测）。
///
/// 允许前导空行（`\n` / `\r\n`）与 UTF-8 BOM；`event:` / `data:`（后跟 `{`）
/// 前缀 → SSE；`{` / `[` → JSON；无法判定（前缀不足）→ `NeedMore`。
fn classify_responses_prefix(buf: &[u8]) -> PrefixKind {
    if buf.is_empty() {
        return PrefixKind::NeedMore;
    }
    // 前缀可能是半个 BOM
    if buf.len() < UTF8_BOM.len() && UTF8_BOM.starts_with(buf) {
        return PrefixKind::NeedMore;
    }
    let mut pos = if buf.starts_with(UTF8_BOM) {
        UTF8_BOM.len()
    } else {
        0
    };
    loop {
        // 跳过前导空行（`\n` 或 `\r\n`）
        while pos < buf.len() {
            match buf[pos] {
                b'\n' => pos += 1,
                b'\r' => {
                    if pos + 1 >= buf.len() {
                        return PrefixKind::NeedMore;
                    }
                    if buf[pos + 1] == b'\n' {
                        pos += 2;
                    } else {
                        return PrefixKind::Json;
                    }
                }
                b' ' | b'\t' => pos += 1,
                _ => break,
            }
        }
        if pos >= buf.len() {
            return PrefixKind::NeedMore;
        }
        let rem = &buf[pos..];
        // SSE 注释行（保活 `: ...`）：跳过整行继续看下一行
        if rem.starts_with(b":") {
            if let Some(nl) = rem.iter().position(|&b| b == b'\n') {
                pos += nl + 1;
                continue;
            }
            return PrefixKind::NeedMore;
        }
        if rem.starts_with(b"event:") || rem.starts_with(b"data:") || rem.starts_with(b"id:") {
            return PrefixKind::Sse;
        }
        // 前缀可能是某个关键字的开头（如只读到 `da`）→ 继续等
        for keyword in [&b"event:"[..], &b"data:"[..], &b"id:"[..], &b":"[..]] {
            if keyword.starts_with(rem) {
                return PrefixKind::NeedMore;
            }
        }
        if rem.starts_with(b"{") || rem.starts_with(b"[") {
            return PrefixKind::Json;
        }
        // 其它（HTML 等）：按 JSON 处理，收拢后解析失败给明确错误
        return PrefixKind::Json;
    }
}

// ── 辅助解析函数 ────────────────────────────────────────────────────

/// 归一化 OpenAI 兼容上游 base_url：
/// - 去除末尾 `/`
/// - 若 URL 路径为空或仅为 `/`（host 直连，未带 `/v1`），自动补 `/v1`
///
/// 覆盖 cf-ai-gw（`https://cf-ai-gw.pages.dev`）这类“host 即 OpenAI 兼容根”
/// 的上游：其真实端点需 `/v1` 前缀（`/v1/chat/completions`）。
pub(crate) fn normalize_base_url(base_url: String) -> String {
    let trimmed = base_url.trim_end_matches('/').to_string();
    // 判断 host 之后是否已有路径段（如 /v1、/foo）。scheme 后的首段斜杠用于
    // 分隔 host 与路径；若无额外路径 → 补 /v1，与 OpenAI SDK 约定一致。
    let has_path_segment = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .map(|rest| rest.contains('/'))
        .unwrap_or(false);
    if has_path_segment {
        trimmed
    } else {
        format!("{trimmed}/v1")
    }
}

fn parse_finish_reason(s: &str) -> FinishReason {
    if is_length_finish(s) {
        return FinishReason::Length;
    }
    match s {
        "content_filter" => FinishReason::ContentFilter,
        "tool_calls" => FinishReason::ToolCalls,
        _ => FinishReason::Stop,
    }
}

/// T4：OpenAI 形状上游缓存命中子集的解析兜底链。
///
/// 不同上游把"prompt 缓存命中数"放在不同字段（均表示已包含在
/// prompt_tokens 内的子集）：
/// 1. `usage.prompt_cache_hit_tokens`（DeepSeek）
/// 2. `usage.prompt_tokens_details.cached_tokens`（OpenAI 新口径）
/// 3. `usage.cached_tokens`（Kimi/Moonshot）
fn extract_cache_hit(u: Option<&Value>) -> u64 {
    u.and_then(|u| u.get("prompt_cache_hit_tokens"))
        .and_then(|v| v.as_u64())
        .or_else(|| {
            u.and_then(|u| u.get("prompt_tokens_details"))
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_u64())
        })
        .or_else(|| {
            u.and_then(|u| u.get("cached_tokens"))
                .and_then(|v| v.as_u64())
        })
        .unwrap_or(0)
}

fn parse_usage(json: &Value) -> UsageStats {
    let u = json.get("usage");
    let prompt = u
        .and_then(|u| u.get("prompt_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let completion = u
        .and_then(|u| u.get("completion_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    // T4：缓存命中兜底链 + 恒等式收敛——cache_hit = cache_hit.clamp(0,
    // prompt_tokens)，cache_miss = prompt_tokens - cache_hit（推导值，
    // 不落 UsageStats）。上游字段自相矛盾（如 hit > prompt）时收敛到
    // 合法区间，保证不变量 cache_hit ∈ [0, prompt_tokens] 不破。
    let cached_prompt_tokens = extract_cache_hit(u).clamp(0, prompt);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        cached_prompt_tokens,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
    }
}

fn parse_openai_error(body: &[u8]) -> Option<super::UpstreamErrorView> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let err = v.get("error")?;
    Some(super::UpstreamErrorView {
        kind: err.get("type").and_then(|t| t.as_str()).map(String::from),
        message: err
            .get("message")
            .and_then(|m| m.as_str())
            .map(String::from),
        code: err.get("code").and_then(|c| c.as_str()).map(String::from),
        param: err.get("param").and_then(|p| p.as_str()).map(String::from),
    })
}

/// SSE 事件是否「换行保活帧」（开关开启时在下发前丢弃）。
///
/// 与 [`parse_sse_event`] 同款 `data:` 前缀解析（兼容 `data:` 后无空格）；
/// `[DONE]` 与非 JSON 负载一律不算——它们不是保活节拍，丢掉会伤到收尾。
fn is_newline_keepalive_event(event: &str) -> bool {
    // 必要预筛：保活帧必含 choices/delta/content 三键，且 content 只由换行组成，
    // 其 JSON 必含 \n、\r 或 \u000a/\u000d（大小写十六进制）。缺任一即非保活帧，
    // 直接 false —— 省掉对绝大多数正文帧的整帧 Value 解析。
    let has_nl_escape = event.contains("\\n")
        || event.contains("\\r")
        || event.contains("\\u000a")
        || event.contains("\\u000A")
        || event.contains("\\u000d")
        || event.contains("\\u000D");
    if !(event.contains("\"choices\"")
        && event.contains("\"delta\"")
        && event.contains("\"content\"")
        && has_nl_escape)
    {
        return false;
    }
    for line in event.lines() {
        if let Some(data) = line.strip_prefix("data:").map(str::trim_start) {
            if data.trim() == "[DONE]" {
                return false;
            }
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                return crate::sse::is_newline_keepalive(&value);
            }
        }
    }
    false
}

/// OpenAI 流式 chunk 的轻量线格式。
///
/// 逐事件 `serde_json::from_str::<Value>` 会把整帧建成 Value 树（每事件
/// 十几次分配）；改用结构体一次解析，字段宽容口径与旧 Value 路径逐字段对齐：
/// - 缺字段 = 默认值 / None（旧 `.get().unwrap_or()` 口径）；
/// - 标量字段类型不合法（null/数值/对象当字符串用等）按旧 `.as_str()` /
///   `.as_u64()` 口径回退 None 或 0，单个畸形字段不拖垮整帧（见各 lenient
///   反序列化器）；
/// - 容器字段类型不合法（如 choices 是字符串）时旧路径整帧退化为「空 chunk」，
///   新路径整帧跳过——上游真实流量不会出现该形态（B17 级畸形已在行解析处理）。
///
/// 注意 `usage` 的反序列化保留「字段存在即 Some」语义：旧路径
/// `v.get("usage").map(parse_usage_from_value)` 对 `"usage": null` / `{}` /
/// 畸形形状都产出 Some(全零)，新路径必须逐形一致，否则流式终帧形状漂移。
#[derive(serde::Deserialize)]
struct ChunkWire {
    #[serde(default)]
    choices: Option<Vec<ChoiceWire>>,
    #[serde(default, deserialize_with = "de_usage_always_some")]
    usage: Option<UsageWire>,
    /// 流内 error 帧（`{"error":{…}}`）：必须报错，不能解析成空 chunk
    /// （见 [`super::stream_error_from_value`]）。
    #[serde(default)]
    error: Option<serde_json::Value>,
    /// 顶层 `type`（个别上游发 `{"type":"error","message":…}` 形态）。
    #[serde(default, rename = "type", deserialize_with = "de_opt_lenient_str")]
    kind: Option<String>,
}

#[derive(serde::Deserialize, Default)]
struct ChoiceWire {
    #[serde(default)]
    delta: DeltaWire,
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    finish_reason: Option<String>,
}

#[derive(serde::Deserialize, Default)]
struct DeltaWire {
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    content: Option<String>,
    // DeepSeek 系 reasoning_content / OpenAI o 系列 reasoning，两取一
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    reasoning_content: Option<String>,
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    reasoning: Option<String>,
    #[serde(default)]
    tool_calls: Option<Vec<ToolCallWire>>,
}

#[derive(serde::Deserialize)]
struct ToolCallWire {
    #[serde(default, deserialize_with = "de_lenient_u64")]
    index: u64,
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    id: Option<String>,
    #[serde(default)]
    function: Option<FunctionWire>,
}

#[derive(serde::Deserialize, Default)]
struct FunctionWire {
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    name: Option<String>,
    #[serde(default, deserialize_with = "de_opt_lenient_str")]
    arguments: Option<String>,
}

#[derive(serde::Deserialize, Default)]
struct UsageWire {
    #[serde(default, deserialize_with = "de_lenient_u64")]
    prompt_tokens: u64,
    #[serde(default, deserialize_with = "de_lenient_u64")]
    completion_tokens: u64,
    // T4 缓存命中兜底链字段：Option 区分「缺失/非法」与「0」——链式回退只在
    // 字段缺失或非法时继续，`0` 视为有效命中值（与旧 extract_cache_hit 同口径）
    #[serde(default, deserialize_with = "de_opt_lenient_u64")]
    prompt_cache_hit_tokens: Option<u64>,
    #[serde(default, deserialize_with = "de_opt_lenient_u64")]
    cached_tokens: Option<u64>,
    #[serde(default)]
    prompt_tokens_details: Option<CacheDetailsWire>,
}

#[derive(serde::Deserialize, Default)]
struct CacheDetailsWire {
    #[serde(default, deserialize_with = "de_opt_lenient_u64")]
    cached_tokens: Option<u64>,
}

impl UsageWire {
    /// 转 UsageStats：缓存命中兜底链（DeepSeek 旧字段 → OpenAI details →
    /// Kimi 顶层）+ 恒等式收敛（`min(prompt)`，保证 hit ∈ [0, prompt]），
    /// 与 `parse_usage_from_value` 逐字段同口径。
    fn into_stats(self) -> UsageStats {
        let prompt = self.prompt_tokens;
        let completion = self.completion_tokens;
        let cached_prompt_tokens = self
            .prompt_cache_hit_tokens
            .or_else(|| self.prompt_tokens_details.and_then(|d| d.cached_tokens))
            .or(self.cached_tokens)
            .unwrap_or(0)
            .min(prompt);
        UsageStats {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            cached_prompt_tokens,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
        }
    }
}

/// 整型字段的宽容解析：数值原样；null/浮点/字符串等旧 `.as_u64()` 口径
/// 回退 0 —— 单个畸形字段不拖垮整个 usage 对象。
fn de_lenient_u64<'de, D>(d: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(u64::deserialize(d).unwrap_or(0))
}

/// Option 整型：缺失/非法 → None（兜底链继续下一位）；数值原样。
fn de_opt_lenient_u64<'de, D>(d: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(u64::deserialize(d).ok())
}

/// Option 字符串：字符串原样；其余（null/数值/布尔/对象）旧 `.as_str()`
/// 口径回退 None。
fn de_opt_lenient_str<'de, D>(d: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(String::deserialize(d).ok())
}

/// usage 字段反序列化：「存在即 Some」——null/畸形形状回退全零
/// UsageWire，与旧 `v.get("usage").map(parse_usage_from_value)` 对
/// Null/字符串/数组的宽容口径（.get() 得 None → 全零）逐形一致。
///
/// 先解析成 `Value` 再判形状：只有**对象**才转 `UsageWire`；数组/字符串/
/// 数字等非对象形状（含 `[1,2]`）直接 `Some(default)`。否则 serde 派生结构体
/// 的 struct-from-seq 会把数组元素**位置化**消费成 prompt/completion tokens
/// （`[1,2]` → prompt=1/completion=2/total=3），与旧口径相悖；而直接让非对象
/// 形状报错又会让整帧 `ChunkWire` 反序列化失败、`parse_sse_event` 返回 None，
/// 丢掉「存在即 Some → 必产出 chunk」的契约。故此处必须回退 default 而非报错。
fn de_usage_always_some<'de, D>(d: D) -> Result<Option<UsageWire>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value: serde_json::Value = serde::Deserialize::deserialize(d)?;
    let Some(object) = value.as_object() else {
        return Ok(Some(UsageWire::default()));
    };
    let wire = serde_json::from_value::<UsageWire>(serde_json::Value::Object(object.clone()))
        .unwrap_or_default();
    Ok(Some(wire))
}

/// Track upstream output separately from the transport-only [DONE] marker.
fn parse_chat_stream_event(
    event: &str,
    id: &str,
    model: &str,
    started: &mut bool,
) -> Option<Result<ChatChunk, BridgeError>> {
    // After commitment this is the old parser without an extra frame scan.
    if *started {
        return parse_sse_event(event, id, model);
    }
    if event
        .lines()
        .find_map(|line| line.strip_prefix("data:").map(str::trim))
        == Some("[DONE]")
    {
        return Some(Err(BridgeError::StreamAborted));
    }
    let chunk = parse_sse_event(event, id, model)?;
    if let Ok(frame) = &chunk {
        *started = frame.starts_response();
    }
    Some(chunk)
}

/// 解析单个 SSE 事件为 ChatChunk（`Ok`）或流内上游错误（`Err`）。
///
/// 流内 `{"error":…}` 帧返回 `Err` 而不是空 chunk —— 上游 200 后中途失败
/// （限流/过载/内容审核/聚合中转失败）时，吞掉错误帧会让下游按正常收尾
/// 发 `[DONE]`、记 200 并扣费（P1-1）。`[DONE]` 与常规增量帧仍为 `Ok`。
fn parse_sse_event(
    event: &str,
    id: &str,
    model: &str,
) -> Option<std::result::Result<ChatChunk, BridgeError>> {
    for line in event.lines() {
        // B17：兼容 "data:" 后无空格的 SSE 实现（规范允许仅一个冒号，
        // 部分网关/代理会剥掉空格），原先只匹配 "data: " 会导致整帧被忽略
        if let Some(data) = line.strip_prefix("data:").map(str::trim_start) {
            if data.trim() == "[DONE]" {
                return Some(Ok(ChatChunk {
                    id: id.to_string(),
                    model: model.to_string(),
                    delta: super::ChatDelta::default(),
                    finish_reason: Some(FinishReason::Stop),
                    usage: None,
                }));
            }
            let Ok(wire) = serde_json::from_str::<ChunkWire>(data) else {
                continue;
            };
            // 流内 error 帧：new-api/one-api 系聚合中转的典型形态。必须在
            // `choices=None` 分支之前拦下（否则会被解析成空 delta 的「成功」
            // chunk，见 `stream_error_from_value` 的文档）。
            if let Some(err) = wire.error.as_ref().filter(|e| !e.is_null()) {
                return Some(Err(super::stream_error_from_value(
                    err,
                    super::UpstreamWire::OpenAI,
                )));
            }
            // 个别上游用 `{"type":"error","message":…}`：没有 error 对象，
            // 但顶层 type 已明确表明这是错误帧。
            if wire.kind.as_deref() == Some("error") {
                return Some(Err(super::BridgeError::upstream_status(
                    502,
                    "upstream reported a stream error",
                )));
            }
            let (delta_wire, finish_wire) = match wire.choices {
                Some(mut cs) => {
                    let c = if cs.is_empty() {
                        ChoiceWire::default()
                    } else {
                        cs.remove(0)
                    };
                    (c.delta, c.finish_reason)
                }
                None => (DeltaWire::default(), None),
            };
            let reasoning = delta_wire.reasoning_content.or(delta_wire.reasoning);
            let tool_calls = delta_wire.tool_calls.map(|arr| {
                arr.into_iter()
                    .map(|t| {
                        let ToolCallWire {
                            index,
                            id,
                            function,
                        } = t;
                        let (name, arguments) = match function {
                            Some(f) => (f.name, f.arguments),
                            None => (None, None),
                        };
                        super::ToolCallDelta {
                            index: index as usize,
                            id,
                            function_name: name,
                            arguments,
                            signature: None,
                        }
                    })
                    .collect()
            });
            return Some(Ok(ChatChunk {
                id: id.to_string(),
                model: model.to_string(),
                delta: super::ChatDelta {
                    content: delta_wire.content,
                    tool_calls,
                    reasoning,
                },
                finish_reason: finish_wire.as_deref().map(parse_finish_reason),
                usage: wire.usage.map(|u| u.into_stats()),
            }));
        }
    }
    None
}

/// 带渠道级特判的构造（预置供应商渠道用）。
pub fn make_bridge_with_quirks(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    quirks: crate::channel::ChannelQuirks,
) -> Arc<dyn Bridge> {
    Arc::new(
        OpenaiCompatibleBridge::with_client(base_url, api_key, client.clone()).with_quirks(quirks),
    )
}

#[cfg(test)]
mod tests {
    use super::normalize_base_url;
    use crate::bridge::{RerankDocument, RerankRequest, RerankResult};

    /// 前缀探测：`data:` / `event:` → SSE；`{` / `[` → JSON；不足 → NeedMore。
    #[test]
    fn responses_prefix_classification() {
        use super::{classify_responses_prefix, PrefixKind};
        assert_eq!(
            classify_responses_prefix(b"data: {\"type\":\"response.created\"}\n\n"),
            PrefixKind::Sse
        );
        assert_eq!(
            classify_responses_prefix(b"event: response.created\ndata: {}\n\n"),
            PrefixKind::Sse
        );
        assert_eq!(
            classify_responses_prefix(b"{\"error\":{\"message\":\"boom\"}}"),
            PrefixKind::Json
        );
        assert_eq!(classify_responses_prefix(b"[1,2,3]"), PrefixKind::Json);
        // 前导空行（\r\n）与 BOM 处理正确
        assert_eq!(
            classify_responses_prefix(b"\r\n\r\ndata: {\"x\":1}\n\n"),
            PrefixKind::Sse
        );
        assert_eq!(
            classify_responses_prefix(b"\xEF\xBB\xBF\r\ndata: {}\n\n"),
            PrefixKind::Sse
        );
        assert_eq!(
            classify_responses_prefix(b"\xEF\xBB\xBF{\"id\":\"resp\"}"),
            PrefixKind::Json
        );
        // 前缀不足：半个 BOM / 关键字开头 / 空
        assert_eq!(classify_responses_prefix(b""), PrefixKind::NeedMore);
        assert_eq!(classify_responses_prefix(b"\xEF\xBB"), PrefixKind::NeedMore);
        assert_eq!(classify_responses_prefix(b"da"), PrefixKind::NeedMore);
        assert_eq!(classify_responses_prefix(b"\r\n"), PrefixKind::NeedMore);
        // 保活注释行后继续判下一行
        assert_eq!(
            classify_responses_prefix(b": keepalive\r\n\r\ndata: {}\r\n\r\n"),
            PrefixKind::Sse
        );
    }

    /// `Content-Type` 判定：text/event-stream → SSE；json → JSON；未声明/不明 → None。
    #[test]
    fn responses_stream_kind_from_content_type() {
        use super::{responses_stream_kind, ResponsesStreamKind};
        use reqwest::header::{HeaderMap, HeaderValue, CONTENT_TYPE};
        let mut sse = HeaderMap::new();
        sse.insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        assert_eq!(responses_stream_kind(&sse), Some(ResponsesStreamKind::Sse));
        let mut json = HeaderMap::new();
        json.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert_eq!(
            responses_stream_kind(&json),
            Some(ResponsesStreamKind::Json)
        );
        assert_eq!(responses_stream_kind(&HeaderMap::new()), None);
        let mut unknown = HeaderMap::new();
        unknown.insert(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        assert_eq!(responses_stream_kind(&unknown), None);
    }

    /// 登录态供应商显式给了 `chat_path` 时，base_url 必须**原样使用**：
    /// 补 `/v1` 会拼出 `/v1/v2/chat/completions` 这类不存在的路由（实测
    /// workbuddy `copilot.tencent.com` 上游 404）。这是 v1.0.46 的生产缺陷。
    #[test]
    fn session_auth_keeps_base_when_chat_path_explicit() {
        let bridge = super::OpenaiCompatibleBridge::with_session_auth(
            "https://copilot.tencent.com",
            "tok",
            crate::test_http_client(),
            super::AuthMode::Bearer,
            Vec::new(),
            Some("/v2/chat/completions".to_string()),
        );
        assert_eq!(bridge.base_url, "https://copilot.tencent.com");
        assert_eq!(
            bridge.chat_url(),
            "https://copilot.tencent.com/v2/chat/completions"
        );
    }

    /// 未给 `chat_path` 时保留既有行为：裸 host 仍按 OpenAI 约定补 `/v1`
    /// （atomcode / chatglm 这类 API-Key 型登录态供应商依赖它）。
    #[test]
    fn session_auth_normalizes_when_chat_path_absent() {
        let bridge = super::OpenaiCompatibleBridge::with_session_auth(
            "https://atomgit.com",
            "tok",
            crate::test_http_client(),
            super::AuthMode::Bearer,
            Vec::new(),
            None,
        );
        assert_eq!(bridge.base_url, "https://atomgit.com/v1");
        assert_eq!(bridge.chat_url(), "https://atomgit.com/v1/chat/completions");

        // 空白 chat_path（provider 默认也是空串）等同「未给」
        let blank = super::OpenaiCompatibleBridge::with_session_auth(
            "https://atomgit.com",
            "tok",
            crate::test_http_client(),
            super::AuthMode::Bearer,
            Vec::new(),
            Some("   ".to_string()),
        );
        assert_eq!(blank.base_url, "https://atomgit.com/v1");
    }

    #[test]
    fn normalizes_host_only_base_url() {
        assert_eq!(
            normalize_base_url("https://cf-ai-gw.pages.dev".into()),
            "https://cf-ai-gw.pages.dev/v1"
        );
        assert_eq!(
            normalize_base_url("https://cf-ai-gw.pages.dev/".into()),
            "https://cf-ai-gw.pages.dev/v1"
        );
    }

    #[test]
    fn keeps_existing_path_segments() {
        assert_eq!(
            normalize_base_url("https://api.deepseek.com/v1".into()),
            "https://api.deepseek.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://openrouter.ai/api/v1".into()),
            "https://openrouter.ai/api/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.deepseek.com".into()),
            "https://api.deepseek.com/v1"
        );
    }

    /// Map 直建的 build_body 与旧 json! 建树序列化逐字段等价（P1 性能项
    /// 行为等价自检）：含 tools/tool_choice/extra 透传、content:null
    /// 工具消息、content_blocks 多模态形态、标量字段。
    #[test]
    fn build_body_matches_json_tree_shape() {
        use crate::bridge::{ChatFormat, ToolCall};
        let req = ChatFormat {
            model: "gpt-4".into(),
            messages: vec![
                crate::bridge::ChatMessage {
                    role: crate::bridge::Role::User,
                    content: Some("hi".into()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
                crate::bridge::ChatMessage {
                    role: crate::bridge::Role::Assistant,
                    content: None,
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: Some(vec![ToolCall {
                        id: "call_1".into(),
                        function_name: "f".into(),
                        arguments: "{}".into(),
                    }]),
                    reasoning: None,
                },
                crate::bridge::ChatMessage {
                    role: crate::bridge::Role::Tool,
                    content: None,
                    content_blocks: Some(vec![
                        serde_json::json!({"type": "text", "text": "block"}),
                    ]),
                    name: None,
                    tool_call_id: Some("call_1".into()),
                    tool_calls: None,
                    reasoning: None,
                },
            ],
            tools: Some(vec![serde_json::json!({
                "type": "function",
                "function": {"name": "f", "parameters": {}}
            })]),
            max_tokens: Some(100),
            temperature: Some(0.7),
            top_p: Some(0.9),
            stream: true,
            top_k: None,
            stop: Some(vec!["END".into()]),
            tool_choice: Some(serde_json::json!({"type": "function", "function": {"name": "f"}})),
            reasoning_effort: Some("high".into()),
            web_search_options: None,
            extra: Some(serde_json::json!({"seed": 42, "presence_penalty": 0.5})),
        };
        let bridge =
            super::OpenaiCompatibleBridge::with_client("https://x", "k", crate::test_http_client());
        let body = bridge.build_body(&req, &req.model);

        // 期望形状 = 旧 json! 建树口径手工构造
        let expected = serde_json::json!({
            "model": "gpt-4",
            "messages": [
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": null, "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "f", "arguments": "{}"}}]},
                {"role": "tool", "content": [{"type": "text", "text": "block"}], "tool_call_id": "call_1"}
            ],
            "stream": true,
            "tools": [{"type": "function", "function": {"name": "f", "parameters": {}}}],
            "tool_choice": {"type": "function", "function": {"name": "f"}},
            "reasoning_effort": "high",
            "max_tokens": 100,
            "temperature": 0.7,
            "top_p": 0.9,
            "stop": ["END"],
            "seed": 42,
            "presence_penalty": 0.5,
        });
        assert_eq!(body, expected, "build_body 输出必须与 json! 建树逐字段一致");
    }

    /// B-07：流式入口注入 `stream_options.include_usage`；调用方显式给了
    /// stream_options 时以调用方为准。
    #[test]
    fn ensure_include_usage_injects_only_when_absent() {
        let mut body = serde_json::json!({"model": "m", "stream": true});
        super::ensure_include_usage(&mut body);
        assert_eq!(
            body["stream_options"]["include_usage"],
            serde_json::json!(true)
        );

        // 显式配置优先，不被默认值覆盖
        let mut explicit = serde_json::json!({
            "model": "m",
            "stream": true,
            "stream_options": {"include_usage": false}
        });
        super::ensure_include_usage(&mut explicit);
        assert_eq!(
            explicit["stream_options"]["include_usage"],
            serde_json::json!(false),
            "调用方显式配置优先"
        );
    }

    /// B-07 兜底：上游对含 stream_options 的请求回 400、去掉后回 200 →
    /// `chat_stream_impl` 必须去掉 stream_options 单次重试并成功。
    #[tokio::test]
    async fn chat_stream_strips_stream_options_and_retries_on_400() {
        use crate::bridge::{Bridge, BridgeContext, ChatFormat, ChatMessage, Role};
        use axum::{routing::post, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_srv = hits.clone();
        async fn upstream(
            axum::extract::State(hits): axum::extract::State<std::sync::Arc<AtomicUsize>>,
            Json(body): Json<serde_json::Value>,
        ) -> axum::response::Response {
            use axum::response::IntoResponse;
            hits.fetch_add(1, Ordering::SeqCst);
            // 老上游行为：只要带了 stream_options 就 400
            if body.get("stream_options").is_some() {
                return (
                    axum::http::StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": { "message": "unknown field stream_options" }
                    })),
                )
                    .into_response();
            }
            let sse = "data: {\"id\":\"c1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n\
data: [DONE]\n\n";
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                sse,
            )
                .into_response()
        }

        let app = Router::new()
            .route("/v1/chat/completions", post(upstream))
            .with_state(hits_srv);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let bridge = super::OpenaiCompatibleBridge::with_client(
            format!("http://{addr}/v1"),
            "k",
            crate::test_http_client(),
        );
        let req = ChatFormat {
            model: "m".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("hi".to_string()),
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
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let mut stream = bridge
            .chat_stream(&req, &BridgeContext::new("t", "m"))
            .await
            .expect("去 stream_options 重试后必须成功");
        let mut got = String::new();
        use futures::StreamExt;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.expect("chunk 不应报错");
            got.push_str(chunk.delta.content.as_deref().unwrap_or(""));
        }
        assert_eq!(got, "ok");
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "应先发含 stream_options 被 400，再去字段重试一次（恰好两次请求）"
        );
    }

    // ── rerank 请求/响应形状（纯序列化与解析逻辑，不发网络请求）──────────

    /// 验证 rerank 请求体形状：documents 序列化为 [{content}]、top_n 透传
    #[test]
    fn rerank_request_body_shape() {
        let req = RerankRequest {
            model: "rerank-v1".to_string(),
            query: "什么是网关".to_string(),
            documents: vec![
                RerankDocument {
                    content: "AIGX 是 Rust 网关".to_string(),
                },
                RerankDocument {
                    content: "无关文档".to_string(),
                },
            ],
            top_n: Some(1),
        };
        let body = serde_json::json!({
            "model": req.model,
            "query": req.query,
            "documents": req.documents.iter()
                .map(|d| serde_json::json!({ "content": d.content }))
                .collect::<Vec<_>>(),
            "top_n": req.top_n,
        });
        assert_eq!(body["model"], "rerank-v1");
        assert_eq!(body["documents"][0]["content"], "AIGX 是 Rust 网关");
        assert_eq!(body["top_n"], 1);
    }

    /// 模拟上游响应（Cohere/Jina 兼容形状）的宽容解析 + top_n 截断
    #[test]
    fn rerank_response_parse_and_truncate() {
        let upstream = serde_json::json!({
            "results": [
                {"index": 2, "relevance_score": 0.98},
                {"index": 0, "relevance_score": 0.75},
                {"index": 1, "relevance_score": 0.30}
            ],
            "usage": {"prompt_tokens": 42, "total_tokens": 42}
        });
        let results: Vec<RerankResult> = upstream
            .get("results")
            .and_then(|r| r.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|obj| RerankResult {
                        index: obj.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                        relevance_score: obj
                            .get("relevance_score")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.0),
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].index, 2);
        assert!((results[0].relevance_score - 0.98).abs() < 1e-9);

        // top_n 截断
        let mut truncated = results;
        truncated.truncate(2);
        assert_eq!(truncated.len(), 2);
        assert_eq!(truncated[1].index, 0);
    }

    /// 宽容解析：上游缺 results/usage 字段时不 panic，返回空结果与零用量
    #[test]
    fn rerank_response_lenient_parse_on_missing_fields() {
        let upstream = serde_json::json!({});
        let results: Vec<RerankResult> = upstream
            .get("results")
            .and_then(|r| r.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|obj| RerankResult {
                        index: obj.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                        relevance_score: obj
                            .get("relevance_score")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.0),
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert!(results.is_empty());

        let prompt_tokens = upstream
            .get("usage")
            .and_then(|u| u.get("prompt_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        assert_eq!(prompt_tokens, 0);
    }

    /// handler 侧 documents 的宽容解析：[{content}] 与纯字符串两种形态
    #[test]
    fn rerank_documents_lenient_input_forms() {
        let body = serde_json::json!({
            "documents": [
                {"content": "结构化形态"},
                "纯字符串形态"
            ]
        });
        let docs: Vec<RerankDocument> = body
            .get("documents")
            .and_then(|d| d.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| {
                        if let Some(s) = v.as_str() {
                            Some(RerankDocument {
                                content: s.to_string(),
                            })
                        } else {
                            v.get("content")
                                .and_then(|c| c.as_str())
                                .map(|s| RerankDocument {
                                    content: s.to_string(),
                                })
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(docs.len(), 2);
        assert_eq!(docs[0].content, "结构化形态");
        assert_eq!(docs[1].content, "纯字符串形态");
    }

    // ── T4：上游缓存命中兜底链 + 计费恒等式 clamp（纯解析，不发网络）────

    /// DeepSeek 老口径：usage.prompt_cache_hit_tokens 命中，优先级最高。
    #[test]
    fn usage_prefers_deepseek_cache_hit_field() {
        let json = serde_json::json!({
            "usage": {
                "prompt_tokens": 100,
                "completion_tokens": 10,
                "prompt_cache_hit_tokens": 40,
                "prompt_cache_miss_tokens": 60,
                "prompt_tokens_details": { "cached_tokens": 25 }
            }
        });
        let stats = super::parse_usage(&json);
        assert_eq!(stats.prompt_tokens, 100);
        assert_eq!(
            stats.cached_prompt_tokens, 40,
            "DeepSeek 字段应优先于新口径"
        );
    }

    /// OpenAI 新口径：usage.prompt_tokens_details.cached_tokens。
    #[test]
    fn usage_reads_openai_cached_tokens_details() {
        let json = serde_json::json!({
            "usage": {
                "prompt_tokens": 100,
                "completion_tokens": 10,
                "prompt_tokens_details": { "cached_tokens": 30 }
            }
        });
        let stats = super::parse_usage(&json);
        assert_eq!(stats.cached_prompt_tokens, 30);
    }

    /// Kimi/Moonshot：usage 顶层 cached_tokens。
    #[test]
    fn usage_reads_kimi_top_level_cached_tokens() {
        let json = serde_json::json!({
            "usage": {
                "prompt_tokens": 100,
                "completion_tokens": 10,
                "cached_tokens": 60
            }
        });
        let stats = super::parse_usage(&json);
        assert_eq!(stats.cached_prompt_tokens, 60);
    }

    /// 三路缓存字段都缺失时默认 0。
    #[test]
    fn usage_defaults_cache_hit_to_zero() {
        let json = serde_json::json!({
            "usage": { "prompt_tokens": 100, "completion_tokens": 10 }
        });
        let stats = super::parse_usage(&json);
        assert_eq!(stats.cached_prompt_tokens, 0);
    }

    /// 恒等式收敛：上游自相矛盾（hit > prompt）时 clamp 到 prompt，
    /// 保证 cache_hit ∈ [0, prompt_tokens]、cache_miss = prompt - hit 不为负。
    #[test]
    fn usage_clamps_oversized_cache_hit_to_prompt() {
        let json = serde_json::json!({
            "usage": {
                "prompt_tokens": 50,
                "completion_tokens": 5,
                "prompt_cache_hit_tokens": 80
            }
        });
        let stats = super::parse_usage(&json);
        assert_eq!(
            stats.cached_prompt_tokens, 50,
            "hit 超出 prompt 应收敛到 prompt"
        );
        assert_eq!(stats.prompt_tokens, 50, "prompt_tokens 原样保留");
    }

    /// 流式终帧 usage 兜底链（UsageWire::into_stats）与非流式同口径。
    #[test]
    fn usage_wire_uses_same_fallback_chain() {
        let u: super::UsageWire = serde_json::from_str(
            r#"{"prompt_tokens":100,"completion_tokens":10,"cached_tokens":70}"#,
        )
        .unwrap();
        let stats = u.into_stats();
        assert_eq!(stats.cached_prompt_tokens, 70);

        let u: super::UsageWire = serde_json::from_str(
            r#"{"prompt_tokens":20,"completion_tokens":5,"prompt_cache_hit_tokens":99}"#,
        )
        .unwrap();
        let stats = u.into_stats();
        assert_eq!(stats.cached_prompt_tokens, 20, "流式路径同样 clamp 收敛");

        // 缓存命中字段缺失/为 0 时的行为：0 是有效命中值，链不回退
        let u: super::UsageWire = serde_json::from_str(
            r#"{"prompt_tokens":10,"prompt_cache_hit_tokens":0,"cached_tokens":5}"#,
        )
        .unwrap();
        let stats = u.into_stats();
        assert_eq!(stats.cached_prompt_tokens, 0, "0 命中值不应回退到次位字段");
    }

    /// 「usage 存在即 Some」语义：`"usage": null` / `{}` / 畸形形状都产出
    /// Some(全零)（旧 Value 路径 v.get("usage").map(parse_usage_from_value)
    /// 的逐形行为），不得因结构体解析退化为 None。
    #[test]
    fn usage_presence_shapes_all_yield_some() {
        for data in [
            r#"{"usage": null}"#,
            r#"{"usage": {}}"#,
            r#"{"usage": "oops"}"#,
            r#"{"usage": [1,2]}"#,
        ] {
            let chunk = super::parse_sse_event(&format!("data: {data}"), "id", "m")
                .unwrap_or_else(|| panic!("usage 各形状都必须产出 chunk：{data}"))
                .expect("usage 帧不是流内错误帧");
            assert!(chunk.usage.is_some(), "usage 字段存在即 Some：{data}");
            assert_eq!(chunk.usage.as_ref().unwrap().total_tokens, 0, "{data}");
        }
    }

    #[test]
    fn bare_done_cannot_commit_an_openai_stream() {
        use crate::bridge::BridgeError;
        let mut started = false;
        let metadata = r#"data: {"choices":[{"delta":{"role":"assistant"}}]}"#;
        assert!(super::parse_chat_stream_event(metadata, "id", "m", &mut started).is_some());
        assert!(!started);
        assert!(matches!(
            super::parse_chat_stream_event("data: [DONE]", "id", "m", &mut started),
            Some(Err(BridgeError::StreamAborted))
        ));
        let reasoning = r#"data: {"choices":[{"delta":{"reasoning_content":"working"}}]}"#;
        assert!(super::parse_chat_stream_event(reasoning, "id", "m", &mut started).is_some());
        assert!(started);
        assert!(matches!(
            super::parse_chat_stream_event("data:[DONE]", "id", "m", &mut started),
            Some(Ok(_))
        ));
        let mut started = false;
        let explicit_stop = r#"data: {"choices":[{"delta":{},"finish_reason":"stop"}]}"#;
        assert!(super::parse_chat_stream_event(explicit_stop, "id", "m", &mut started).is_some());
        assert!(started);
    }

    /// 流式 chunk 轻量结构体解析与旧 Value 路径逐字段等价：
    /// 文本增量 / 推理增量 / finish_reason / tool_calls 分片 / [DONE]。
    #[test]
    fn parse_sse_event_matches_value_path() {
        use crate::bridge::FinishReason;
        // 常规文本增量
        let chunk = super::parse_sse_event(
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"he\"}}]}",
            "chatcmpl-1",
            "m1",
        )
        .unwrap()
        .expect("常规增量帧不是错误帧");
        assert_eq!(chunk.id, "chatcmpl-1");
        assert_eq!(chunk.model, "m1");
        assert_eq!(chunk.delta.content.as_deref(), Some("he"));
        assert_eq!(chunk.finish_reason, None);

        // reasoning_content 与 reasoning 两取一（DeepSeek 系 / o 系列）
        let chunk = super::parse_sse_event(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"r1\"}}]}",
            "id",
            "m",
        )
        .unwrap()
        .expect("reasoning 帧不是错误帧");
        assert_eq!(chunk.delta.reasoning.as_deref(), Some("r1"));
        let chunk = super::parse_sse_event(
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"r2\"}}]}",
            "id",
            "m",
        )
        .unwrap()
        .expect("reasoning 帧不是错误帧");
        assert_eq!(chunk.delta.reasoning.as_deref(), Some("r2"));

        // finish_reason + include_usage 终帧
        let chunk = super::parse_sse_event(
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}",
            "id",
            "m",
        )
        .unwrap()
        .expect("finish 帧不是错误帧");
        assert_eq!(chunk.finish_reason, Some(FinishReason::Length));
        let usage = chunk.usage.expect("usage 终帧必须产出");
        assert_eq!((usage.prompt_tokens, usage.completion_tokens), (7, 3));

        // tool_calls 分片（id/name 首帧 + arguments 分片）。
        // raw string 写死 JSON 文本：arguments 值内含转义引号，
        // 普通字面量手打转义易错（`\":\"` 段会把转义引号打成裸引号）。
        let chunk = super::parse_sse_event(
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\"city\":\""}}]}}]}"#,
            "id",
            "m",
        )
        .unwrap()
        .expect("tool_calls 帧不是错误帧");
        let tcs = chunk.delta.tool_calls.expect("tool_calls 必须产出");
        assert_eq!(tcs.len(), 1);
        assert_eq!(tcs[0].index, 0);
        assert_eq!(tcs[0].id.as_deref(), Some("call_1"));
        assert_eq!(tcs[0].function_name.as_deref(), Some("get_weather"));
        assert_eq!(tcs[0].arguments.as_deref(), Some("{\"city\":\""));

        // [DONE]
        let chunk = super::parse_sse_event("data: [DONE]", "id", "m")
            .unwrap()
            .expect("[DONE] 不是错误帧");
        assert_eq!(chunk.finish_reason, Some(FinishReason::Stop));
        assert_eq!(chunk.delta.content, None);

        // 缺字段宽容：空 choices / 缺 delta 都产出空 chunk（不 panic、不丢帧）。
        // ChatDelta 未实现 PartialEq（bridge/mod.rs 不在本轮改动范围），
        // 逐字段断言。
        let chunk = super::parse_sse_event("data: {\"choices\":[]}", "id", "m")
            .unwrap()
            .expect("空 choices 不是错误帧");
        assert!(chunk.delta.content.is_none());
        assert!(chunk.delta.tool_calls.is_none());
        assert!(chunk.delta.reasoning.is_none());
        let chunk = super::parse_sse_event("data: {\"choices\":[{}]}", "id", "m")
            .unwrap()
            .expect("缺 delta 不是错误帧");
        assert!(chunk.delta.content.is_none());
        assert!(chunk.delta.tool_calls.is_none());
        assert!(chunk.delta.reasoning.is_none());
        // 非对象 JSON 帧：新路径整帧跳过（旧路径会产出空 chunk 噪音帧）
        assert!(super::parse_sse_event("data: 42", "id", "m").is_none());
        assert!(super::parse_sse_event("data: \"hello\"", "id", "m").is_none());
        // 非 data 行不产出
        assert!(super::parse_sse_event("event: message", "id", "m").is_none());
    }

    /// 登录态型供应商：Cookie 与 `{credential}` 请求头模板真的到达上游。
    ///
    /// 起一个本地 OpenAI 兼容假上游，回显收到的 cookie / x-token，
    /// 断言 Bridge 构造的请求头与账号凭证一致（端到端，非仅序列化）。
    #[tokio::test]
    async fn session_auth_sends_cookie_and_templated_headers() {
        use crate::bridge::{Bridge, BridgeContext, ChatFormat, ChatMessage, Role};
        use axum::http::HeaderMap;
        use axum::{routing::post, Json, Router};

        async fn echo(headers: HeaderMap) -> Json<serde_json::Value> {
            let cookie = headers
                .get("cookie")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let token = headers
                .get("x-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            Json(serde_json::json!({
                "id": "chatcmpl-test",
                "model": "m",
                "choices": [{
                    "message": { "content": format!("cookie={cookie};token={token}") },
                    "finish_reason": "stop"
                }],
                "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
            }))
        }

        // 同时验证「对话路径覆盖」：/api/chat 而不是默认 /chat/completions
        let app = Router::new().route("/v1/api/chat", post(echo));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let bridge = super::OpenaiCompatibleBridge::with_session_auth(
            format!("http://{addr}/v1"),
            "sessionid=abc",
            crate::test_http_client(),
            super::AuthMode::Cookie,
            vec![("x-token".to_string(), "{credential}".to_string())],
            Some("/api/chat".to_string()),
        );
        let req = ChatFormat {
            model: "m".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("hi".to_string()),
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
        let ctx = BridgeContext::new("test-req", "m");
        let resp = bridge.chat(&req, &ctx).await.expect("chat should succeed");
        assert_eq!(
            resp.message.content_str(),
            "cookie=sessionid=abc;token=sessionid=abc"
        );
    }

    /// 只收流式的上游（workbuddy）：非流式入口 `chat()` 真的改发了流式请求，
    /// 并把它聚合成一个非流式响应返回。
    ///
    /// 起一个本地假上游：只有收到 `"stream":true` 才回 SSE 帧，否则回 400
    /// 「Non-stream ... not supported」（复刻 WorkBuddy 的真实拒法）。这样断言
    /// 的不只是「聚合函数能跑」，而是**非流式调用确实变成了流式请求**。
    #[tokio::test]
    async fn force_stream_aggregate_sends_stream_upstream_and_aggregates() {
        use crate::bridge::{Bridge, BridgeContext, ChatFormat, ChatMessage, Role};
        use axum::{routing::post, Json, Router};

        async fn upstream(Json(body): Json<serde_json::Value>) -> axum::response::Response {
            use axum::response::IntoResponse;
            if body.get("stream").and_then(|v| v.as_bool()) != Some(true) {
                // 非流式一律拒绝（WorkBuddy copilot.tencent.com 的真实行为）
                return (
                    axum::http::StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "code": 11101,
                        "msg": "Non-stream chat request is currently not supported"
                    })),
                )
                    .into_response();
            }
            let sse = "data: {\"id\":\"c1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"he\"}}]}\n\n\
data: {\"id\":\"c1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"llo\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n\
data: [DONE]\n\n";
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                sse,
            )
                .into_response()
        }

        let app = Router::new().route("/v2/chat/completions", post(upstream));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let bridge = super::OpenaiCompatibleBridge::with_session_auth(
            format!("http://{addr}"),
            "tok",
            crate::test_http_client(),
            super::AuthMode::Bearer,
            Vec::new(),
            Some("/v2/chat/completions".to_string()),
        )
        .with_force_stream_aggregate(true);

        let req = ChatFormat {
            model: "auto".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("你好".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: Some(1),
            temperature: None,
            top_p: None,
            stream: false, // 下游要的是非流式
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: None,
        };
        let resp = bridge
            .chat(&req, &BridgeContext::new("test-req", "auto"))
            .await
            .expect("强制流式聚合后应当成功");
        assert_eq!(resp.message.content_str(), "hello");
        assert_eq!(resp.usage.total_tokens, 3);

        // 对照：未开该标记时同样调用必须失败（证明开关真的在起作用，
        // 而不是「上游本来就不拒」）
        let plain = super::OpenaiCompatibleBridge::with_session_auth(
            format!("http://{addr}"),
            "tok",
            crate::test_http_client(),
            super::AuthMode::Bearer,
            Vec::new(),
            Some("/v2/chat/completions".to_string()),
        );
        let err = plain
            .chat(&req, &BridgeContext::new("test-req", "auto"))
            .await
            .expect_err("未开开关时必须被上游 400 拒掉");
        assert!(format!("{err}").contains("11101") || format!("{err}").contains("400"));
    }

    /// `is_newline_keepalive_event` 的廉价字符串预筛必须与「整帧 Value 解析」逐例等价：
    /// 只有「choices[0].delta.content 非空且仅由换行组成、无终止信号」的帧为 true。
    #[test]
    fn newline_keepalive_event_prefilter_matches_value_path() {
        // true：content 仅换行（\n 转义）
        assert!(super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"\n\n"}}]}"#
        ));
        // true：content 仅换行（\r 转义）
        assert!(super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"\r"}}]}"#
        ));
        // true：content 仅换行（\u000a 小写十六进制）
        assert!(super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"\u000a"}}]}"#
        ));
        // false：有正文（无换行转义）
        assert!(!super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"hello"}}]}"#
        ));
        // false：换行 + 思维链载荷
        assert!(!super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"\n","reasoning_content":"x"}}]}"#
        ));
        // false：带 finish_reason 的收尾帧
        assert!(!super::is_newline_keepalive_event(
            r#"data: {"choices":[{"delta":{"content":"\n"},"finish_reason":"stop"}]}"#
        ));
        // false：[DONE] 与非 JSON、注释行一律不算
        assert!(!super::is_newline_keepalive_event("data: [DONE]"));
        assert!(!super::is_newline_keepalive_event("data: not-json"));
        assert!(!super::is_newline_keepalive_event(": keepalive"));
    }

    /// P1-1：流内 `{"error":…}` 帧必须转成 Err（旧实现解析成空 chunk，
    /// 下游按正常收尾发 [DONE] 并扣费）。反向对照：常规增量帧仍为 Ok。
    #[test]
    fn parse_sse_event_turns_error_frame_into_err() {
        let parsed = super::parse_sse_event(
            r#"data: {"error":{"message":"upstream overloaded","type":"overloaded_error","code":"overloaded"}}"#,
            "id",
            "m",
        )
        .expect("error 帧必须被识别");
        match parsed {
            Err(crate::bridge::BridgeError::UpstreamStatus {
                status,
                message,
                parsed,
                ..
            }) => {
                assert_eq!(status, 502);
                assert!(message.contains("upstream overloaded"), "{message}");
                let view = parsed.expect("error 帧必须带结构化错误");
                assert_eq!(view.code.as_deref(), Some("overloaded"));
                assert_eq!(view.kind.as_deref(), Some("overloaded_error"));
            }
            other => panic!("流内 error 帧必须转 Err，实际：{other:?}"),
        }

        // 顶层 type=error（无 error 对象）同判
        let parsed =
            super::parse_sse_event(r#"data: {"type":"error","message":"boom"}"#, "id", "m")
                .expect("type=error 帧必须被识别");
        assert!(matches!(
            parsed,
            Err(crate::bridge::BridgeError::UpstreamStatus { status: 502, .. })
        ));

        // 反向对照：常规增量帧不能被误判成错误
        let ok = super::parse_sse_event(
            r#"data: {"choices":[{"delta":{"content":"hi"}}]}"#,
            "id",
            "m",
        )
        .expect("常规帧存在")
        .expect("常规帧不是错误");
        assert_eq!(ok.delta.content.as_deref(), Some("hi"));
        // error:null 不是错误帧
        let ok = super::parse_sse_event(r#"data: {"error":null,"choices":[]}"#, "id", "m")
            .expect("帧存在")
            .expect("error:null 不是错误");
        assert!(ok.delta.content.is_none());
    }

    fn shape_test_chat_req() -> crate::bridge::ChatFormat {
        use crate::bridge::{ChatFormat, ChatMessage, Role};
        ChatFormat {
            model: "m".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("hi".to_string()),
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
        }
    }

    /// P1-2 端到端：200 + 错误体/未知体不得假成功（chat/embed/rerank 三条
    /// 真实桥路径）；反向对照：合法 200 体仍成功。
    #[tokio::test]
    async fn nonstream_unknown_200_bodies_are_upstream_decode() {
        use crate::bridge::{
            Bridge, BridgeContext, EmbeddingRequest, RerankDocument, RerankRequest,
        };
        use axum::{routing::post, Json, Router};

        async fn chat_bad() -> Json<serde_json::Value> {
            Json(serde_json::json!({"error":{"message":"boom"},"success":false}))
        }
        async fn embed_bad() -> Json<serde_json::Value> {
            Json(serde_json::json!({"success":false}))
        }
        async fn rerank_bad() -> Json<serde_json::Value> {
            Json(serde_json::json!({}))
        }
        async fn chat_ok() -> Json<serde_json::Value> {
            Json(serde_json::json!({
                "id":"x","model":"m",
                "choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]
            }))
        }
        async fn embed_ok() -> Json<serde_json::Value> {
            Json(serde_json::json!({"data":[{"index":0,"embedding":[0.1,0.2]}]}))
        }
        async fn rerank_ok() -> Json<serde_json::Value> {
            Json(serde_json::json!({"results":[{"index":0,"relevance_score":0.9}]}))
        }

        async fn serve(app: Router) -> String {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind test listener");
            let addr = listener.local_addr().expect("listener addr");
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            format!("http://{addr}/v1")
        }

        let bad_base = serve(
            Router::new()
                .route("/v1/chat/completions", post(chat_bad))
                .route("/v1/embeddings", post(embed_bad))
                .route("/v1/rerank", post(rerank_bad)),
        )
        .await;
        let bad =
            super::OpenaiCompatibleBridge::with_client(bad_base, "k", crate::test_http_client());
        let ctx = BridgeContext::new("t", "m");
        let req = shape_test_chat_req();

        assert!(
            matches!(
                bad.chat(&req, &ctx).await,
                Err(crate::bridge::BridgeError::UpstreamDecode(_))
            ),
            "chat 200 错误体必须 UpstreamDecode"
        );
        let embed_req = EmbeddingRequest {
            model: "m".to_string(),
            input: vec!["hello".to_string()],
        };
        assert!(
            matches!(
                bad.embed(&embed_req, &ctx).await,
                Err(crate::bridge::BridgeError::UpstreamDecode(_))
            ),
            "embed 200 未知体必须 UpstreamDecode"
        );
        let rerank_req = RerankRequest {
            model: "m".to_string(),
            query: "q".to_string(),
            documents: vec![RerankDocument {
                content: "d".to_string(),
            }],
            top_n: None,
        };
        assert!(
            matches!(
                bad.rerank(&rerank_req, &ctx).await,
                Err(crate::bridge::BridgeError::UpstreamDecode(_))
            ),
            "rerank 200 未知体必须 UpstreamDecode"
        );

        // 反向对照：合法 200 体仍成功
        let ok_base = serve(
            Router::new()
                .route("/v1/chat/completions", post(chat_ok))
                .route("/v1/embeddings", post(embed_ok))
                .route("/v1/rerank", post(rerank_ok)),
        )
        .await;
        let ok =
            super::OpenaiCompatibleBridge::with_client(ok_base, "k", crate::test_http_client());
        assert_eq!(
            ok.chat(&req, &ctx)
                .await
                .expect("合法 chat 体必须成功")
                .message
                .content
                .as_deref(),
            Some("ok")
        );
        assert_eq!(
            ok.embed(&embed_req, &ctx)
                .await
                .expect("合法向量体")
                .data
                .len(),
            1
        );
        assert_eq!(
            ok.rerank(&rerank_req, &ctx)
                .await
                .expect("合法 rerank 体")
                .results
                .len(),
            1
        );
    }

    /// P1-1 端到端：上游 200 SSE 中途发 error 帧——`chat_stream` 必须产出
    /// Err（而非空 chunk 后被当作正常 EOF）。
    #[tokio::test]
    async fn chat_stream_surfaces_midstream_error_frame() {
        use crate::bridge::{Bridge, BridgeContext};
        use axum::{routing::post, Router};

        async fn upstream() -> axum::response::Response {
            use axum::response::IntoResponse;
            let sse = "data: {\"id\":\"c1\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n\
data: {\"error\":{\"message\":\"quota exhausted\",\"type\":\"insufficient_quota\"}}\n\n";
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                sse,
            )
                .into_response()
        }

        let app = Router::new().route("/v1/chat/completions", post(upstream));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let bridge = super::OpenaiCompatibleBridge::with_client(
            format!("http://{addr}/v1"),
            "k",
            crate::test_http_client(),
        );
        let mut req = shape_test_chat_req();
        req.stream = true;
        let mut stream = bridge
            .chat_stream(&req, &BridgeContext::new("t", "m"))
            .await
            .expect("建流成功");
        use futures::StreamExt;
        let mut saw_err = false;
        while let Some(item) = stream.next().await {
            if let Err(e) = item {
                match e {
                    crate::bridge::BridgeError::UpstreamStatus {
                        status, message, ..
                    } => {
                        assert_eq!(status, 502);
                        assert!(message.contains("quota exhausted"), "{message}");
                        saw_err = true;
                    }
                    other => panic!("应为 UpstreamStatus，实际：{other:?}"),
                }
                break;
            }
        }
        assert!(saw_err, "流内 error 帧必须以 Err 结束，不得静默 EOF");
    }

    // ── P3（A2A v3.6.6）：渠道级 extraBody 注入 ────────────────────────

    /// `quirks.extra_body` 在 chat 请求体上的注入语义：
    /// default 只补缺失/null、override 强制覆盖；受保护键（model/stream）不动。
    /// 反向对照：无 extraBody 时请求体与既有口径逐字节一致（本测试首段）。
    #[test]
    fn extra_body_quirks_apply_in_chat_body() {
        use crate::bridge::ChatFormat;
        let req = ChatFormat {
            model: "gpt-4".into(),
            messages: vec![],
            tools: None,
            max_tokens: None,
            temperature: Some(0.7),
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: Some(serde_json::json!({ "seed": null })),
        };
        // 反向对照：无 extraBody → 不注入任何键
        let plain =
            super::OpenaiCompatibleBridge::with_client("https://x", "k", crate::test_http_client());
        let body = plain.build_body(&req, &req.model);
        assert!(body.get("seed").is_none() || body["seed"].is_null());

        // default 模式
        let mut quirks = crate::channel::ChannelQuirks::default();
        quirks
            .extra_body
            .insert("seed".to_string(), serde_json::json!(7));
        quirks
            .extra_body
            .insert("temperature".to_string(), serde_json::json!(0.1));
        quirks
            .extra_body
            .insert("model".to_string(), serde_json::json!("hijack"));
        let bridge =
            super::OpenaiCompatibleBridge::with_client("https://x", "k", crate::test_http_client())
                .with_quirks(quirks);
        let body = bridge.build_body(&req, &req.model);
        assert_eq!(body["seed"], serde_json::json!(7), "default 补 null 字段");
        assert_eq!(
            body["temperature"],
            serde_json::json!(0.7),
            "default 不覆盖客户端显式值"
        );
        assert_eq!(body["model"], serde_json::json!("gpt-4"), "保护键 model");

        // override 模式
        let mut extra_body = serde_json::Map::new();
        extra_body.insert("temperature".to_string(), serde_json::json!(0.1));
        let quirks = crate::channel::ChannelQuirks {
            extra_body,
            extra_body_mode: crate::channel::EXTRA_BODY_MODE_OVERRIDE.to_string(),
            ..Default::default()
        };
        let bridge =
            super::OpenaiCompatibleBridge::with_client("https://x", "k", crate::test_http_client())
                .with_quirks(quirks);
        let body = bridge.build_body(&req, &req.model);
        assert_eq!(
            body["temperature"],
            serde_json::json!(0.1),
            "override 强制覆盖"
        );
    }
}
