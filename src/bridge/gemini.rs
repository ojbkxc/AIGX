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
use std::collections::{HashMap, VecDeque};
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
    quirks: crate::channel::ChannelQuirks,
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
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    /// 附加渠道级上游特判（额外请求头与 URL 查询后缀）。
    pub fn with_quirks(mut self, quirks: crate::channel::ChannelQuirks) -> Self {
        self.quirks = quirks;
        self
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
            quirks: crate::channel::ChannelQuirks::default(),
        }
    }

    /// 非流式端点：
    /// - API key 模式：`{base_url}/models/{model}:generateContent`
    /// - Vertex 模式：`{api_base}/publishers/google/models/{model}:generateContent`
    fn generate_url(&self, model: &str) -> String {
        let url = match &self.auth {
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
        };
        self.quirks.append_suffix(&url)
    }

    /// 流式端点：`...:streamGenerateContent?alt=sse`。
    ///
    /// `alt=sse` 让 Gemini 返回标准 SSE 格式（`data: {...}\n\n`），
    /// 否则返回 JSON 数组流（每帧是数组元素，非 SSE）。
    fn stream_url(&self, model: &str) -> String {
        let url = match &self.auth {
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
        };
        self.quirks.append_suffix(&url)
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
        self.quirks.apply_headers(req)
    }

    /// 将归一化 `ChatFormat` 转为 Gemini `generateContent` 请求体。
    ///
    /// 参照 burncloud `GeminiAdaptor::convert_request` + Gemini 官方文档：
    /// - `system` 消息提升为顶层 `systemInstruction`（Gemini 1.5+）
    /// - `assistant` → `model`，其他角色 → `user`
    /// - `content` / `content_blocks` → `parts: [{text} | {inlineData} | {fileData}]`
    /// - `temperature`/`max_tokens` → `generationConfig`（camelCase）
    /// - `tools` → `functionDeclarations`；assistant `tool_calls` →
    ///   `functionCall` parts；tool 角色消息 → `functionResponse` part
    ///
    /// Gemini 的流式由 URL 决定，body 里**不能**出现 `stream` 字段
    /// （直连 Google 会报 `Unknown name "stream"`）。
    fn build_body_for_model(&self, req: &ChatFormat, model: &str) -> Value {
        let mut system_parts: Vec<String> = Vec::new();
        let mut contents: Vec<Value> = Vec::new();
        let mut tool_name_by_id: HashMap<&str, &str> = HashMap::new();
        for m in &req.messages {
            if let Some(tool_calls) = &m.tool_calls {
                for tc in tool_calls {
                    if !tc.id.is_empty() && !tc.function_name.is_empty() {
                        tool_name_by_id.insert(tc.id.as_str(), tc.function_name.as_str());
                    }
                }
            }
        }

        for m in &req.messages {
            match m.role {
                Role::System => {
                    // 系统消息合并为顶层 systemInstruction
                    let s = m.content_str();
                    if !s.is_empty() {
                        system_parts.push(s.to_string());
                    }
                }
                Role::Tool => {
                    // OpenAI 客户端的 tool 消息经常只传 tool_call_id 不带 name；
                    // Gemini 要求 functionResponse.name 不能为空，否则直接 400。
                    let name = m
                        .name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            m.tool_call_id
                                .as_deref()
                                .and_then(|id| tool_name_by_id.get(id).copied())
                        })
                        .unwrap_or("");
                    let response: Value = serde_json::from_str(m.content_str())
                        .unwrap_or_else(|_| serde_json::json!({ "result": m.content_str() }));
                    let fn_resp_part = serde_json::json!({
                        "functionResponse": { "name": name, "response": response }
                    });
                    // 并行工具调用会产生连续多条 Role::Tool，合并进同一 user turn 的 parts，
                    // 避免连续两个 role=user 破坏 Gemini 对话轮次交替校验。
                    let merged_into_prev = contents
                        .last_mut()
                        .and_then(|last| {
                            let is_user_fn_resp =
                                last.get("role").and_then(Value::as_str) == Some("user")
                                    && last.get("parts").and_then(Value::as_array).is_some_and(
                                        |arr| {
                                            arr.iter().any(|p| p.get("functionResponse").is_some())
                                        },
                                    );
                            if !is_user_fn_resp {
                                return None;
                            }
                            last.get_mut("parts").and_then(Value::as_array_mut)
                        })
                        .map(|arr| {
                            arr.push(fn_resp_part.clone());
                        })
                        .is_some();
                    if !merged_into_prev {
                        contents.push(serde_json::json!({
                            "role": "user",
                            "parts": [fn_resp_part],
                        }));
                    }
                }
                Role::User | Role::Assistant => {
                    // Gemini 角色：assistant → model，user → user
                    let role = if matches!(m.role, Role::Assistant) {
                        "model"
                    } else {
                        "user"
                    };
                    let mut parts: Vec<Value> = Vec::new();
                    if let Some(blocks) = &m.content_blocks {
                        append_gemini_content_parts(&mut parts, blocks);
                    }
                    if parts.is_empty() {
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
        if let Some(effort) = req.reasoning_effort.as_deref() {
            apply_thinking_config(&mut gen_config, model, effort);
        }
        // OpenAI 透传字段：只映射 Gemini generationConfig 支持的部分；
        // 其余（stream_options / parallel_tool_calls / logit_bias / service_tier …）
        // 直接丢弃。以前整包 merge 到 body 顶层，Gemini 会报
        // `Unknown name "presence_penalty"/"seed"/"stream_options"`。
        if let Some(extra) = &req.extra {
            apply_openai_extra(&mut gen_config, extra);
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

        // 注意：Gemini 原生接口**不接受** body 里的 `stream` 字段
        //（流式由 URL 的 `:streamGenerateContent` 决定）。曾经为兼容
        // 「部分代理」加过 `stream:true`，结果直连 Google 报
        // `Unknown name "stream"`，已删除；需要 body 流式标志的代理请走
        // OpenAI 兼容渠道。

        body
    }
}

/// 将 `content_blocks`（OpenAI / Responses 多模态数组）转为 Gemini `parts`。
/// 支持文本、图像与视频：data URI 走 `inlineData`，`gs://` / `https://` 走 `fileData`。
pub(crate) fn append_gemini_content_parts(parts: &mut Vec<Value>, blocks: &[Value]) {
    for b in blocks {
        match b.get("type").and_then(Value::as_str) {
            Some("text") | Some("input_text") | Some("output_text") => {
                if let Some(t) = b
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    parts.push(serde_json::json!({ "text": t }));
                }
            }
            Some("image_url") | Some("input_image") => {
                if let Some(url) = media_url(b, "image_url") {
                    push_gemini_media_part(parts, &url);
                }
            }
            Some("video_url") | Some("input_video") | Some("video") => {
                if let Some(url) = media_url(b, "video_url").or_else(|| media_url(b, "video")) {
                    push_gemini_media_part(parts, &url);
                }
            }
            _ => {}
        }
    }
}

/// 取媒体块的 URL：`{url}` 对象、裸字符串或块自带的 `url` 字段。
fn media_url(part: &Value, key: &str) -> Option<String> {
    let raw = part.get(key)?;
    raw.as_str()
        .map(String::from)
        .or_else(|| raw.get("url").and_then(Value::as_str).map(String::from))
        .or_else(|| part.get("url").and_then(Value::as_str).map(String::from))
}

/// data URI → `inlineData`；远程 `gs://` / `https://` → `fileData`。
fn push_gemini_media_part(parts: &mut Vec<Value>, url: &str) {
    if let Some((mime, data)) = parse_gemini_data_uri(url) {
        parts.push(serde_json::json!({
            "inlineData": { "mimeType": mime, "data": data }
        }));
    } else if url.starts_with("gs://") || url.starts_with("https://") {
        parts.push(serde_json::json!({
            "fileData": { "fileUri": url }
        }));
    }
}

fn parse_gemini_data_uri(url: &str) -> Option<(String, String)> {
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

/// OpenAI `reasoning_effort` → Gemini `thinkingConfig`（仅限 Gemini 2.5 / 3 / thinking 系列，
/// 旧版 Gemini 1.5/2.0 对未知字段会直接 400）。
fn apply_thinking_config(
    gen_config: &mut serde_json::Map<String, Value>,
    model: &str,
    effort: &str,
) {
    let lower_model = model.to_ascii_lowercase();
    let supports_thinking = lower_model.contains("2.5")
        || lower_model.contains("gemini-3")
        || lower_model.contains("thinking");
    if !supports_thinking {
        return;
    }
    let budget: i64 = match effort.trim().to_ascii_lowercase().as_str() {
        "none" | "off" => 0,
        "minimal" | "low" => 1024,
        "medium" => 8192,
        "high" | "xhigh" => 24576,
        _ => return,
    };
    gen_config.insert(
        "thinkingConfig".into(),
        serde_json::json!({
            "thinkingBudget": budget,
            "includeThoughts": budget > 0,
        }),
    );
}

/// OpenAI 透传字段 → Gemini `generationConfig` 的受支持子集。
///
/// 只映射有明确对应关系的字段；未知字段一律丢弃（Gemini 对未知字段报错，
/// 不像 OpenAI 那样忽略）。`max_completion_tokens` 仅在调用方没给
/// `max_tokens` 时生效（后者已先写入 `maxOutputTokens`）。
fn apply_openai_extra(gen_config: &mut serde_json::Map<String, Value>, extra: &Value) {
    let Some(obj) = extra.as_object() else {
        return;
    };
    if let Some(seed) = obj.get("seed").and_then(Value::as_i64) {
        gen_config.insert("seed".into(), serde_json::json!(seed));
    }
    for (src, dst) in [
        ("presence_penalty", "presencePenalty"),
        ("frequency_penalty", "frequencyPenalty"),
    ] {
        if let Some(v) = obj.get(src).and_then(Value::as_f64) {
            gen_config.insert(dst.into(), serde_json::json!(v));
        }
    }
    if !gen_config.contains_key("maxOutputTokens") {
        if let Some(v) = obj.get("max_completion_tokens").and_then(Value::as_i64) {
            gen_config.insert("maxOutputTokens".into(), serde_json::json!(v));
        }
    }
    if let Some(n) = obj.get("n").and_then(Value::as_i64) {
        if (2..=8).contains(&n) {
            gen_config.insert("candidateCount".into(), serde_json::json!(n));
        }
    }
    if let Some(rf) = obj.get("response_format") {
        apply_response_format(gen_config, rf);
    }
}

/// OpenAI `response_format` → Gemini `responseMimeType` / `responseSchema`。
fn apply_response_format(gen_config: &mut serde_json::Map<String, Value>, rf: &Value) {
    match rf.get("type").and_then(Value::as_str).unwrap_or("") {
        "json_object" => {
            gen_config.insert(
                "responseMimeType".into(),
                serde_json::json!("application/json"),
            );
        }
        "json_schema" => {
            gen_config.insert(
                "responseMimeType".into(),
                serde_json::json!("application/json"),
            );
            if let Some(schema) = rf.pointer("/json_schema/schema") {
                if let Some(sanitized) = sanitize_gemini_schema(schema) {
                    gen_config.insert("responseSchema".into(), sanitized);
                }
            }
        }
        _ => {}
    }
}

/// OpenAI/JSON Schema → Gemini `Schema` 支持的子集。
///
/// Gemini 对未知字段直接报错（`Unknown name "$schema"/"additionalProperties"`），
/// 因此这里做递归白名单清洗：
/// - 删除 `$schema` / `$id` / `$comment` / `additionalProperties` /
///   `definitions` / `$defs` / `patternProperties` / `if/then/else` / `not` /
///   `exclusiveMinimum` / `exclusiveMaximum` / `multipleOf` / `uniqueItems` 等；
/// - `$ref` 就地内联（`$defs` / `definitions` 根表），递归有深度上限；
/// - `allOf` 合并（properties 并集 + required 并集）；
/// - `oneOf` → `anyOf`（Gemini 只认 anyOf）；`const` → `enum:[值]`；
/// - `type: ["string","null"]` → `type:"string" + nullable:true`；
/// - `format` 只保留 Gemini 认识的值。
fn sanitize_gemini_schema(schema: &Value) -> Option<Value> {
    let defs = collect_schema_defs(schema);
    sanitize_schema_node(schema, &defs, 0)
}

fn collect_schema_defs(root: &Value) -> serde_json::Map<String, Value> {
    let mut defs = serde_json::Map::new();
    for key in ["definitions", "$defs"] {
        if let Some(obj) = root.get(key).and_then(Value::as_object) {
            for (k, v) in obj {
                defs.insert(k.clone(), v.clone());
            }
        }
    }
    defs
}

fn sanitize_schema_node(
    node: &Value,
    defs: &serde_json::Map<String, Value>,
    depth: usize,
) -> Option<Value> {
    if depth > 16 {
        return None;
    }
    let obj = node.as_object()?;
    if let Some(reference) = obj.get("$ref").and_then(Value::as_str) {
        let key = reference.rsplit('/').next().unwrap_or("");
        return defs
            .get(key)
            .and_then(|target| sanitize_schema_node(target, defs, depth + 1));
    }
    // allOf：合并各分支的对象约束（properties / required 取并集）
    if let Some(all) = obj.get("allOf").and_then(Value::as_array) {
        let mut merged = serde_json::Map::new();
        for item in all {
            let Some(sanitized) = sanitize_schema_node(item, defs, depth + 1) else {
                continue;
            };
            let Some(part) = sanitized.as_object() else {
                continue;
            };
            for (k, v) in part {
                match k.as_str() {
                    "properties" => {
                        let dst = merged
                            .entry("properties")
                            .or_insert_with(|| Value::Object(serde_json::Map::new()));
                        if let (Some(dst), Some(src)) = (dst.as_object_mut(), v.as_object()) {
                            for (pk, pv) in src {
                                dst.insert(pk.clone(), pv.clone());
                            }
                        }
                    }
                    "required" => {
                        let dst = merged
                            .entry("required")
                            .or_insert_with(|| Value::Array(Vec::new()));
                        if let (Some(dst), Some(src)) = (dst.as_array_mut(), v.as_array()) {
                            for item in src {
                                if !dst.contains(item) {
                                    dst.push(item.clone());
                                }
                            }
                        }
                    }
                    _ => {
                        merged.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        return Some(Value::Object(merged));
    }

    let mut out = serde_json::Map::new();
    for (k, v) in obj {
        match k.as_str() {
            "$schema"
            | "$id"
            | "$comment"
            | "$ref"
            | "$anchor"
            | "$dynamicRef"
            | "$recursiveRef"
            | "definitions"
            | "$defs"
            | "additionalProperties"
            | "patternProperties"
            | "propertyNames"
            | "unevaluatedProperties"
            | "dependentSchemas"
            | "dependentRequired"
            | "if"
            | "then"
            | "else"
            | "not"
            | "exclusiveMinimum"
            | "exclusiveMaximum"
            | "multipleOf"
            | "uniqueItems"
            | "contains"
            | "minContains"
            | "maxContains"
            | "contentMediaType"
            | "contentEncoding"
            | "examples"
            | "deprecated"
            | "readOnly"
            | "writeOnly"
            | "discriminator"
            | "xml"
            | "externalDocs" => {}
            "oneOf" | "anyOf" => {
                if let Some(arr) = v.as_array() {
                    let items: Vec<Value> = arr
                        .iter()
                        .filter_map(|item| sanitize_schema_node(item, defs, depth + 1))
                        .collect();
                    if !items.is_empty() {
                        out.insert("anyOf".into(), Value::Array(items));
                    }
                }
            }
            "const" => {
                out.insert("enum".into(), Value::Array(vec![v.clone()]));
            }
            "type" => {
                if let Some(arr) = v.as_array() {
                    let mut nullable = false;
                    let mut types: Vec<String> = Vec::new();
                    for t in arr {
                        match t.as_str() {
                            Some("null") => nullable = true,
                            Some(other) => types.push(other.to_string()),
                            None => {}
                        }
                    }
                    if types.len() == 1 {
                        out.insert("type".into(), serde_json::json!(types[0]));
                        if nullable {
                            out.insert("nullable".into(), serde_json::json!(true));
                        }
                    } else if types.len() > 1 {
                        let any: Vec<Value> = types
                            .iter()
                            .map(|t| serde_json::json!({ "type": t }))
                            .collect();
                        out.insert("anyOf".into(), Value::Array(any));
                        if nullable {
                            out.insert("nullable".into(), serde_json::json!(true));
                        }
                    }
                } else {
                    out.insert("type".into(), v.clone());
                }
            }
            "properties" => {
                if let Some(props) = v.as_object() {
                    let mut cleaned = serde_json::Map::new();
                    for (name, prop) in props {
                        if let Some(sanitized) = sanitize_schema_node(prop, defs, depth + 1) {
                            cleaned.insert(name.clone(), sanitized);
                        }
                    }
                    out.insert("properties".into(), Value::Object(cleaned));
                }
            }
            "items" => {
                if let Some(sanitized) = sanitize_schema_node(v, defs, depth + 1) {
                    out.insert("items".into(), sanitized);
                }
            }
            "format" => {
                let f = v.as_str().unwrap_or("");
                if matches!(
                    f,
                    "enum" | "date-time" | "int32" | "int64" | "float" | "double" | "byte"
                ) {
                    out.insert("format".into(), v.clone());
                }
            }
            // 其余（description/title/default/enum/required/min*/max*/pattern/
            // minimum/maximum/propertyOrdering/example）都是 Gemini 支持的原样保留。
            _ => {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Some(Value::Object(out))
}

/// OpenAI 形状 tools → Gemini `functionDeclarations` 形状：
/// `{type:"function",function:{name,description,parameters}}`
/// → `{name, description?, parameters?}`
pub(crate) fn translate_tools(tools: &[Value]) -> Vec<Value> {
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
                // Gemini 的 Schema 是 JSON Schema 子集：`$schema` /
                // `additionalProperties` / `$defs` 等会直接报错，必须先清洗。
                if let Some(sanitized) = sanitize_gemini_schema(params) {
                    tool.insert("parameters".into(), sanitized);
                }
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
        let body = self.build_body_for_model(req, model);
        let url = self.generate_url(model);
        let headers = self.auth_headers().await?;
        let resp = crate::debug_traffic::traced(
            self.post(&url, &body, &headers)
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
                UpstreamWire::Vertex,
                parse_gemini_error,
            )
            .await);
        }

        let json: Value = resp
            .json()
            .await
            .map_err(|e| BridgeError::UpstreamDecode(e.to_string()))?;

        parse_response(&json, model)
    }

    /// chat_stream 的实际实现；语义同 [`GeminiBridge::chat_impl`]。
    async fn chat_stream_impl(
        &self,
        req: &ChatFormat,
        model: &str,
        ctx: &BridgeContext,
    ) -> Result<ChatChunkStream, BridgeError> {
        self.ensure_vertex_model_supported(model)?;
        let body = self.build_body_for_model(req, model);
        let url = self.stream_url(model);
        let headers = self.auth_headers().await?;
        // 流式请求放宽总超时（共享 client 的 300s 是累计上限，会掐断长流）；
        // 响应头等待与 body 空闲分别由 `send_stream_request_with` /
        // `idle_timeout_stream` 约束。响应头窗口按 provider 选择：
        // Gemini/Vertex 可用 `gemini_first_event_timeout_secs` 单独放宽
        // （0 = 继承全局 headers_timeout_secs，审计 P1-4）。
        let headers_deadline = crate::bridge::first_event_deadline_for(self.name());
        let resp = crate::bridge::send_stream_request_with(
            crate::debug_traffic::traced(
                self.post(&url, &body, &headers)
                    .timeout(crate::bridge::stream_request_timeout()),
                ctx,
            ),
            headers_deadline,
        )
        .await?;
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
                Vec::<crate::sse::SseEvent>::new(),
            ),
            |(mut byte_stream, mut decoder, mut state, id, model, mut pending, mut events)| async move {
                use futures::StreamExt;
                loop {
                    if let Some(first) = pending.pop_front() {
                        return Some((
                            first,
                            (byte_stream, decoder, state, id, model, pending, events),
                        ));
                    }
                    if state.ended {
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
                                                Err(e) => {
                                                    state.ended = true;
                                                    pending.push_back(Err(e));
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                    crate::sse::SseEvent::Done => {
                                        if !state.sent_finish {
                                            state.sent_finish = true;
                                            if state.saw_content {
                                                let reason = if state.saw_tool_calls {
                                                    FinishReason::ToolCalls
                                                } else {
                                                    FinishReason::Stop
                                                };
                                                pending.push_back(Ok(ChatChunk {
                                                    id: state.id.clone(),
                                                    model: state.model.clone(),
                                                    delta: ChatDelta::default(),
                                                    finish_reason: Some(reason),
                                                    usage: None,
                                                }));
                                            } else {
                                                // 空流 + [DONE]：上游正常关闭但零产出，
                                                // 不得合成「正常完成」（P1-2 假成功）。
                                                pending
                                                    .push_back(Err(BridgeError::UpstreamDecode(
                                                    "gemini stream completed without any content"
                                                        .into(),
                                                )));
                                            }
                                        }
                                        state.ended = true;
                                    }
                                    crate::sse::SseEvent::Error(msg) => {
                                        state.ended = true;
                                        pending.push_back(Err(BridgeError::UpstreamDecode(msg)));
                                        break;
                                    }
                                }
                            }
                        }
                        Some(Err(e)) => {
                            state.ended = true;
                            pending.push_back(Err(BridgeError::Transport(e.to_string())));
                        }
                        None => {
                            let mut decode_errored = false;
                            // 流结束：补解析缓冲区里没有尾随空行的最后一帧
                            // （部分上游省略最后的 `\n\n`，直接丢弃会丢 usage）。
                            match decoder.finish() {
                                Some(crate::sse::SseEvent::Data(payload)) => {
                                    if let Some(chunk) =
                                        parse_stream_event(&payload, &id, &model, &mut state)
                                    {
                                        match chunk {
                                            Ok(c) => pending.push_back(Ok(c)),
                                            Err(e) => {
                                                decode_errored = true;
                                                pending.push_back(Err(e));
                                            }
                                        }
                                    }
                                }
                                Some(crate::sse::SseEvent::Error(msg)) => {
                                    decode_errored = true;
                                    pending.push_back(Err(BridgeError::UpstreamDecode(msg)));
                                }
                                _ => {}
                            }
                            // Gemini SSE 默认不发 [DONE]；若上游正常收尾却漏了 finishReason，
                            // 在**有内容**的非错误路径下补发终帧，防止客户端永久等待。
                            // 空流不得合成 Stop（P1-2）：转 Err 让下游按失败收尾。
                            if !decode_errored && !state.sent_finish {
                                state.sent_finish = true;
                                if state.saw_content {
                                    let reason = if state.saw_tool_calls {
                                        FinishReason::ToolCalls
                                    } else {
                                        FinishReason::Stop
                                    };
                                    pending.push_back(Ok(ChatChunk {
                                        id: state.id.clone(),
                                        model: state.model.clone(),
                                        delta: ChatDelta::default(),
                                        finish_reason: Some(reason),
                                        usage: None,
                                    }));
                                } else {
                                    pending.push_back(Err(BridgeError::UpstreamDecode(
                                        "gemini stream ended before any content or finish_reason"
                                            .into(),
                                    )));
                                }
                            }
                            state.ended = true;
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
    /// 本流是否已经触发了至少一次 tool_calls（Gemini 工具调用仍回 finishReason="STOP"）
    saw_tool_calls: bool,
    /// 本流是否产出过有效内容（文本/思考/工具调用）。EOF 的补终帧只对
    /// 有内容的流生效：空流不得合成为「正常完成」（P1-2 假成功）。
    saw_content: bool,
    /// 流是否已经终止（EOF 或流错误后停止轮询）
    ended: bool,
    /// 独占一个 part/帧的 thoughtSignature，留给紧随其后的 functionCall 消费
    pending_signature: Option<String>,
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
fn parse_usage(json: &Value) -> UsageStats {
    json.get("usageMetadata")
        .map(parse_usage_from_value)
        .unwrap_or_default()
}

/// 解析 Gemini 非流式响应为 `ChatResponse`。
///
/// 200 成功体形状校验（P1-2）：无 `candidates` 有两种已知含义——安全拦截的
/// 合法形态（`promptFeedback.blockReason` 存在）映射为 `content_filter` 收尾；
/// 其余（错误体混进 200/协议漂移）一律 `UpstreamDecode`，不得吞成「空答案成功」。
fn parse_response(json: &Value, fallback_model: &str) -> Result<ChatResponse, BridgeError> {
    // 错误响应由 capture_upstream_error_http 处理，此处理解成功响应
    let candidate = json.get("candidates").and_then(|c| c.get(0));
    if candidate.is_none() {
        if json
            .get("promptFeedback")
            .and_then(|p| p.get("blockReason"))
            .and_then(|r| r.as_str())
            .is_some()
        {
            // Gemini 对安全拦截的合法 200 形态：无 candidates + blockReason。
            // 如实映射为「被内容过滤截断的空完成」，而不是空答案的 Stop。
            return Ok(ChatResponse {
                id: format!("gemini_{}", uuid::Uuid::new_v4()),
                model: fallback_model.to_string(),
                message: ChatMessage::assistant(String::new()),
                finish_reason: FinishReason::ContentFilter,
                usage: parse_usage(json),
            });
        }
        return Err(BridgeError::UpstreamDecode(format!(
            "gemini upstream returned a 200 body without candidates (promptFeedback.blockReason={})",
            json.get("promptFeedback")
                .and_then(|p| p.get("blockReason"))
                .map(|r| r.to_string())
                .unwrap_or_else(|| "none".to_string())
        )));
    }

    // 拼接所有 parts 的 text（区分 thought: true 思考块与正文），同时收集 functionCall（工具调用）
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut tool_calls: Vec<super::ToolCall> = Vec::new();
    if let Some(parts) = candidate
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                if p.get("thought").and_then(Value::as_bool).unwrap_or(false) {
                    reasoning.push_str(t);
                } else {
                    text.push_str(t);
                }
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

    let mut finish_reason = candidate
        .and_then(|c| c.get("finishReason"))
        .and_then(|s| s.as_str())
        .map(parse_finish_reason)
        .unwrap_or(FinishReason::Stop);
    if !tool_calls.is_empty() && finish_reason == FinishReason::Stop {
        finish_reason = FinishReason::ToolCalls;
    }

    let usage = parse_usage(json);

    let mut msg = ChatMessage::assistant(text);
    if !reasoning.is_empty() {
        msg.reasoning = Some(reasoning);
    }
    if !tool_calls.is_empty() {
        msg.tool_calls = Some(tool_calls);
    }

    Ok(ChatResponse {
        id: format!("gemini_{}", uuid::Uuid::new_v4()),
        model: fallback_model.to_string(),
        message: msg,
        finish_reason,
        usage,
    })
}

/// 解析 Gemini 错误响应：`{error: {code, message, status}}`
///
/// Gemini 错误形状与 Vertex AI 一致（`status` 为 gRPC 规范码字符串，
/// 如 `INVALID_ARGUMENT`、`PERMISSION_DENIED`）。
pub(crate) fn parse_gemini_error(body: &[u8]) -> Option<UpstreamErrorView> {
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
        // P2-9：HTTP 已 200，状态只影响日志/指标/错误分桶；按 gRPC 状态码
        // （`status`）优先、HTTP 风格数值 `code` 兜底推导，限流/过载不再
        // 统一记成 502。
        let grpc_status = err.get("status").and_then(|s| s.as_str());
        let numeric_code = err.get("code").and_then(|c| c.as_i64());
        let status = match grpc_status {
            Some("RESOURCE_EXHAUSTED") => 429,
            Some("UNAVAILABLE") => 503,
            Some("UNAUTHENTICATED") => 401,
            Some("PERMISSION_DENIED") => 403,
            Some("NOT_FOUND") => 404,
            Some("INVALID_ARGUMENT") => 400,
            Some(_) => 502,
            None => numeric_code
                .filter(|c| (400..600).contains(c))
                .map(|c| c as u16)
                .unwrap_or(502),
        };
        return Some(Err(BridgeError::UpstreamStatus {
            status,
            message: message.clone(),
            parsed: Some(Box::new(UpstreamErrorView {
                kind: grpc_status.map(String::from),
                message: Some(message),
                code: numeric_code.map(|c| c.to_string()),
                param: None,
            })),
            wire: UpstreamWire::Vertex,
            retry_after: None,
        }));
    }

    let candidate = v.get("candidates").and_then(|c| c.get(0));

    // 提取文本增量、思考增量（thought: true）与 functionCall（工具调用）
    let mut text: Option<String> = None;
    let mut reasoning: Option<String> = None;
    let mut tool_calls: Vec<super::ToolCallDelta> = Vec::new();
    if let Some(parts) = candidate
        .and_then(|c| c.get("content"))
        .and_then(|c| c.get("parts"))
        .and_then(|p| p.as_array())
    {
        for p in parts {
            let sig = p
                .get("thoughtSignature")
                .or_else(|| p.get("thought_signature"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(sig) = sig {
                state.pending_signature = Some(sig);
            }
            if let Some(t) = p.get("text").and_then(|t| t.as_str()) {
                if p.get("thought").and_then(Value::as_bool).unwrap_or(false) {
                    reasoning = Some(match reasoning.take() {
                        Some(prev) => format!("{prev}{t}"),
                        None => t.to_string(),
                    });
                } else {
                    text = Some(match text.take() {
                        Some(prev) => format!("{prev}{t}"),
                        None => t.to_string(),
                    });
                }
            }
            if let Some(fc) = p.get("functionCall") {
                let name = fc.get("name").and_then(|n| n.as_str()).unwrap_or("");
                let args = fc.get("args").cloned().unwrap_or(serde_json::json!({}));
                let index = state.tool_call_count;
                state.tool_call_count += 1;
                state.saw_tool_calls = true;
                tool_calls.push(super::ToolCallDelta {
                    index,
                    id: Some(format!("call_{}", uuid::Uuid::new_v4().simple())),
                    function_name: Some(name.to_string()),
                    arguments: Some(args.to_string()),
                    signature: state.pending_signature.take(),
                });
            }
        }
    }

    // 提取 finishReason
    let mut finish = candidate
        .and_then(|c| c.get("finishReason"))
        .and_then(|s| s.as_str())
        .map(parse_finish_reason);
    if finish == Some(FinishReason::Stop) && state.saw_tool_calls {
        finish = Some(FinishReason::ToolCalls);
    }

    // 提取 usageMetadata（终帧携带）
    let usage = v.get("usageMetadata").map(parse_usage_from_value);

    // 跳过空帧（无文本、无思考、无 finish、无 usage、无工具调用）
    if text.is_none()
        && reasoning.is_none()
        && finish.is_none()
        && usage.is_none()
        && tool_calls.is_empty()
    {
        return None;
    }

    // P1-2：记录「本流曾产出过有效内容」——EOF 补终帧/合成 Stop 只对
    // 有内容的流生效，空流交给下游按失败收尾，不得伪造成功。
    if text.as_deref().is_some_and(|t| !t.is_empty())
        || reasoning.as_deref().is_some_and(|t| !t.is_empty())
        || !tool_calls.is_empty()
    {
        state.saw_content = true;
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
            reasoning,
        },
        finish_reason: finish,
        usage,
    }))
}

/// 从 usageMetadata 子对象解析（非流式/流式共用）
fn parse_usage_from_value(u: &Value) -> UsageStats {
    let prompt = u
        .get("promptTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let thoughts = u
        .get("thoughtsTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let mut candidates = u
        .get("candidatesTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let total = u
        .get("totalTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    if candidates == 0 && total > prompt + thoughts {
        candidates = total - prompt - thoughts;
    }
    let completion = candidates.saturating_add(thoughts);
    let total = if total > 0 {
        total
    } else {
        prompt.saturating_add(completion)
    };
    let cached = u
        .get("cachedContentTokenCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    UsageStats {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cached_prompt_tokens: cached,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
    }
}

/// 构造带渠道特判（headers / url_suffix）的 Gemini Bridge。
pub fn make_bridge_with_quirks(
    base_url: &str,
    api_key: &str,
    client: &reqwest::Client,
    quirks: crate::channel::ChannelQuirks,
) -> Arc<dyn Bridge> {
    Arc::new(GeminiBridge::with_client(base_url, api_key, client.clone()).with_quirks(quirks))
}

/// 构造带渠道特判的 Vertex Bridge。
pub fn make_vertex_bridge_with_quirks(
    base_url: &str,
    project: &str,
    location: &str,
    credentials_json: &str,
    client: &reqwest::Client,
    quirks: crate::channel::ChannelQuirks,
) -> Result<Arc<dyn Bridge>, String> {
    let credentials = vertex_auth::parse_service_account(credentials_json)?;
    Ok(Arc::new(
        GeminiBridge::with_vertex(base_url, project, location, credentials, client.clone())
            .with_quirks(quirks),
    ))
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
        let body = bridge.build_body_for_model(&req, &req.model);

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

        let resp = parse_response(&gemini_resp, "gemini-pro").expect("合法 200 体必须解析成功");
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
        let body = bridge.build_body_for_model(&req, &req.model);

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
    fn build_body_omits_stream_flag_and_maps_openai_extra() {
        let req = ChatFormat {
            model: "gemini-pro".to_string(),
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
            max_tokens: Some(100),
            temperature: None,
            top_p: None,
            stream: true,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: None,
            web_search_options: None,
            extra: Some(json!({
                "presence_penalty": 0.5,
                "frequency_penalty": 0.25,
                "seed": 42,
                "n": 2,
                "max_completion_tokens": 64,
                "service_tier": "auto",
                "stream_options": {"include_usage": true},
                "response_format": {"type": "json_object"}
            })),
        };
        let bridge = GeminiBridge::with_client("", "test-key", crate::test_http_client());
        let body = bridge.build_body_for_model(&req, &req.model);

        // Gemini 原生接口不接受 body 里的 stream（流式由 URL 决定）
        assert!(body.get("stream").is_none(), "body 不得含 stream: {body}");
        // 支持的字段映射进 generationConfig
        assert_eq!(body["generationConfig"]["presencePenalty"], 0.5);
        assert_eq!(body["generationConfig"]["frequencyPenalty"], 0.25);
        assert_eq!(body["generationConfig"]["seed"], 42);
        assert_eq!(body["generationConfig"]["candidateCount"], 2);
        assert_eq!(
            body["generationConfig"]["responseMimeType"],
            "application/json"
        );
        // max_tokens 优先于 max_completion_tokens
        assert_eq!(body["generationConfig"]["maxOutputTokens"], 100);
        // 不支持的 OpenAI 字段不得出现在顶层
        for key in [
            "presence_penalty",
            "frequency_penalty",
            "seed",
            "n",
            "service_tier",
            "stream_options",
        ] {
            assert!(body.get(key).is_none(), "顶层不得含 {key}: {body}");
        }
    }

    #[test]
    fn build_body_sanitizes_tool_schemas_for_gemini() {
        let req = ChatFormat {
            model: "gemini-pro".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("hi".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: Some(vec![json!({
                "type": "function",
                "function": {
                    "name": "search",
                    "parameters": {
                        "$schema": "http://json-schema.org/draft-07/schema#",
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "q": {"type": ["string", "null"], "description": "query"},
                            "kind": {"oneOf": [{"type": "string"}, {"const": "auto"}]},
                            "obj": {"$ref": "#/$defs/Obj"}
                        },
                        "required": ["q"],
                        "$defs": {
                            "Obj": {"type": "object", "properties": {"x": {"type": "integer"}}}
                        }
                    }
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
        let body = bridge.build_body_for_model(&req, &req.model);
        let params = &body["tools"][0]["functionDeclarations"][0]["parameters"];

        assert!(params.get("$schema").is_none(), "params={params}");
        assert!(
            params.get("additionalProperties").is_none(),
            "params={params}"
        );
        assert!(params.get("$defs").is_none(), "params={params}");
        // type 数组 → type + nullable
        assert_eq!(params["properties"]["q"]["type"], "string");
        assert_eq!(params["properties"]["q"]["nullable"], true);
        // oneOf → anyOf；const → enum
        assert_eq!(params["properties"]["kind"]["anyOf"][0]["type"], "string");
        assert_eq!(params["properties"]["kind"]["anyOf"][1]["enum"][0], "auto");
        // $ref 就地内联
        assert_eq!(params["properties"]["obj"]["type"], "object");
        assert_eq!(
            params["properties"]["obj"]["properties"]["x"]["type"],
            "integer"
        );
        // 合法字段保留
        assert_eq!(params["required"][0], "q");
    }

    #[test]
    fn build_body_sanitizes_response_schema_and_merges_all_of() {
        let req = ChatFormat {
            model: "gemini-pro".to_string(),
            messages: vec![ChatMessage {
                role: Role::User,
                content: Some("hi".to_string()),
                content_blocks: None,
                name: None,
                tool_call_id: None,
                tool_calls: None,
                reasoning: None,
            }],
            tools: Some(vec![json!({
                "type": "function",
                "function": {
                    "name": "f",
                    "parameters": {
                        "allOf": [
                            {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]},
                            {"properties": {"b": {"type": "integer"}}, "required": ["b"]}
                        ]
                    }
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
            extra: Some(json!({
                "response_format": {
                    "type": "json_schema",
                    "json_schema": {
                        "name": "out",
                        "schema": {
                            "type": "object",
                            "additionalProperties": false,
                            "properties": {"ok": {"type": "boolean"}}
                        }
                    }
                }
            })),
        };
        let bridge = GeminiBridge::with_client("", "test-key", crate::test_http_client());
        let body = bridge.build_body_for_model(&req, &req.model);
        let params = &body["tools"][0]["functionDeclarations"][0]["parameters"];
        assert_eq!(params["properties"]["a"]["type"], "string");
        assert_eq!(params["properties"]["b"]["type"], "integer");
        assert_eq!(params["required"], json!(["a", "b"]));

        let schema = &body["generationConfig"]["responseSchema"];
        assert_eq!(
            body["generationConfig"]["responseMimeType"],
            "application/json"
        );
        assert!(schema.get("additionalProperties").is_none());
        assert_eq!(schema["properties"]["ok"]["type"], "boolean");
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

        let resp = parse_response(&gemini_resp, "gemini-pro").expect("合法 200 体必须解析成功");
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

    #[test]
    fn parse_stream_event_splits_thought_into_reasoning_and_maps_tool_finish() {
        let mut state = StreamState::default();
        let p1 = r#"{"candidates":[{"content":{"parts":[{"thought":true,"text":"think..."},{"text":"answer"}]}}]}"#;
        let c1 = parse_stream_event(p1, "id", "gemini-2.5-pro", &mut state)
            .unwrap()
            .unwrap();
        assert_eq!(c1.delta.reasoning.as_deref(), Some("think..."));
        assert_eq!(c1.delta.content.as_deref(), Some("answer"));

        let p2 = r#"{"candidates":[{"content":{"parts":[{"functionCall":{"name":"lookup","args":{"q":"x"}},"thoughtSignature":"sig-1"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"thoughtsTokenCount":3,"cachedContentTokenCount":4}}"#;
        let c2 = parse_stream_event(p2, "id", "gemini-2.5-pro", &mut state)
            .unwrap()
            .unwrap();
        assert_eq!(c2.finish_reason, Some(FinishReason::ToolCalls));
        let tc = c2.delta.tool_calls.unwrap();
        assert_eq!(tc[0].signature.as_deref(), Some("sig-1"));
        let usage = c2.usage.unwrap();
        assert_eq!(usage.completion_tokens, 8);
        assert_eq!(usage.cached_prompt_tokens, 4);
    }

    #[test]
    fn build_body_recovers_tool_name_from_previous_assistant_call_and_maps_image() {
        let req = ChatFormat {
            model: "gemini-2.5-flash".to_string(),
            messages: vec![
                ChatMessage {
                    role: Role::User,
                    content: None,
                    content_blocks: Some(vec![
                        json!({"type": "text", "text": "look"}),
                        json!({"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}),
                    ]),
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
                        id: "call_abc".to_string(),
                        function_name: "inspect".to_string(),
                        arguments: "{}".to_string(),
                    }]),
                    reasoning: None,
                },
                ChatMessage {
                    role: Role::Tool,
                    content: Some(r#"{"ok":true}"#.to_string()),
                    content_blocks: None,
                    name: None,
                    tool_call_id: Some("call_abc".to_string()),
                    tool_calls: None,
                    reasoning: None,
                },
            ],
            tools: None,
            max_tokens: None,
            temperature: None,
            top_p: None,
            stream: false,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: Some("low".to_string()),
            web_search_options: None,
            extra: None,
        };
        let bridge = GeminiBridge::with_client("", "k", crate::test_http_client());
        let body = bridge.build_body_for_model(&req, &req.model);
        assert_eq!(
            body["contents"][0]["parts"][1]["inlineData"]["mimeType"],
            "image/png"
        );
        assert_eq!(
            body["contents"][2]["parts"][0]["functionResponse"]["name"],
            "inspect"
        );
        assert_eq!(
            body["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            1024
        );
    }

    /// content_blocks 的视频块必须进 Gemini parts（此前 `_ => {}` 静默丢弃，
    /// 上游只看到文本，模型会回答“无法观看视频”）。
    #[test]
    fn append_gemini_content_parts_keeps_video_blocks() {
        let mut parts = Vec::new();
        append_gemini_content_parts(
            &mut parts,
            &[
                json!({"type": "text", "text": "describe"}),
                json!({"type": "video_url", "video_url": {"url": "data:video/mp4;base64,AAAA"}}),
                json!({"type": "input_video", "video_url": "https://example.test/clip.mp4"}),
                json!({"type": "video", "video": {"url": "gs://bucket/clip.mp4"}}),
            ],
        );
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[1]["inlineData"]["mimeType"], "video/mp4");
        assert_eq!(parts[1]["inlineData"]["data"], "AAAA");
        assert_eq!(
            parts[2]["fileData"]["fileUri"],
            "https://example.test/clip.mp4"
        );
        assert_eq!(parts[3]["fileData"]["fileUri"], "gs://bucket/clip.mp4");
    }

    /// 图像块回归：url 对象/裸字符串与 https 链接仍按原口径转换。
    #[test]
    fn append_gemini_content_parts_keeps_image_blocks() {
        let mut parts = Vec::new();
        append_gemini_content_parts(
            &mut parts,
            &[
                json!({"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}),
                json!({"type": "input_image", "image_url": "https://example.test/a.png"}),
            ],
        );
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["inlineData"]["mimeType"], "image/png");
        assert_eq!(
            parts[1]["fileData"]["fileUri"],
            "https://example.test/a.png"
        );
    }

    /// P1-2：200 无 candidates 时——安全拦截（promptFeedback.blockReason）
    /// 映射为 content_filter 空完成；其余未知体必须 UpstreamDecode。
    #[test]
    fn parse_response_handles_prompt_feedback_and_unknown_body() {
        let blocked = json!({
            "promptFeedback": {"blockReason": "SAFETY"},
            "usageMetadata": {"promptTokenCount": 3}
        });
        let resp = parse_response(&blocked, "gemini-pro").expect("安全拦截是合法 200 形态");
        assert_eq!(resp.finish_reason, FinishReason::ContentFilter);
        assert_eq!(resp.message.content.as_deref(), Some(""));

        match parse_response(&json!({"success": false}), "gemini-pro") {
            Err(BridgeError::UpstreamDecode(msg)) => {
                assert!(msg.contains("without candidates"), "{msg}")
            }
            other => panic!("未知 200 体必须 UpstreamDecode，实际：{:?}", other.err()),
        }
    }

    /// P2-9：流内 error 帧按 gRPC status / 数值 code 推导状态；
    /// 反向对照：普通文本增量仍是 Ok。
    #[test]
    fn parse_stream_event_error_frame_status_by_grpc_code() {
        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"error":{"status":"RESOURCE_EXHAUSTED","message":"quota"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 429);

        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"error":{"status":"UNAVAILABLE","message":"busy"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 503);

        // 无 status 字符串时按数值 code 兜底
        let mut state = StreamState::default();
        let e = parse_stream_event(
            r#"{"error":{"code":429,"message":"slow down"}}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect_err("必须是 Err");
        assert_eq!(e.http_status(), 429);

        // 反向对照：文本增量仍是 Ok
        let mut state = StreamState::default();
        let chunk = parse_stream_event(
            r#"{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}"#,
            "id",
            "m",
            &mut state,
        )
        .expect("帧存在")
        .expect("文本增量不是错误");
        assert_eq!(chunk.delta.content.as_deref(), Some("hi"));
    }

    /// P1-2 端到端：上游 200 只回 `[DONE]`（零内容）——不得合成 Stop 当成功，
    /// 流必须以 Err 结束；反向对照：有内容的流正常收尾。
    #[tokio::test]
    async fn chat_stream_empty_done_is_error_not_fake_success() {
        use crate::bridge::{Bridge, BridgeContext, ChatFormat, ChatMessage, Role};
        use axum::Router;

        async fn empty_upstream() -> axum::response::Response {
            use axum::response::IntoResponse;
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                "data: [DONE]\n\n",
            )
                .into_response()
        }
        async fn content_upstream() -> axum::response::Response {
            use axum::response::IntoResponse;
            (
                [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]}}]}\n\n\
data: [DONE]\n\n",
            )
                .into_response()
        }

        fn req() -> ChatFormat {
            ChatFormat {
                model: "gemini-pro".to_string(),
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
            }
        }

        // 空流
        let app = Router::new().fallback(empty_upstream);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let bridge = GeminiBridge::with_client(
            format!("http://{addr}/v1beta"),
            "k",
            crate::test_http_client(),
        );
        let mut stream = bridge
            .chat_stream(&req(), &BridgeContext::new("t", "gemini-pro"))
            .await
            .expect("建流成功");
        use futures::StreamExt;
        let mut errored = false;
        while let Some(item) = stream.next().await {
            if let Err(e) = item {
                assert!(
                    matches!(e, BridgeError::UpstreamDecode(_)),
                    "空流必须以 UpstreamDecode 结束，实际：{e:?}"
                );
                errored = true;
                break;
            }
        }
        assert!(errored, "零内容流不得合成 Stop 当成功");

        // 反向对照：有内容的流正常收尾
        let app = Router::new().fallback(content_upstream);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let bridge = GeminiBridge::with_client(
            format!("http://{addr}/v1beta"),
            "k",
            crate::test_http_client(),
        );
        let mut stream = bridge
            .chat_stream(&req(), &BridgeContext::new("t", "gemini-pro"))
            .await
            .expect("建流成功");
        let mut text = String::new();
        let mut saw_finish = false;
        while let Some(item) = stream.next().await {
            let chunk = item.expect("有内容的流不应报错");
            if let Some(c) = chunk.delta.content {
                text.push_str(&c);
            }
            if chunk.finish_reason.is_some() {
                saw_finish = true;
            }
        }
        assert_eq!(text, "hi");
        assert!(saw_finish, "正常流应有 finish");
    }
}
