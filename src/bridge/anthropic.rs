//! Anthropic Messages API 原生 Bridge — 对接 Anthropic 原生 `/v1/messages`。
//!
//! 参照 aisix `provider-anthropic`（`bridge.rs` + `wire.rs`）的协议适配：
//! - 鉴权头：`x-api-key: <key>` + `anthropic-version: 2023-06-01`（不是 Bearer）
//! - `system` 提升为顶层字段，不混入 messages
//! - `max_tokens` 必填，缺失时用 `ChatFormat::anthropic_max_tokens()` 兜底 4096
//! - tools 用 Anthropic 形状 `{name, description, input_schema}`（非 OpenAI 的
//!   `{type:"function", function:{...}}`）
//! - `stop_sequences` / `top_k` 透传
//!
//! 与 `OpenaiCompatibleBridge` 的区别：后者把所有渠道当 OpenAI 兼容上游
//! （`/chat/completions` + Bearer），对接真正的 Anthropic 原生 API 会 401/400。
//! 本 Bridge 专供 `ChannelType::Anthropic` 渠道，AIGX 自身的 `/v1/messages`
//! 入口经 `ChatFormat` 归一化后可真正透传到 Anthropic 原生上游。

use async_trait::async_trait;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;

use super::{
    capture_upstream_error_http, is_length_finish, Bridge, BridgeContext, BridgeError, ChatChunk,
    ChatChunkStream, ChatDelta, ChatFormat, ChatMessage, ChatResponse, FinishReason, Role,
    UpstreamErrorView, UpstreamWire, UsageStats,
};

/// Anthropic API 版本头（与官方 SDK 一致）
const ANTHROPIC_VERSION: &str = "2023-06-01";

/// 扩展思考 `thinking.budget_tokens` 的官方下限。
///
/// 低于它上游直接 400（`budget_tokens: must be >= 1024`），且预算还必须
/// **严格小于** `max_tokens`。两条一起意味着 `max_tokens ≤ 1024` 的请求
/// 根本开不了思考 —— 那种情况下正文优先，不注入 thinking。
const ANTHROPIC_MIN_THINKING_BUDGET: u64 = 1024;

/// Anthropic 原生上游 Bridge。
///
/// 持有上游 base_url 与 api_key，将归一化 `ChatFormat` 转为 Anthropic
/// `/v1/messages` 请求体，执行 HTTP 调用并解析响应（含 SSE 流式）。
pub struct AnthropicBridge {
    base_url: String,
    api_key: String,
    client: reqwest::Client,
    /// 渠道级上游特判（urlSuffix / 静态头 / anthropicToolType）
    quirks: crate::channel::ChannelQuirks,
}

impl AnthropicBridge {
    /// 构造 Bridge，复用外部传入的 `reqwest::Client`（应来自 AppState.http_client）。
    pub fn with_client(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        client: reqwest::Client,
    ) -> Self {
        Self {
            // 归一化 base_url：去掉末尾斜杠；裸 host 自动补 /v1（与 OpenaiCompatibleBridge
            // 同规则，避免拼出 `https://api.anthropic.com/messages`）。
            base_url: super::openai::normalize_base_url(base_url.into()),
            api_key: api_key.into(),
            client,
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    /// 挂上渠道级特判（GLM / MiniMax 的 `?beta=true`、Cline 客户端伪装头、
    /// MiniMax 的工具补 type）。
    pub fn with_quirks(mut self, quirks: crate::channel::ChannelQuirks) -> Self {
        self.quirks = quirks;
        self
    }

    fn messages_url(&self) -> String {
        self.quirks
            .append_suffix(&format!("{}/messages", self.base_url.trim_end_matches('/')))
    }

    /// OpenAI `tool_choice` → Anthropic `tool_choice`。
    ///
    /// 参照 new-api `MapOpenAIToolChoice`：
    /// - `"auto"` → `{"type":"auto"}`
    /// - `"required"` → `{"type":"any"}`
    /// - `"none"` → `{"type":"none"}`
    /// - `{"type":"function","function":{"name":X}}` → `{"type":"tool","name":X}`
    /// - 已是 Anthropic 形状（含 `type` 且为 auto/any/none/tool）→ 原样透传
    fn translate_tool_choice(tc: &Value) -> Option<Value> {
        if let Some(s) = tc.as_str() {
            return match s {
                "auto" | "required" | "none" => {
                    let ty = if s == "required" { "any" } else { s };
                    Some(serde_json::json!({ "type": ty }))
                }
                _ => None,
            };
        }
        if let Some(obj) = tc.as_object() {
            // 已是 Anthropic 形状：{type: auto|any|none|tool, name?: ...}
            if let Some(ty) = obj.get("type").and_then(|t| t.as_str()) {
                if matches!(ty, "auto" | "any" | "none" | "tool") {
                    return Some(tc.clone());
                }
            }
            // OpenAI 形状：{type:"function", function:{name}}
            if obj.get("type").and_then(|t| t.as_str()) == Some("function") {
                if let Some(name) = obj
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|n| n.as_str())
                {
                    return Some(serde_json::json!({ "type": "tool", "name": name }));
                }
            }
        }
        None
    }

    /// OpenAI `reasoning_effort` → Claude `thinking`。
    ///
    /// 参照 new-api `RenderClaude`：effort low/medium/high 映射到 budget_tokens
    /// 启发式（这里用经验值，无模型元数据时保守取小值）。
    fn translate_reasoning_effort(effort: &Option<String>) -> Option<Value> {
        let effort = effort.as_deref()?;
        let budget = match effort {
            "low" => 1024,
            "high" => 8192,
            _ => 4096,
        };
        Some(serde_json::json!({
            "type": "enabled",
            "budget_tokens": budget,
        }))
    }

    /// OpenAI `web_search_options` → Claude `web_search_20250305` 内置工具。
    ///
    /// 参照 new-api：`{user_location:{approximate:{...}}}` 时注入带
    /// `user_location` 的 web_search 工具；否则注入纯 `{type,name}`。
    fn translate_web_search_tool(options: &Option<Value>) -> Option<Value> {
        let options = options.as_ref()?;
        let mut tool = serde_json::Map::new();
        tool.insert("type".into(), Value::String("web_search_20250305".into()));
        tool.insert("name".into(), Value::String("web_search".into()));
        if let Some(approx) = options
            .get("user_location")
            .and_then(|u| u.get("approximate"))
        {
            let mut loc = serde_json::Map::new();
            loc.insert("type".into(), Value::String("approximate".into()));
            for key in ["timezone", "country", "region", "city"] {
                if let Some(v) = approx.get(key).and_then(|v| v.as_str()) {
                    if !v.is_empty() {
                        loc.insert(key.into(), Value::String(v.to_string()));
                    }
                }
            }
            tool.insert("user_location".into(), Value::Object(loc));
        }
        Some(Value::Object(tool))
    }

    /// 将归一化 `ChatFormat` 转为 Anthropic `/v1/messages` 请求体。
    ///
    /// 参照 aisix `split_system` + `build_request`：
    /// - 连续的头部 system 消息合并为顶层 `system` 字符串
    /// - 非头部 system 消息降级为 user 轮次（保留语义不丢弃）
    /// - assistant 轮的 `tool_calls` 翻译为 `tool_use` 块（多轮工具回放）
    /// - tool 角色消息翻译为 `tool_result` 块
    fn build_body(&self, req: &ChatFormat, stream: bool, model: &str) -> Value {
        // 参照 new-api：合并连续同角色纯文本消息。Anthropic Messages API 要求
        // user/assistant 交替，连续同角色会 400；此处先合并，避免拒绝。
        let mut merged: Vec<ChatMessage> = Vec::new();
        for m in &req.messages {
            if let Some(last) = merged.last_mut() {
                let both_plain = last.content_blocks.is_none()
                    && last.tool_calls.is_none()
                    && m.content_blocks.is_none()
                    && m.tool_calls.is_none();
                if both_plain && last.role == m.role && last.role != Role::Tool {
                    let prev = last.content.clone().unwrap_or_default();
                    let cur = m.content.clone().unwrap_or_default();
                    if !prev.is_empty() || !cur.is_empty() {
                        last.content = Some(if prev.is_empty() {
                            cur
                        } else if cur.is_empty() {
                            prev
                        } else {
                            format!("{} {}", prev, cur)
                        });
                        continue;
                    }
                }
            }
            merged.push(m.clone());
        }

        let mut system_parts: Vec<String> = Vec::new();
        let mut messages: Vec<Value> = Vec::new();
        let mut seen_non_system = false;

        for m in &merged {
            match m.role {
                Role::System => {
                    if seen_non_system {
                        // 非头部 system：降级为 user 轮次；空内容兜底 "..."（参照
                        // new-api 的空 content 占位，Anthropic 拒绝空字符串）。
                        let text = m.content_str();
                        messages.push(serde_json::json!({
                            "role": "user",
                            "content": if text.is_empty() { "..." } else { text },
                        }));
                    } else {
                        system_parts.push(m.content_str().to_string());
                    }
                }
                Role::User => {
                    seen_non_system = true;
                    messages.push(user_message(m));
                }
                Role::Assistant => {
                    seen_non_system = true;
                    messages.push(assistant_message(m));
                }
                Role::Tool => {
                    seen_non_system = true;
                    let tool_use_id = m.tool_call_id.as_deref().unwrap_or("");
                    // 参照 new-api：tool_result 合并进前一条 user 轮次（若存在），
                    // 否则独立成一条 user 轮次；空 content 兜底 "..."。
                    let result_content = m.content_str();
                    let result_content = if result_content.is_empty() {
                        "..."
                    } else {
                        result_content
                    };
                    let result_block = serde_json::json!({
                        "type": "tool_result",
                        "tool_use_id": tool_use_id,
                        "content": result_content,
                    });
                    if let Some(last) = messages.last_mut() {
                        if last.get("role").and_then(|r| r.as_str()) == Some("user") {
                            // 前一条 user 的 content 是数组 → 直接追加 tool_result
                            if let Some(arr) =
                                last.get_mut("content").and_then(|c| c.as_array_mut())
                            {
                                arr.push(result_block);
                                continue;
                            }
                            // 前一条 user 的 content 是字符串 → 转为数组并追加（参照
                            // new-api：把 string content 提升为 content blocks 后合并）
                            if let Some(text) = last
                                .get("content")
                                .and_then(|c| c.as_str())
                                .map(String::from)
                            {
                                last["content"] = serde_json::json!([
                                    {"type": "text", "text": text},
                                    result_block,
                                ]);
                                continue;
                            }
                        }
                    }
                    messages.push(serde_json::json!({
                        "role": "user",
                        "content": [result_block],
                    }));
                }
            }
        }

        // Anthropic 要求首条消息为 user；首条为 assistant/tool 时补占位 user
        // （参照 new-api placeholderUserMessage）。
        let first_role = messages
            .first()
            .and_then(|m| m.get("role"))
            .and_then(|r| r.as_str());
        if !messages.is_empty() && first_role != Some("user") {
            messages.insert(
                0,
                serde_json::json!({
                    "role": "user",
                    "content": [{"type": "text", "text": "..."}],
                }),
            );
        }

        let mut body = serde_json::json!({
            "model": model,
            "messages": messages,
            // Anthropic 要求 max_tokens 必填；缺失兜底 4096
            "max_tokens": req.anthropic_max_tokens(),
            "stream": stream,
        });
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
        if let Some(tools) = &req.tools {
            // MiniMax 的 Claude 兼容端点拒绝无 `type` 的工具定义（quirks
            // 逐家特判）：DeepSeek 恰好相反、拒绝 type:"custom"，所以只按
            // 渠道记录走，不做全局默认。
            let translated = translate_tools(tools, &self.quirks);
            if !translated.is_empty() {
                body["tools"] = Value::Array(translated);
            }
        }
        // web_search_options → web_search_20250305 内置工具（参照 new-api
        // `OpenAIChatRequestToClaudeMessages` 的 WebSearchOptions 注入）。
        if let Some(web) = Self::translate_web_search_tool(&req.web_search_options) {
            let mut arr = body
                .get("tools")
                .and_then(|t| t.as_array())
                .cloned()
                .unwrap_or_default();
            arr.push(web);
            body["tools"] = Value::Array(arr);
        }
        // tool_choice：OpenAI 形状 → Anthropic 形状（参照 new-api
        // `MapOpenAIToolChoice`：auto→auto、required→any、none→none、
        // {function:{name}}→{type:"tool",name}）。已是 Anthropic 形状则原样透传。
        if let Some(tc) = &req.tool_choice {
            if let Some(translated) = Self::translate_tool_choice(tc) {
                body["tool_choice"] = translated;
            }
        }
        // reasoning_effort → Claude thinking（参照 new-api `ApplyReasoning`）。
        // 仅当请求体未显式携带原生 `thinking`（extra 合并前已透传）时翻译，
        // 避免覆盖用户显式指定。low/medium/high → budget_tokens 启发式映射。
        // 同时按 new-api `ConstrainThinkingSampling`：注入 thinking 时若客户端
        // 未显式传采样参数则清除，避免 Anthropic 因 temperature/top_k 与
        // thinking 冲突而 400。
        if body.get("thinking").is_none() {
            if let Some(mut thinking) = Self::translate_reasoning_effort(&req.reasoning_effort) {
                // Anthropic 两条硬约束一起看：`budget_tokens` 必须**严格小于**
                // `max_tokens`（相等也 400），且官方下限是 1024。因此
                // `max_tokens ≤ 1024` 时**开不了**思考 —— 这时正文优先：整块
                // 不注入，而不是把 budget 顶到 1024 去撞 400。
                //
                // 此前是 `budget.min(max_tokens * 0.8).max(1024)`：`.max(1024)`
                // 会把 max_tokens=32 的请求顶成 budget=1024 > 32，上游直接
                // 400 —— 正是「小预算请求整单失败」的形态，与「预算不够时
                // 至少把正文说清楚」的目标相反。
                let max_tokens = body
                    .get("max_tokens")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(u64::from(req.anthropic_max_tokens()));
                // 预算上限（80%）与官方下限（1024）取交集后**再**夹一次上限：
                // 顺序必须是 min→max→（`capped < max_tokens` 复核），否则
                // `.max(1024)` 会把小预算请求顶成 budget > max_tokens。
                let capped = thinking
                    .get("budget_tokens")
                    .and_then(|v| v.as_u64())
                    .map_or(0, |budget| {
                        budget
                            .min((max_tokens as f64 * 0.8) as u64)
                            .max(ANTHROPIC_MIN_THINKING_BUDGET)
                    });
                if capped >= ANTHROPIC_MIN_THINKING_BUDGET && capped < max_tokens {
                    thinking["budget_tokens"] = Value::from(capped);
                    body["thinking"] = thinking;
                    if req.temperature.is_none() {
                        body.as_object_mut().map(|o| o.remove("temperature"));
                    }
                    if req.top_k.is_none() {
                        body.as_object_mut().map(|o| o.remove("top_k"));
                    }
                } else {
                    // 预算开不了思考（`max_tokens ≤ 1024`）：不注入 thinking，
                    // 也不动采样参数 —— 没开思考时 temperature/top_k 是合法字段，
                    // 删掉反而改变语义。
                    tracing::debug!(
                        max_tokens,
                        "thinking skipped: max_tokens too small for a legal budget"
                    );
                }
            }
        }
        // extra（metadata 等）原样合并到顶层
        if let Some(extra) = &req.extra {
            if let Some(obj) = extra.as_object() {
                for (k, v) in obj {
                    body[k] = v.clone();
                }
            }
        }
        // 渠道级自定义请求体（quirks.extra_body，自定义 provider 的 extraBody）：
        // 与 OpenAI 桥共用同一套 default/override 语义与受保护键。
        self.quirks.apply_extra_body(&mut body);
        body
    }

    /// 构建带鉴权头的 POST 请求（`x-api-key` + `anthropic-version`），
    /// 并合并渠道级静态头（quirks.headers，同名覆盖）。
    fn post(&self, url: &str, body: &Value) -> reqwest::RequestBuilder {
        let mut req = self.client.post(url).json(body);
        if !self.api_key.is_empty() {
            req = req.header("x-api-key", &self.api_key);
        }
        req = req.header("anthropic-version", ANTHROPIC_VERSION);
        self.quirks.apply_headers(req)
    }
}

/// 用户消息：优先转发 typed content blocks（OpenAI 形状 → Anthropic 形状），
/// 否则单文本块。Anthropic 拒绝空 content 数组，空时兜底 `"..."` 占位
/// （参照 new-api 的空 content 兜底）。
///
/// 参照 new-api `OpenAIChatRequestToClaudeMessages` 的媒体转换：
/// - `text` 块原样保留
/// - `image_url`（base64 data URI）→ Anthropic `image` 块
/// - `image_url`（`input_image` 形状）→ Anthropic `image` 块
/// - PDF 等文档 → Anthropic `document` 块
/// - 无法解析（http(s) URL 需异步下载，build_body 为同步）→ 静默丢弃
fn user_message(m: &ChatMessage) -> Value {
    if let Some(blocks) = &m.content_blocks {
        let mut converted: Vec<Value> = Vec::new();
        for b in blocks {
            match b.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    let text = b.get("text").and_then(|t| t.as_str()).unwrap_or("");
                    if !text.is_empty() {
                        converted.push(serde_json::json!({"type": "text", "text": text}));
                    }
                }
                Some("image_url") => {
                    if let Some(img) = translate_image_block(b) {
                        converted.push(img);
                    }
                }
                _ => {}
            }
        }
        if !converted.is_empty() {
            return serde_json::json!({ "role": "user", "content": converted });
        }
    }
    let text = m.content_str();
    serde_json::json!({
        "role": "user",
        "content": [{"type": "text", "text": if text.is_empty() { "..." } else { text }}],
    })
}

/// OpenAI 图片块 → Anthropic `image` / `document` 块。
///
/// 仅支持 base64 data URI（同步可解析）。http(s) URL 需要异步下载，AIGX 的
/// `build_body` 为同步函数无法处理，故静默丢弃（与 new-api 下载失败时跳过一致）。
fn translate_image_block(b: &Value) -> Option<Value> {
    // 两种 OpenAI 形状：
    // 1. {"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}
    // 2. {"type":"input_image","image_url":"data:..."}（Responses API 形状）
    let url = b.get("image_url").and_then(|u| {
        u.as_str()
            .map(String::from)
            .or_else(|| u.get("url").and_then(|x| x.as_str()).map(String::from))
    })?;

    let (media_type, data) = parse_data_uri(&url)?;

    let block_type = if media_type == "application/pdf" {
        "document"
    } else {
        "image"
    };
    Some(serde_json::json!({
        "type": block_type,
        "source": {
            "type": "base64",
            "media_type": media_type,
            "data": data,
        }
    }))
}

/// 解析 `data:<mime>;base64,<payload>` 为 `(mime, payload)`。
fn parse_data_uri(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let comma = rest.find(',')?;
    let meta = &rest[..comma];
    let payload = &rest[comma + 1..];
    if !meta.ends_with(";base64") {
        return None;
    }
    let mime = meta.trim_end_matches(";base64").to_string();
    if mime.is_empty() || payload.is_empty() {
        return None;
    }
    Some((mime, payload.to_string()))
}

/// 助手消息：文本块 + tool_calls 翻译为 tool_use 块。
fn assistant_message(m: &ChatMessage) -> Value {
    let mut content: Vec<Value> = Vec::new();
    let text = m.content_str();
    if !text.is_empty() {
        content.push(serde_json::json!({"type": "text", "text": text}));
    }
    if let Some(tool_calls) = &m.tool_calls {
        for tc in tool_calls {
            let input: Value = serde_json::from_str(&tc.arguments)
                .unwrap_or_else(|_| Value::Object(Default::default()));
            content.push(serde_json::json!({
                "type": "tool_use",
                "id": tc.id,
                "name": tc.function_name,
                "input": input,
            }));
        }
    }
    if content.is_empty() {
        content.push(serde_json::json!({"type": "text", "text": "..."}));
    }
    serde_json::json!({ "role": "assistant", "content": content })
}

/// OpenAI 形状 tools → Anthropic 形状 tools：
/// `{type:"function",function:{name,description,parameters}}`
/// → `{name,description,input_schema}`（quirks 要求时再补 `type: "custom"`）
fn translate_tools(tools: &[Value], quirks: &crate::channel::ChannelQuirks) -> Vec<Value> {
    let add_type = quirks.anthropic_tool_type == crate::channel::TOOL_TYPE_CUSTOM;
    tools
        .iter()
        .filter_map(|t| {
            if t.get("type").and_then(|v| v.as_str()) != Some("function") {
                return None;
            }
            let function = t.get("function")?.as_object()?;
            let name = function.get("name")?.as_str()?;
            let mut tool = serde_json::Map::new();
            // MiniMax 要求每个工具带 type，取值 `custom`（Anthropic 官方
            // 内置工具才是 web_search 这类；自定义函数统一 custom）
            if add_type {
                tool.insert("type".into(), Value::String("custom".into()));
            }
            tool.insert("name".into(), name.into());
            if let Some(desc) = function.get("description") {
                tool.insert("description".into(), desc.clone());
            }
            // 参照 new-api `FunctionParametersToInputSchema`：parameters →
            // input_schema，缺失 type/properties 时补默认值。
            if let Some(params) = function.get("parameters") {
                tool.insert("input_schema".into(), normalize_input_schema(params));
            }
            Some(Value::Object(tool))
        })
        .collect()
}

/// 参照 new-api `FunctionParametersToInputSchema`：补默认 `type: object` 与
/// `properties: {}`，保证 Anthropic input_schema 合法。
fn normalize_input_schema(params: &Value) -> Value {
    let mut schema = params.clone();
    if let Some(obj) = schema.as_object_mut() {
        if !obj.contains_key("type") {
            obj.insert("type".into(), Value::String("object".into()));
        }
        if !obj.contains_key("properties") {
            obj.insert("properties".into(), Value::Object(Default::default()));
        }
    }
    schema
}

/// 解析 Anthropic 非流式响应为内部 `ChatResponse`。
///
/// 参照 aisix `response_into_chat_response`：
/// - text 块拼接为 message.content
/// - tool_use 块翻译为 message.tool_calls（arguments 为 JSON 字符串）
/// - stop_reason 映射 finish_reason
/// - usage 含 cache_creation/cache_read
fn parse_response(json: &Value, fallback_model: &str) -> Result<ChatResponse, BridgeError> {
    // 200 成功体形状校验（P1-2）：Anthropic 消息的 `content` 必为数组。
    // 缺失说明协议漂移/错误体混进 200（如 `{"type":"error","error":{…}}`），
    // 旧实现会吞成「空助手消息成功」。
    if json.get("content").and_then(|c| c.as_array()).is_none() {
        return Err(BridgeError::UpstreamDecode(
            "anthropic upstream returned a 200 body without a 'content' array".into(),
        ));
    }
    let mut saw_text = false;
    let text = json
        .get("content")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|b| {
                    if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                        saw_text = true;
                        b.get("text").and_then(|t| t.as_str()).map(String::from)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    let content = if saw_text { Some(text) } else { None };

    // 非流式 thinking 块（扩展思考模型）：映射为 reasoning（参照 new-api
    // `ResponseClaude2OpenAI` 的 thinking 块处理）。
    let reasoning = json
        .get("content")
        .and_then(|c| c.as_array())
        .and_then(|arr| {
            arr.iter().find_map(|b| {
                if b.get("type").and_then(|t| t.as_str()) == Some("thinking") {
                    b.get("thinking").and_then(|t| t.as_str()).map(String::from)
                } else {
                    None
                }
            })
        })
        .filter(|s| !s.is_empty());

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

    let mut msg = ChatMessage::assistant(content.unwrap_or_default());
    msg.tool_calls = tool_calls;
    msg.reasoning = reasoning;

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
            .unwrap_or("msg")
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

/// Anthropic stop_reason → 内部 FinishReason
///
/// 参照 new-api `reasonmap.ClaudeStopReasonToOpenAIFinishReason`：
/// - `end_turn` / `stop_sequence` → stop
/// - `max_tokens` → length
/// - `tool_use` → tool_calls
/// - `pause_turn` → length（服务端可续轮的未完成响应，视作截断而非成功停止）
/// - `refusal` → content_filter
fn parse_stop_reason(s: &str) -> FinishReason {
    // pause_turn 是 Anthropic 特有语义（服务端可续轮的未完成响应），不在共享 length
    // 别名表里，单独保留；max_tokens 走共享表。
    if s == "pause_turn" || is_length_finish(s) {
        return FinishReason::Length;
    }
    match s {
        "end_turn" | "stop_sequence" => FinishReason::Stop,
        "tool_use" => FinishReason::ToolCalls,
        "refusal" => FinishReason::ContentFilter,
        _ => FinishReason::Stop,
    }
}

/// 从 Anthropic 响应解析 usage（含 cache_creation/cache_read）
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
    let cache_creation = u
        .and_then(|u| u.get("cache_creation_input_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_read = u
        .and_then(|u| u.get("cache_read_input_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        cached_prompt_tokens: 0,
        cache_creation_tokens: cache_creation,
        cache_read_tokens: cache_read,
    }
}

/// 解析 Anthropic 错误响应：`{type:"error", error:{type, message}}`
fn parse_anthropic_error(body: &[u8]) -> Option<UpstreamErrorView> {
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

/// 解析单条 Anthropic SSE 事件 JSON 为 0 或 1 个 `ChatChunk`。
///
/// 参照 aisix `StreamState::to_chunk`：只对 `content_block_delta.text_delta`
/// 和终态 `message_delta` 产出 chunk；其他事件（content_block_start/stop、
/// ping、message_start/message_stop）的状态由中间层流式编码器处理，
/// 这里无需重复发块。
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
                "failed to parse Anthropic SSE event: {e}"
            ))));
        }
    };

    let event_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");

    // 捕获 message_start 中的 prompt token / cache 计数
    if event_type == "message_start" {
        if let Some(message) = v.get("message") {
            if let Some(usage) = message.get("usage") {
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
                state.input_tokens = usage
                    .get("input_tokens")
                    .and_then(|t| t.as_u64())
                    .unwrap_or(0);
                state.cache_creation_tokens = usage
                    .get("cache_creation_input_tokens")
                    .and_then(|t| t.as_u64())
                    .unwrap_or(0);
                state.cache_read_tokens = usage
                    .get("cache_read_input_tokens")
                    .and_then(|t| t.as_u64())
                    .unwrap_or(0);
            }
        }
        return None;
    }

    // 终态 message_delta：产出 finish_reason + usage
    if event_type == "message_delta" {
        // max-wins 累积 input/cache 计数（部分后端只在此帧携带）
        if let Some(usage) = v.get("usage") {
            if let Some(t) = usage.get("input_tokens").and_then(|t| t.as_u64()) {
                state.input_tokens = state.input_tokens.max(t);
            }
            if let Some(t) = usage
                .get("cache_creation_input_tokens")
                .and_then(|t| t.as_u64())
            {
                state.cache_creation_tokens = state.cache_creation_tokens.max(t);
            }
            if let Some(t) = usage
                .get("cache_read_input_tokens")
                .and_then(|t| t.as_u64())
            {
                state.cache_read_tokens = state.cache_read_tokens.max(t);
            }
        }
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
            cache_creation_tokens: state.cache_creation_tokens,
            cache_read_tokens: state.cache_read_tokens,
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

    // message_stop：流的正式收尾帧。上游有时只在 message_delta 给 usage、
    // 不给 stop_reason（或完全不发 message_delta），此时靠这一帧补一个
    // Stop，否则下游客户端一直等不到 finish_reason（表现为"卡住不结束"）。
    if event_type == "message_stop" {
        if state.sent_finish {
            return None;
        }
        state.sent_finish = true;
        return Some(Ok(ChatChunk {
            id: state.id.clone(),
            model: state.model.clone(),
            delta: ChatDelta::default(),
            finish_reason: Some(FinishReason::Stop),
            usage: None,
        }));
    }

    // 流内 error 帧（overloaded_error 等）
    if event_type == "error" {
        let err = v.get("error").cloned().unwrap_or(Value::Null);
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("upstream reported a stream error")
            .to_string();
        // P2-9：HTTP 已 200，状态位只影响日志/指标/错误分桶 —— 但把
        // rate_limit/overloaded 一律记成 502 会让排障区分不出「流中途被
        // 限流」。按 Anthropic error.type 推导（其余仍 502）。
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

    // text_delta / input_json_delta（tool_use 参数增量）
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
                // 思考内容增量（扩展思考模型）：映射为 OpenAI reasoning_content。
                // 参照 new-api `StreamResponseClaude2OpenAI` 的 thinking_delta 分支。
                Some("thinking_delta") => {
                    if let Some(thinking) = delta.get("thinking").and_then(|t| t.as_str()) {
                        return Some(Ok(ChatChunk {
                            id: state.id.clone(),
                            model: state.model.clone(),
                            delta: ChatDelta {
                                content: None,
                                tool_calls: None,
                                reasoning: Some(thinking.to_string()),
                            },
                            finish_reason: None,
                            usage: None,
                        }));
                    }
                }
                // 签名增量：new-api 以 "\n" 作为 reasoning 占位（签名本身
                // 不可流式回放给客户端，仅保留换行分隔）。
                Some("signature_delta") => {
                    return Some(Ok(ChatChunk {
                        id: state.id.clone(),
                        model: state.model.clone(),
                        delta: ChatDelta {
                            content: None,
                            tool_calls: None,
                            reasoning: Some("\n".to_string()),
                        },
                        finish_reason: None,
                        usage: None,
                    }));
                }
                // 引用增量：AIGX 的 ChatDelta 无 annotations 承载位，静默跳过
                // （citations_delta 不产出 chunk，避免污染内容流）。
                Some("citations_delta") => {}
                // tool_use 参数增量：Anthropic 以 input_json_delta 分片发送
                // tool 调用参数。映射为 OpenAI 风格的 tool_calls 增量（index 按
                // content_block 的 index），供下游流式编码器拼装 tool_use 块。
                Some("input_json_delta") => {
                    if let Some(pj) = delta.get("partial_json").and_then(|p| p.as_str()) {
                        let block_index =
                            v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                        // 密集索引重映射（参照 new-api ClaudeToChatStreamState）：
                        // 密集索引重映射（参照 new-api ClaudeToChatStreamState）：
                        // tool_use 的 content_block index 与文本/thinking 块共用同一
                        // 序号空间，直接透传会在下游 tool_calls 数组留下空洞。这里
                        // 将工具块映射为独立的密集索引。
                        let tool_index = state.tool_index(block_index);
                        return Some(Ok(ChatChunk {
                            id: state.id.clone(),
                            model: state.model.clone(),
                            delta: ChatDelta {
                                content: None,
                                tool_calls: Some(vec![super::ToolCallDelta {
                                    index: tool_index,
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

    // content_block_start（tool_use）：产出带 id/name 的 tool_call 增量，
    // 供下游流式编码器开启 tool_use 内容块。
    if event_type == "content_block_start" {
        if let Some(block) = v.get("content_block") {
            if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                let block_index = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                let id = block.get("id").and_then(|i| i.as_str()).map(String::from);
                let name = block.get("name").and_then(|n| n.as_str()).map(String::from);
                // 密集索引重映射（与 input_json_delta 分支一致）
                let tool_index = state.tool_index(block_index);
                return Some(Ok(ChatChunk {
                    id: state.id.clone(),
                    model: state.model.clone(),
                    delta: ChatDelta {
                        content: None,
                        tool_calls: Some(vec![super::ToolCallDelta {
                            index: tool_index,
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

/// 流式状态：跨事件携带 message id / model / prompt token 计数
#[derive(Clone, Default)]
struct StreamState {
    id: String,
    model: String,
    input_tokens: u64,
    cache_creation_tokens: u64,
    cache_read_tokens: u64,
    /// content_block index → 密集 tool_calls index 映射（参照 new-api
    /// `ClaudeToChatStreamState.toolIndexByContentBlock`）
    tool_index_by_block: std::collections::BTreeMap<usize, usize>,
    next_tool_index: usize,
    /// 是否已发过 finish_reason（message_delta 或 message_stop 其一）。
    /// 用于 message_stop 兜底：上游有时在 message_delta 里不给 stop_reason，
    /// 只靠 message_stop 收尾 —— 不补这一帧下游会一直等不到结束标记。
    sent_finish: bool,
}

/// B-06：Anthropic 原生 SSE 流 → OpenAI `chat.completion.chunk` SSE 帧的归一化器。
///
/// 复用 [`parse_stream_event`]（与 AnthropicBridge 流式路径同一份解析逻辑：
/// `usage` 的 input/output→prompt/completion、`thinking_delta`→`reasoning`、
/// `tool_use` 的 content_block_start/input_json_delta→`tool_calls`）。
///
/// 供 **chat_test 显式 `protocol:anthropic` 透传路径**使用：此前那条路径原样
/// 转发 Anthropic 原生字节，前端 `handleSseFrame` 只认 `delta.text`，于是
/// usage / thinking / tool_use 全部丢失（B-06）。现在改为经本归一化器，输出与
/// 账号池链路同款的 OpenAI chunk（前端零改动）。
///
/// 输出是 `data: {chunk}\n\n`；正常收尾在 `message_stop` 后补 `data: [DONE]\n\n`。
pub(crate) struct AnthropicSseNormalizer {
    id: String,
    model: String,
    state: StreamState,
    done: bool,
}

impl AnthropicSseNormalizer {
    pub(crate) fn new(id: &str, model: &str) -> Self {
        Self {
            id: id.to_string(),
            model: model.to_string(),
            state: StreamState {
                id: id.to_string(),
                model: model.to_string(),
                ..Default::default()
            },
            done: false,
        }
    }

    /// 喂一个 SSE `data:` 负载，返回应下发给前端的字节（可能是空串）。
    pub(crate) fn feed(&mut self, payload: &str) -> String {
        if self.done {
            return String::new();
        }
        let chunk = match parse_stream_event(payload, &self.id, &self.model, &mut self.state) {
            Some(Ok(chunk)) => chunk,
            Some(Err(e)) => {
                // 流内错误：合成标准 SSE 错误帧并收尾（与 chat_test 其它链路同款）。
                let safe = crate::error_translate::sanitize_error_message(&e.to_string());
                let err = serde_json::json!({
                    "error": { "message": safe, "type": "upstream_error", "code": "upstream_error" }
                });
                self.done = true;
                return format!("event: error\ndata: {err}\n\ndata: [DONE]\n\n");
            }
            None => return String::new(),
        };
        let mut out = chunk_to_openai_sse(&chunk);
        // message_stop 由 parse_stream_event 转成 finish_reason=Stop 的 chunk；
        // 该 chunk 之后补 [DONE] 收尾，前端据此结束（OpenAI 口径）。
        if chunk.finish_reason.is_some() && self.state.sent_finish {
            self.done = true;
            out.push_str("data: [DONE]\n\n");
        }
        out
    }

    /// 流结束（上游关闭）时调用：若尚未收尾，补一个 [DONE]。
    pub(crate) fn finish(&mut self) -> String {
        if self.done {
            return String::new();
        }
        self.done = true;
        "data: [DONE]\n\n".to_string()
    }
}

/// B-06：把归一化后的 `ChatChunk` 序列化成 OpenAI `chat.completion.chunk` SSE 帧
/// （与 `account_chat_test_stream` 同款形状）。一个 chunk 可能同时带 finish_reason
/// 和 usage（Anthropic `message_delta`）→ 先发带 finish 的 delta 帧，再发 usage
/// 帧（`choices:[]`），与 OpenAI include_usage 终帧顺序一致。
fn chunk_to_openai_sse(chunk: &ChatChunk) -> String {
    let mut out = String::new();
    let has_delta = chunk.delta.content.is_some()
        || chunk.delta.reasoning.is_some()
        || chunk.delta.tool_calls.is_some()
        || chunk.finish_reason.is_some();
    if has_delta {
        let mut delta = serde_json::Map::new();
        if let Some(content) = &chunk.delta.content {
            delta.insert("content".to_string(), Value::String(content.clone()));
        }
        if let Some(reasoning) = &chunk.delta.reasoning {
            delta.insert(
                "reasoning_content".to_string(),
                Value::String(reasoning.clone()),
            );
        }
        if let Some(tool_calls) = &chunk.delta.tool_calls {
            delta.insert(
                "tool_calls".to_string(),
                Value::Array(
                    tool_calls
                        .iter()
                        .map(|tc| {
                            serde_json::json!({
                                "index": tc.index,
                                "id": tc.id,
                                "type": "function",
                                "function": { "name": tc.function_name, "arguments": tc.arguments },
                            })
                        })
                        .collect(),
                ),
            );
        }
        let finish = chunk.finish_reason.map(|fr| match fr {
            FinishReason::Stop => "stop",
            FinishReason::Length => "length",
            FinishReason::ContentFilter => "content_filter",
            FinishReason::ToolCalls => "tool_calls",
        });
        let frame = serde_json::json!({
            "id": chunk.id,
            "object": "chat.completion.chunk",
            "created": chrono::Utc::now().timestamp(),
            "model": chunk.model,
            "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
        });
        out.push_str(&format!("data: {frame}\n\n"));
    }
    if let Some(stats) = &chunk.usage {
        let frame = serde_json::json!({
            "id": chunk.id,
            "object": "chat.completion.chunk",
            "created": chrono::Utc::now().timestamp(),
            "model": chunk.model,
            "choices": [],
            "usage": {
                "prompt_tokens": stats.prompt_tokens,
                "completion_tokens": stats.completion_tokens,
                "total_tokens": stats.total_tokens,
            },
        });
        out.push_str(&format!("data: {frame}\n\n"));
    }
    out
}

impl StreamState {
    /// 将 Anthropic content_block index 映射为密集的 tool_calls index。
    /// 首次遇到某工具块时分配下一个连续索引，之后复用。
    fn tool_index(&mut self, block_index: usize) -> usize {
        if let Some(i) = self.tool_index_by_block.get(&block_index) {
            return *i;
        }
        let i = self.next_tool_index;
        self.next_tool_index += 1;
        self.tool_index_by_block.insert(block_index, i);
        i
    }
}

impl AnthropicBridge {
    /// chat 的实际实现；`model` 为上游模型名（failover 可覆盖），消息体按引用共享。
    async fn chat_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatResponse, BridgeError> {
        let body = self.build_body(req, false, model);
        let resp = crate::debug_traffic::traced(
            self.post(&self.messages_url(), &body)
                .timeout(crate::bridge::nonstream_request_timeout()),
            ctx,
        )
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
                parse_anthropic_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        parse_response(&json, model)
    }

    /// chat_stream 的实际实现；语义同 [`AnthropicBridge::chat_impl`]。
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
                parse_anthropic_error,
            )
            .await);
        }

        let id = format!("msg_{}", uuid::Uuid::new_v4());
        let model = model.to_string();
        let byte_stream = resp.bytes_stream();

        // 参照 openai.rs 的 unfold 模式：把可变解码器与流状态作为种子放入
        // unfold 闭包，避免 `flat_map` 闭包捕获 `&mut decoder`/`&mut state`
        // 跨 poll 边界（不符合 `Send` 约束）。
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
                    // 优先吐出上一批积压的 chunk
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
                                            pending.push_back(chunk);
                                        }
                                    }
                                    // Anthropic 不用 [DONE] 标记，SseDecoder 的 Done
                                    // 事件在此不会触发；流结束由 message_stop 事件处理。
                                    crate::sse::SseEvent::Done => {}
                                    crate::sse::SseEvent::Error(msg) => {
                                        ended = true;
                                        pending.push_back(Err(BridgeError::UpstreamDecode(msg)));
                                        break;
                                    }
                                }
                            }
                            // 继续循环：下一次迭代吐出积压 chunk 或拉取更多数据
                        }
                        Some(Err(e)) => {
                            ended = true;
                            pending.push_back(Err(BridgeError::Transport(e.to_string())));
                        }
                        None => {
                            // 流结束：缓冲区里可能还有最后一帧没有尾随空行
                            // （部分上游省略最后的 `\n\n`）。补解析一次，
                            // 否则会丢掉终帧（常含 message_delta.usage）。
                            ended = true;
                            match decoder.finish() {
                                Some(crate::sse::SseEvent::Data(payload)) => {
                                    if let Some(chunk) =
                                        parse_stream_event(&payload, &id, &model, &mut state)
                                    {
                                        return Some((
                                            chunk,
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
                                }
                                Some(crate::sse::SseEvent::Error(msg)) => {
                                    return Some((
                                        Err(BridgeError::UpstreamDecode(msg)),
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
impl Bridge for AnthropicBridge {
    fn name(&self) -> &'static str {
        "anthropic"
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

/// 构造一个 Anthropic 原生 Bridge 的 `Arc` 实例（供 ChannelStore/Hub 调度使用）。
pub fn make_bridge(base_url: &str, api_key: &str, client: &reqwest::Client) -> Arc<dyn Bridge> {
    Arc::new(AnthropicBridge::with_client(
        base_url,
        api_key,
        client.clone(),
    ))
}

/// 带渠道级特判的构造（GLM / MiniMax / Cline 等预置供应商渠道用）。
pub fn make_bridge_with_quirks(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    quirks: crate::channel::ChannelQuirks,
) -> Arc<dyn Bridge> {
    Arc::new(AnthropicBridge::with_client(base_url, api_key, client.clone()).with_quirks(quirks))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 从归一化输出里取出所有 `data: {...}` 帧（跳过 [DONE] 与非 JSON）。
    fn frames(out: &str) -> Vec<Value> {
        out.lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter(|d| *d != "[DONE]")
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .collect()
    }

    /// B-06：Anthropic 原生 SSE 经归一化后 —— thinking→reasoning_content、
    /// usage(input/output)→prompt/completion、tool_use→tool_calls，且以 [DONE] 收尾。
    #[test]
    fn anthropic_sse_normalizer_maps_thinking_usage_and_tool_use() {
        let mut n = AnthropicSseNormalizer::new("msg_x", "claude-x");

        // message_start：携带 input_tokens
        let s = n.feed(
            r#"{"type":"message_start","message":{"id":"msg_x","model":"claude-x","usage":{"input_tokens":11}}}"#,
        );
        assert!(s.is_empty(), "message_start 不产出帧");

        // thinking 增量
        let s = n.feed(
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想一想"}}"#,
        );
        let f = frames(&s);
        assert_eq!(f[0]["choices"][0]["delta"]["reasoning_content"], "想一想");

        // 正文增量
        let s = n.feed(
            r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}"#,
        );
        assert_eq!(frames(&s)[0]["choices"][0]["delta"]["content"], "你好");

        // tool_use 起始
        let s = n.feed(
            r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_1","name":"search"}}"#,
        );
        let f = frames(&s);
        assert_eq!(
            f[0]["choices"][0]["delta"]["tool_calls"][0]["function"]["name"],
            "search"
        );

        // tool 参数增量
        let s = n.feed(
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"q\":1}"}}"#,
        );
        let f = frames(&s);
        assert_eq!(
            f[0]["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"],
            "{\"q\":1}"
        );

        // message_delta：finish + usage(output_tokens)，并在 finish 后补 [DONE]
        let s = n.feed(
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}"#,
        );
        let f = frames(&s);
        // 同帧同时产出 finish 帧与 usage 帧
        let usage_frame = f
            .iter()
            .find(|fr| fr.get("usage").is_some())
            .expect("应有 usage 帧");
        assert_eq!(usage_frame["usage"]["prompt_tokens"], 11);
        assert_eq!(usage_frame["usage"]["completion_tokens"], 7);
        assert_eq!(usage_frame["usage"]["total_tokens"], 18);
        assert!(s.contains("[DONE]"), "finish 后应收尾 [DONE]: {s}");

        // 随后的 message_stop：已收尾，不再产出
        let s = n.feed(r#"{"type":"message_stop"}"#);
        assert!(s.is_empty(), "已收尾后 message_stop 不应再产出: {s}");
    }

    /// B-06：上游只发 message_stop、不发 message_delta 时，由 message_stop 补
    /// finish 并收尾 [DONE]。
    #[test]
    fn anthropic_sse_normalizer_message_stop_alone_finishes() {
        let mut n = AnthropicSseNormalizer::new("msg_w", "claude-w");
        let s = n.feed(r#"{"type":"message_stop"}"#);
        assert!(frames(&s)[0]["choices"][0]["finish_reason"] == "stop");
        assert!(s.contains("[DONE]"), "{s}");
    }

    /// B-06：上游流内错误帧 → 归一化输出标准 SSE 错误帧。
    #[test]
    fn anthropic_sse_normalizer_maps_stream_error() {
        let mut n = AnthropicSseNormalizer::new("msg_y", "claude-y");
        let s = n.feed(r#"{"type":"error","error":{"type":"overloaded_error","message":"busy"}}"#);
        assert!(s.contains("event: error"), "{s}");
        assert!(s.contains("[DONE]"), "{s}");
    }

    /// B-06：未收到 message_stop 时，finish() 必须补 [DONE]。
    #[test]
    fn anthropic_sse_normalizer_finish_appends_done() {
        let mut n = AnthropicSseNormalizer::new("msg_z", "claude-z");
        assert_eq!(n.finish(), "data: [DONE]\n\n");
        // 幂等：再次 finish 不再产出
        assert!(n.finish().is_empty());
    }

    /// P1-2：非流式 200 无 content 数组 → UpstreamDecode（不得空消息成功）；
    /// 反向对照：合法 content（含空数组）仍成功。
    #[test]
    fn parse_response_requires_content_array() {
        match parse_response(
            &serde_json::json!({"type":"error","error":{"message":"boom"}}),
            "m",
        ) {
            Err(BridgeError::UpstreamDecode(msg)) => assert!(msg.contains("content"), "{msg}"),
            other => panic!("无 content 必须 UpstreamDecode，实际：{:?}", other.err()),
        }
        let ok = parse_response(
            &serde_json::json!({"content":[],"stop_reason":"end_turn"}),
            "m",
        )
        .expect("空 content 数组是合法空完成");
        assert_eq!(ok.finish_reason, FinishReason::Stop);
    }

    /// P2-9：流内 error 帧按 error.type 推导状态
    /// （限流 429 / 过载 503 / 其余 502）。
    #[test]
    fn parse_stream_event_error_frame_status_by_type() {
        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 429);

        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"type":"error","error":{"type":"overloaded_error","message":"busy"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 503);

        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"type":"error","error":{"type":"api_error","message":"boom"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 502);

        // 反向对照：message_stop 仍是正常收尾
        let mut state = StreamState::default();
        assert!(
            parse_stream_event(r#"{"type":"message_stop"}"#, "id", "m", &mut state)
                .expect("帧存在")
                .is_ok()
        );
    }

    /// P3（A2A v3.6.6）：渠道级 extraBody 注入同样作用于 Anthropic 请求体。
    #[test]
    fn extra_body_quirks_apply_in_anthropic_body() {
        use crate::bridge::ChatFormat;
        let req = ChatFormat {
            model: "claude-x".into(),
            messages: vec![crate::bridge::ChatMessage {
                role: crate::bridge::Role::User,
                content: Some("hi".into()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: None,
            max_tokens: Some(64),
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
        let mut quirks = crate::channel::ChannelQuirks::default();
        quirks.extra_body.insert(
            "metadata".to_string(),
            serde_json::json!({ "user_id": "u1" }),
        );
        quirks
            .extra_body
            .insert("model".to_string(), serde_json::json!("hijack"));
        let bridge =
            super::AnthropicBridge::with_client("https://x", "k", crate::test_http_client())
                .with_quirks(quirks);
        let body = bridge.build_body(&req, false, &req.model);
        assert_eq!(
            body["metadata"],
            serde_json::json!({ "user_id": "u1" }),
            "extraBody 必须进 Anthropic 请求体"
        );
        assert_eq!(body["model"], serde_json::json!("claude-x"), "保护键 model");
    }
}
