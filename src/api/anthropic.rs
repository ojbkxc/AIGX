//! Anthropic Messages API 兼容端点
//!
//! 实现 POST /v1/messages 接口，兼容 Anthropic Claude API 格式。
//! 通过 Bridge/Hub 架构将请求转换为内部格式，调用 Cloudflare Workers AI，
//! 然后将响应转换回 Anthropic 格式返回。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, Sse},
        IntoResponse, Response,
    },
    Json,
};
use futures::StreamExt;
use serde_json::Value;
use std::convert::Infallible;

use super::openai::AppState;
use crate::bridge::{
    BridgeContext, BridgeError, ChatChunkStream, ChatFormat, ChatMessage, FinishReason, Role,
};

// H8：extract_api_key / extract_client_ip 实现移至 `api::common`，此处通过 use 别名保持调用不变。
// Anthropic 协议优先 x-api-key，故使用 xapi_first 变体。
use super::common::extract_api_key_xapi_first as extract_api_key;
use super::common::extract_client_ip;
// attempt_provider 定义在 openai::resolve（AttemptDetail.provider 的兜底）；
// provider_of_channel_id 是同模块的「按 channel_id 反查供应商」（请求日志 provider 列）。
use super::openai::resolve::{
    attempt_provider, provider_of_channel_id, resolve_failure_channel_id, resolve_log_provider,
};

/// 鉴权结果：API Key 本体 + 可选的用量限额租约（须随请求生命周期持有）。
type VerifiedKeyWithLease = (
    std::sync::Arc<super::auth::ApiKey>,
    Option<crate::key_usage::KeyUsageLease>,
);

/// 鉴权失败的错误体（Anthropic 错误形状 + HTTP 状态码）。
type AnthropicKeyError = (StatusCode, Json<Value>);

/// 验证 API Key 并执行全部鉴权检查（状态/过期/模型白名单/额度/IP），
/// 真实模型调用额外核对并预占 Key 用量限额（Anthropic 错误体形状）。
///
/// 参照 new-api token.go 校验逻辑。
fn verify_api_key_for_call(
    state: &AppState,
    headers: &HeaderMap,
    model: &str,
) -> Result<VerifiedKeyWithLease, AnthropicKeyError> {
    let key = extract_api_key(headers).ok_or_else(|| {
        anthropic_error(
            "authentication_error",
            "Missing API key",
            StatusCode::UNAUTHORIZED,
        )
    })?;
    let ip = extract_client_ip(headers);
    // 全局 IP 过滤（与 openai.rs verify_api_key_full 对齐）：白名单/黑名单
    // 优先于 token 级校验。原先 /v1/messages 缺失此检查，可绕过 IP 封禁。
    if let Some(ip_str) = ip.as_deref() {
        if let Err(ip_err) = crate::ip::check_ip(&state.ip_filter.get(), ip_str) {
            return Err(anthropic_error(
                "invalid_request_error",
                &ip_err.to_string(),
                StatusCode::FORBIDDEN,
            ));
        }
    }
    // B22：按结构化错误变体映射状态码，取代原先的 msg.contains(...) 文本匹配
    let key_obj = state
        .api_key_store
        .validate_request(&key, model, ip.as_deref())
        .map_err(|e| {
            use super::auth::ApiKeyError;
            let status = match e {
                // 凭证本身无效：401
                ApiKeyError::Invalid | ApiKeyError::Disabled => StatusCode::UNAUTHORIZED,
                // 凭证有效但无权限/过期/超额：403
                ApiKeyError::Expired
                | ApiKeyError::ModelNotAllowed(_)
                | ApiKeyError::QuotaExhausted
                | ApiKeyError::UserQuotaExhausted
                | ApiKeyError::IpNotAllowed(_) => StatusCode::FORBIDDEN,
            };
            anthropic_error("authentication_error", &e.to_string(), status)
        })?;
    if !crate::model_key_source::check_current(&key) {
        return Err(anthropic_error(
            "authentication_error",
            "API key has been revoked",
            StatusCode::UNAUTHORIZED,
        ));
    }
    // P1-2：绑定用户余额预检（订阅池/免费模型豁免，与 OpenAI 数据面同口径）。
    if !crate::api::openai::user_balance_allows_call(state, &key_obj, Some(model)) {
        return Err(anthropic_error(
            "authentication_error",
            &crate::api::auth::ApiKeyError::UserQuotaExhausted.to_string(),
            StatusCode::FORBIDDEN,
        ));
    }
    let lease = {
        let limit = crate::key_usage::load_limit(&key_obj.id);
        match crate::key_usage::check_and_reserve(
            &key_obj.id,
            &key_obj.name,
            limit.as_ref(),
            key_obj.max_concurrent,
        ) {
            Ok(lease) => Some(lease),
            // 转成 Anthropic 错误体（OpenAI 形状的 message 复用；并发与额度
            // 两类错误码/文案已在 key_usage 内区分，这里只换外壳）
            Err((status, body)) => {
                let message = body.0["error"]["message"]
                    .as_str()
                    .unwrap_or("API Key 用量已达上限")
                    .to_string();
                return Err(anthropic_error("rate_limit_error", &message, status));
            }
        }
    };
    Ok((key_obj, lease))
}

/// Anthropic 错误格式
fn anthropic_error(
    error_type: &str,
    message: &str,
    status: StatusCode,
) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(serde_json::json!({
            "type": "error",
            "error": {
                "type": error_type,
                "message": message
            }
        })),
    )
}

/// 终态失败的 Anthropic 渲染（P1-3）。
///
/// Anthropic 协议里 `authentication_error` 的唯一语义是**调用方**凭证无效。
/// 网关侧凭证故障（`AuthError` / `InvalidUpstreamCredentials`，如 Vertex SA
/// 换 token 被拒、订阅账号 refresh token 失效）不得渲染成 401
/// `authentication_error` —— Claude 系客户端会提示用户重新登录/换 key。
/// 与 OpenAI 渲染层（`error_translate::render_openai_error`）同口径：
/// `api_error` + 502；`authentication_error` 只留给本地 key 校验。
fn anthropic_terminal_error(
    e: &crate::bridge::BridgeError,
    message: &str,
) -> (StatusCode, Json<Value>) {
    match e {
        crate::bridge::BridgeError::AuthError(_)
        | crate::bridge::BridgeError::InvalidUpstreamCredentials(_) => {
            anthropic_error("api_error", message, StatusCode::BAD_GATEWAY)
        }
        other => anthropic_error(
            other.error_type(),
            message,
            StatusCode::from_u16(other.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        ),
    }
}

/// 将 Anthropic role 转为内部 Role。
///
/// `developer_to_system` = developer 角色兼容开关（A2A developerRoleCompat）：
/// Anthropic 协议本身无 developer 角色，但客户端代理层（如把 OpenAI SDK
/// 请求转成 Anthropic 形状的中间件）可能透传——开关开时归一为 system，
/// 与 OpenAI 入口同口径。
fn anthropic_role_to_internal(role: &str, developer_to_system: bool) -> Option<Role> {
    match role {
        "user" => Some(Role::User),
        "assistant" => Some(Role::Assistant),
        "system" => Some(Role::System),
        "developer" if developer_to_system => Some(Role::System),
        _ => None,
    }
}

/// 将内部 FinishReason 转为 Anthropic stop_reason
///
/// 参照 new-api `reasonmap.OpenAIFinishReasonToClaudeStopReason`：
/// - Stop → end_turn
/// - Length → max_tokens
/// - ContentFilter → refusal（不是 stop_sequence）
/// - ToolCalls → tool_use
fn to_anthropic_stop_reason(fr: &FinishReason) -> &'static str {
    match fr {
        FinishReason::Stop => "end_turn",
        FinishReason::Length => "max_tokens",
        FinishReason::ContentFilter => "refusal",
        FinishReason::ToolCalls => "tool_use",
    }
}

// An error event is terminal. On ordinary EOF preserve the fallback for
// upstreams that omit the explicit finish reason.
fn anthropic_stream_stop_reason(
    errored: bool,
    finish_reason: Option<FinishReason>,
    has_tool: bool,
) -> Option<&'static str> {
    if errored {
        return None;
    }
    Some(match finish_reason {
        Some(reason) => to_anthropic_stop_reason(&reason),
        None if has_tool => "tool_use",
        None => "end_turn",
    })
}

/// Anthropic `image` 块 → 内部 content_blocks 的 OpenAI `image_url` 形态。
///
/// - `source.type == "base64"` → 拼成 `data:<media_type>;base64,<data>` URI
/// - `source.type == "url"` → 原样 `<url>`
/// - 其它 source 形态（Files API 的 `file` 源等）→ 返回 `None`，调用方记 debug
///   后丢弃，绝不编造 URL。
fn anthropic_image_to_openai_block(part: &Value) -> Option<Value> {
    let source = part.get("source")?;
    match source.get("type").and_then(|t| t.as_str()).unwrap_or("") {
        "base64" => {
            let data = source.get("data").and_then(|d| d.as_str()).unwrap_or("");
            if data.is_empty() {
                return None;
            }
            let media_type = source
                .get("media_type")
                .and_then(|m| m.as_str())
                .filter(|m| !m.is_empty())
                .unwrap_or("image/png");
            Some(serde_json::json!({
                "type": "image_url",
                "image_url": { "url": format!("data:{media_type};base64,{data}") },
            }))
        }
        "url" => {
            let url = source.get("url").and_then(|u| u.as_str()).unwrap_or("");
            if url.is_empty() {
                return None;
            }
            Some(serde_json::json!({
                "type": "image_url",
                "image_url": { "url": url },
            }))
        }
        other => {
            tracing::debug!(
                "anthropic image block: unsupported source.type '{other}' dropped (no Chat equivalent)"
            );
            None
        }
    }
}

/// 解析 Anthropic 消息列表为内部 ChatMessage 列表。
///
/// `developer_to_system` = developer 角色兼容开关（网关提示词设置）。
///
/// 保真升级（SPEC-1.0.49 §2）：除 text/tool_use/tool_result 字符串外，还识别
/// - `image` 块 → content_blocks 的 `image_url` 形态（不再静默丢图）；
/// - `thinking` / `redacted_thinking` → `reasoning`；
/// - 带 `cache_control` 的 `text` 块 → 强制块形态（断点透传）；
/// - `tool_result.content` 数组内的图片 → 本条全部 tool 消息之后补一条
///   `role=user` 的 content_blocks 消息（同序参照 A2A core/protocol/anthropic.rs）。
///
/// **已知不修**（本轮不引入新字段，避免全仓字面量断裂）：
/// - `tool_result.is_error`：OpenAI 形出口无对应表达，丢弃；
/// - `document` / `search_result` 块：无 Chat 等价形态，丢弃并记 debug。
fn parse_anthropic_messages(messages: &[Value], developer_to_system: bool) -> Vec<ChatMessage> {
    let mut result = Vec::new();
    for msg in messages {
        let role_str = msg.get("role").and_then(|r| r.as_str()).unwrap_or("user");
        let role = match anthropic_role_to_internal(role_str, developer_to_system) {
            Some(r) => r,
            None => continue,
        };

        let content = msg.get("content");
        let mut text_parts: Vec<String> = Vec::new();
        let mut tool_calls: Vec<crate::bridge::ToolCall> = Vec::new();
        let mut tool_results: Vec<(String, String)> = Vec::new();
        // 本条消息内 tool_result 数组里的图片：延后成本条全部 tool 消息之后的一条
        // user content_blocks 消息（Chat 侧 tool 消息不许带图，上游会 400）。
        let mut tool_result_images: Vec<Value> = Vec::new();
        // thinking 文本（累积进 reasoning）
        let mut reasoning_parts: Vec<String> = Vec::new();
        // 是否含 image 块 / 带 cache_control 的块——决定是否走 content_blocks 形态
        let mut has_image = false;
        let mut has_cache_control = false;
        // 块形态数组（仅当 has_image || has_cache_control 时启用）
        let mut blocks: Vec<Value> = Vec::new();
        match content {
            Some(Value::String(s)) => text_parts.push(s.clone()),
            Some(Value::Array(parts)) => {
                for p in parts {
                    match p.get("type").and_then(|t| t.as_str()) {
                        Some("text") => {
                            let t = p.get("text").and_then(|t| t.as_str()).unwrap_or("");
                            text_parts.push(t.to_string());
                            let cache_control = p.get("cache_control").filter(|c| c.is_object());
                            has_cache_control |= cache_control.is_some();
                            let mut block = serde_json::json!({"type": "text", "text": t});
                            if let Some(cc) = cache_control {
                                if let Value::Object(map) = &mut block {
                                    map.insert("cache_control".to_string(), cc.clone());
                                }
                            }
                            blocks.push(block);
                        }
                        Some("image") => {
                            has_image = true;
                            if let Some(b) = anthropic_image_to_openai_block(p) {
                                blocks.push(b);
                            }
                        }
                        Some("tool_use") => {
                            let id = p
                                .get("id")
                                .and_then(|i| i.as_str())
                                .unwrap_or("")
                                .to_string();
                            let name = p
                                .get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("")
                                .to_string();
                            let arguments = p
                                .get("input")
                                .map(|i| serde_json::to_string(i).unwrap_or_else(|_| "{}".into()))
                                .unwrap_or_else(|| "{}".into());
                            tool_calls.push(crate::bridge::ToolCall {
                                id,
                                function_name: name,
                                arguments,
                            });
                        }
                        Some("tool_result") => {
                            let tid = p
                                .get("tool_use_id")
                                .and_then(|i| i.as_str())
                                .unwrap_or("")
                                .to_string();
                            match p.get("content") {
                                // 数组形态：文本 join 进 tool 消息，图片延后收集
                                Some(Value::Array(rs)) => {
                                    let mut texts: Vec<&str> = Vec::new();
                                    for r in rs {
                                        match r.get("type").and_then(|t| t.as_str()) {
                                            Some("text") => {
                                                if let Some(t) =
                                                    r.get("text").and_then(|t| t.as_str())
                                                {
                                                    texts.push(t);
                                                }
                                            }
                                            Some("image") => {
                                                if let Some(b) = anthropic_image_to_openai_block(r)
                                                {
                                                    tool_result_images.push(b);
                                                }
                                            }
                                            Some(kind @ ("document" | "search_result")) => {
                                                tracing::debug!(
                                                    "anthropic tool_result block '{kind}' dropped (no Chat equivalent)"
                                                );
                                            }
                                            _ => {}
                                        }
                                    }
                                    tool_results.push((tid, texts.join("\n")));
                                }
                                // 字符串（或缺省）形态：维持现状
                                _ => {
                                    let t = p
                                        .get("content")
                                        .and_then(|c| c.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    tool_results.push((tid, t));
                                }
                            }
                        }
                        Some("thinking") => {
                            if let Some(t) = p
                                .get("thinking")
                                .and_then(|t| t.as_str())
                                .filter(|t| !t.is_empty())
                            {
                                reasoning_parts.push(t.to_string());
                            }
                        }
                        // redacted_thinking 无明文：只记 data 存在与否，不塞密文
                        Some("redacted_thinking") => {
                            if p.get("data").is_some() {
                                tracing::debug!(
                                    "anthropic redacted_thinking block present; ciphertext not carried"
                                );
                            }
                        }
                        Some(kind @ ("document" | "search_result")) => {
                            tracing::debug!(
                                "anthropic block '{kind}' dropped (no Chat equivalent)"
                            );
                        }
                        // 其它未知块：原样保留（仅在已启用块形态时有意义）
                        _ => blocks.push(p.clone()),
                    }
                }
            }
            _ => {}
        }

        // tool_result 转为 OpenAI tool 角色消息，供上游理解多轮工具调用
        if !tool_results.is_empty() {
            for (tid, t) in tool_results {
                result.push(ChatMessage {
                    role: Role::Tool,
                    content: Some(t),
                    content_blocks: None,
                    name: None,
                    tool_call_id: Some(tid),
                    tool_calls: None,
                    reasoning: None,
                });
            }
            // tool_result 数组内的图片：在本条全部 tool 消息之后补一条 user 消息
            // （Chat 的 tool 消息不许带图；Anthropic 也要求结果紧跟发起调用的 assistant）
            if !tool_result_images.is_empty() {
                result.push(ChatMessage {
                    role: Role::User,
                    content: None,
                    content_blocks: Some(tool_result_images),
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                });
            }
            continue;
        }

        let text = text_parts.join("\n");
        // 仅当含 image 块或带 cache_control 的块时才走块形态；否则维持 bare-string，
        // 不给上游换形状（无图消息 content_blocks 仍为 None）。
        let content_blocks = if has_image || has_cache_control {
            Some(blocks)
        } else {
            None
        };
        result.push(ChatMessage {
            role,
            content: if text.is_empty() && tool_calls.is_empty() {
                None
            } else {
                Some(text)
            },
            content_blocks,
            name: None,
            tool_call_id: None,
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            reasoning: if reasoning_parts.is_empty() {
                None
            } else {
                Some(reasoning_parts.join("\n"))
            },
        });
    }
    result
}

/// Buffer only the provider's startup metadata until the Messages stream can
/// deliver content or a valid terminal reason. The caller supplies a single
/// deadline covering both connection setup and this read. Metadata (especially
/// usage) is replayed in order only from the winning candidate.
async fn messages_usable_stream(
    mut stream: ChatChunkStream,
) -> Result<ChatChunkStream, BridgeError> {
    const MAX_PRELUDE_CHUNKS: usize = 64;
    const MAX_PRELUDE_BYTES: usize = 256 * 1024;

    let mut prefix = Vec::new();
    let mut metadata_bytes = 0usize;
    while let Some(item) = stream.next().await {
        let chunk = item?;
        let delta = &chunk.delta;
        let usable = chunk.finish_reason.is_some()
            || delta.content.as_ref().is_some_and(|text| !text.is_empty())
            || delta
                .reasoning
                .as_ref()
                .is_some_and(|text| !text.is_empty())
            || delta.tool_calls.as_ref().is_some_and(|calls| {
                calls.iter().any(|call| {
                    call.id.as_ref().is_some_and(|id| !id.is_empty())
                        || call
                            .function_name
                            .as_ref()
                            .is_some_and(|name| !name.is_empty())
                        || call.arguments.as_ref().is_some_and(|args| !args.is_empty())
                })
            });
        if usable {
            prefix.push(Ok(chunk));
            return Ok(Box::pin(
                futures::stream::iter(prefix).chain(crate::bridge::idle_timeout_stream(stream)),
            ));
        }
        metadata_bytes = metadata_bytes
            .saturating_add(chunk.id.len())
            .saturating_add(chunk.model.len());
        if prefix.len() >= MAX_PRELUDE_CHUNKS || metadata_bytes > MAX_PRELUDE_BYTES {
            return Err(BridgeError::UpstreamDecode(
                "too many Messages SSE startup chunks without usable output".into(),
            ));
        }
        prefix.push(Ok(chunk));
    }
    Err(BridgeError::StreamAborted)
}

/// For non-streaming requests only an explicit credential rejection can
/// justify resending the same request. A 403 can be a model policy denial;
/// quota exhaustion, traffic limits and transport failures aren't auth.
fn messages_explicit_key_rejection(error: &BridgeError) -> bool {
    matches!(
        error,
        BridgeError::AuthError(_)
            | BridgeError::InvalidUpstreamCredentials(_)
            | BridgeError::UpstreamStatus { status: 401, .. }
    )
}

/// POST /v1/messages - Anthropic Messages API
///
/// 兼容 Anthropic Claude API 格式，将请求转换为内部 Bridge 调用，
/// 然后将响应转换回 Anthropic 格式。
pub async fn handle_messages(
    State(state): State<AppState>,
    mut headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let request_start = std::time::Instant::now();
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    let client_ip = extract_client_ip(&headers);
    // 客户端识别（只读请求头；不改转发/计费行为）
    let client = crate::api::client_id::identify(&headers);
    // 特殊路由会在请求体上留痕并改写 `model`，这里起就持有可变副本。
    let mut body = body;

    // Claude Code Auto mode 安全检查（默认关闭）：仅当开关开启且请求携带
    // `dangerous_tool_use` safeguard 时生效。这里就地剥离请求体顶层 `safeguards`
    // 与 `anthropic-beta` 中的 `dangerous-tool-use-2026-09-03` 标记（保留其它 beta），
    // 并保留计划供响应返回前评估 / 注入 `safeguard_results`。
    let mut safeguard_plan = crate::safeguards::prepare_request(&state, &mut body, &mut headers);

    let model = match body.get("model").and_then(|m| m.as_str()) {
        Some(m) => m.to_string(),
        None => match crate::config::default_model() {
            // 缺省模型回落（对齐 A2A `defaultModel`）：只补「完全没带 model」。
            fallback if !fallback.is_empty() => fallback,
            _ => {
                return anthropic_error(
                    "invalid_request_error",
                    "Missing model field",
                    StatusCode::BAD_REQUEST,
                )
                .into_response()
            }
        },
    };

    // 数据面 model 长度闸门（与 OpenAI 各入口同口径：超长名常见于探测/攻击）。
    if let Err((status, Json(payload))) = crate::api::openai::ensure_model_len(&model) {
        return (status, Json(payload)).into_response();
    }

    // 完整鉴权：校验状态/过期/模型白名单/额度/IP。
    // 真实模型调用：额外核对并预占 Key 用量限额（租约随请求持有，流式随流存活）。
    let (api_key, mut usage_lease) = match verify_api_key_for_call(&state, &headers, &model) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };

    // 网络层闸门：管理员关闭网络层时拒绝转发（管理面不受影响）
    if let Err(resp) = crate::api::admin::network::network_layer_gate(&state) {
        return *resp;
    }

    // 限流检查（功能 3）
    let rate_bundle = match state
        .rate_limiter
        .check(
            &api_key.id,
            &model,
            api_key.user_id.as_deref(),
            client_ip.as_deref(),
        )
        .await
    {
        Ok(b) => b,
        Err(e) => {
            let retry_after = e.retry_after_secs().unwrap_or(60);
            return anthropic_error(
                "rate_limit_error",
                &format!("Rate limit exceeded. Retry after {} seconds.", retry_after),
                StatusCode::TOO_MANY_REQUESTS,
            )
            .into_response();
        }
    };

    // 校验用户分组模型权限并解析计费分组（问题 5）
    let billing_group = match super::openai::check_group_model_permission(&state, &api_key, &model)
    {
        Ok(g) => g,
        Err(e) => return e.into_response(),
    };

    // B09：前置校验模型定价——未配置价格的模型拒绝请求，避免免费用量
    if let Err(e) = super::openai::ensure_model_priced(&state, &model) {
        return e.into_response();
    }
    // 破甲控制台：进入转发链路的请求计入响应总数（进程内计数）
    let purge_cfg = state
        .purge
        .snapshot_for_group(state.user_group_store.purge_enabled(&billing_group));
    crate::purge::record_response();

    // 阶段2：亲和性 session 标识——优先 body.metadata.user_id（Anthropic SDK 标准透传），
    // 否则用 api_key 所属 user_id，保证同用户会话粘到同一渠道
    let session_id: Option<String> = body
        .get("metadata")
        .and_then(|m| m.get("user_id"))
        .and_then(|u| u.as_str())
        .map(String::from)
        .or_else(|| api_key.user_id.clone());

    // B06：获取候选渠道列表（priority/weight 排序），失败时逐个 failover。
    // 阶段2：带亲和性选取——粘性窗口内命中渠道置顶
    // Phase1-B 路由回放：开关开启时随选路捕获过滤原因/策略快照（关闭=零分配）
    let mut route_capture = if crate::config::route_replay_enabled() {
        Some(crate::api::openai::RouteCapture::new())
    } else {
        None
    };
    // #40 §1 接缝（会话型端点）：anthropic body 同扫 messages/content blocks
    //（from_chat_body 对两个列表通用；能力推导与 openai 面同口径）
    let body_needs = crate::api::openai::from_chat_body(&body);
    // 图片兼容上下文（#7）：describe/switch 裁决与 chat 端点同口径；
    // switch 命中时仅将选路切换至视觉模型，销售计费仍用请求名；
    // 视觉模型未定价时 build 内自动降级回原模型。
    let image_ctx =
        crate::image_compat::RequestImageContext::build(&state, &model, body_needs.images);
    let sales_model = model;
    let mut model = image_ctx.routing_model(&sales_model);
    // 特殊路由（compact/title）：与 chat 面同一裁决，读 Anthropic 原生
    // `messages` + `content` 文本块（协议翻译前判；system 在顶层不影响标题判据
    // ——Claude Code 的标题请求是 user 措辞，ZCode 走 chat 协议）。
    // 源模型已在上方完成鉴权 / 限流 / 分组 / 定价校验；改写后的目标同样要求已定价。
    // 日志留痕：模型改写优先于视觉裁决。
    let mut special_route = crate::route_special::vision_trace(&image_ctx);
    if let Some(rewrite) = crate::route_special::apply_request(
        &client,
        &headers,
        &mut body,
        crate::route_special::Format::Anthropic,
    ) {
        model = rewrite.target.clone();
        special_route = Some(crate::route_special::rewrite_trace(&rewrite));
        if let Err(e) = super::openai::ensure_model_priced(&state, &model) {
            return e.into_response();
        }
    }
    let provider_filter = api_key.provider_filter();
    let key_scope = super::openai::KeyScopeFilter::for_api_key(&api_key);
    let candidates = super::openai::resolve_bridges_with_affinity_needs_scope(
        &state,
        &model,
        session_id.as_deref(),
        provider_filter.as_deref(),
        key_scope.as_ref(),
        route_capture.as_mut(),
        body_needs,
    );
    if candidates.is_empty() {
        // C2：no_bridge 早退也写请求日志（此前这条 503 完全无日志行）。
        // 带可解释过滤摘要（explain_failure_filters 不依赖 route_replay）。
        let routing_model = super::openai::routing_model_for(&state.model_mapper, &model);
        let log = super::openai::no_bridge_log(
            &state,
            &api_key,
            &model,
            &routing_model,
            provider_filter.as_deref(),
            &request_id,
            client_ip.as_deref(),
            &client,
            request_start,
            special_route.clone(),
        );
        state.log_store.record_request(log);
        return anthropic_error(
            "service_unavailable",
            "No bridge available for the requested model",
            StatusCode::SERVICE_UNAVAILABLE,
        )
        .into_response();
    }

    let is_stream = body
        .get("stream")
        .and_then(|s| s.as_bool())
        .unwrap_or(false);

    let messages = body
        .get("messages")
        .and_then(|m| m.as_array())
        .map(|arr| {
            parse_anthropic_messages(arr, state.gateway_prompt.snapshot().developer_role_compat)
        })
        .unwrap_or_default();

    if messages.is_empty() {
        return anthropic_error(
            "invalid_request_error",
            "No valid messages",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    // 处理 system prompt（Anthropic 顶级 system 字段）
    let mut all_messages = messages;
    if let Some(system) = body.get("system") {
        let system_text = match system {
            Value::String(s) => s.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|p| {
                    p.get("text")
                        .and_then(|t| t.as_str())
                        .map(|s| s.to_string())
                })
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        };
        if !system_text.is_empty() {
            all_messages.insert(
                0,
                ChatMessage {
                    role: Role::System,
                    content: Some(system_text),
                    content_blocks: None,
                    name: None,
                    tool_call_id: None,
                    tool_calls: None,
                    reasoning: None,
                },
            );
        }
    }

    // 出站指纹脱敏（对照 Agent2API sanitizeBlacklistFingerprints）**不在这里做**：
    // provider 作用域要按「即将发送的那一家」判定（A2A `send_body` 同口径），而此处
    // 选渠道尚未发生 —— 见两处 failover 循环里的 `sanitize_attempt_messages`。

    // 系统提示词注入（对照 Agent2API「设置 → 网关 → 系统提示词」）：
    // 客户端 system 已折进消息列表头，再统一走网关策略（custom 会替换它）
    let gateway_prompt = state.gateway_prompt.snapshot();
    let mut all_messages =
        match crate::prompt::apply_prompt_for(&model, &all_messages, &gateway_prompt) {
            Some(injected) => injected,
            None => all_messages,
        };

    // 提供商覆盖层的 pre_purge 快照（两处 failover 循环按「这一家」重套判据用）：
    // 仅在配置了提供商覆盖表时才付出这次 clone 成本，默认路径零额外分配。
    // 快照点必须在 purge 之前——purge 非幂等（structured/skill 向 user 消息
    // 追加文本），提供商层重套要从未治理的消息重建。
    let pre_purge_messages = if gateway_prompt.providers.is_empty() {
        None
    } else {
        Some(all_messages.clone())
    };

    // 破甲控制台：请求治理（归一化/改写/结构化/技能注入）；异源 fallback 在
    // 下方与 chat 端点共用同一 `build_attempt_plan`（两协议同口径）。
    let purge_applied = crate::purge::apply_request(&mut all_messages, &purge_cfg, &model);
    if purge_applied.skill_hit {
        crate::purge::record_skill_hit();
    }
    if all_messages.is_empty() {
        return anthropic_error(
            "invalid_request_error",
            "No valid messages after purge normalization",
            StatusCode::BAD_REQUEST,
        )
        .into_response();
    }

    let mut chat_req = ChatFormat {
        model: model.clone(),
        messages: all_messages,
        // Anthropic tools 格式 → OpenAI tools 格式（上游统一 OpenAI 协议）
        tools: body
            .get("tools")
            .and_then(|t| t.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|tool| {
                        serde_json::json!({
                            "type": "function",
                            "function": {
                                "name": tool.get("name").and_then(|n| n.as_str()).unwrap_or(""),
                                "description": tool.get("description").and_then(|d| d.as_str()).unwrap_or(""),
                                "parameters": tool.get("input_schema").cloned().unwrap_or(Value::Object(Default::default())),
                            }
                        })
                    })
                    .collect()
            }),
        max_tokens: body
            .get("max_tokens")
            .and_then(|v| v.as_u64())
            .map(|v| u32::try_from(v).unwrap_or(u32::MAX)),
        temperature: body.get("temperature").and_then(|v| v.as_f64()),
        top_p: body.get("top_p").and_then(|v| v.as_f64()),
        stream: is_stream,
        top_k: body
            .get("top_k")
            .and_then(|v| v.as_u64())
            .map(|v| u32::try_from(v).unwrap_or(u32::MAX)),
        stop: body
            .get("stop_sequences")
            .and_then(|s| s.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|s| s.as_str().map(String::from))
                    .collect()
            }),
        // Anthropic `tool_choice` 原样透传（上游 Anthropic bridge 在 build_body
        // 里已识别 Anthropic 形状的 tool_choice）。同时兼容 OpenAI 形状。
        tool_choice: body.get("tool_choice").cloned(),
        reasoning_effort: crate::purge::clamp_reasoning(
            state.model_mapper.reasoning_for(&model),
            &purge_cfg,
        ),
        web_search_options: None,
        extra: body.get("metadata").cloned(),
    };

    // 护栏（输入侧，默认关闭）：与 chat 端点同口径。关闭时只做一次 Arc
    // 快照读取，出站字节逐字节不变。命中词表：
    // - reject：返回标准 Anthropic 错误；
    // - degrade（默认）：同账号换中性提示词原地重发一次，并触发降级状态机
    //   （到次日 00:00 UTC+8，触发不续期，可手动解除）。
    let guardrail = crate::guardrail::snapshot();
    if guardrail.enabled() && guardrail.input_enabled() {
        let degrade_active = crate::guardrail::degrade::active();
        match guardrail.decide_input(&chat_req.messages, degrade_active) {
            crate::guardrail::InputDecision::Allow { messages: None } => {}
            crate::guardrail::InputDecision::Allow {
                messages: Some(rewritten),
            } => {
                chat_req.messages = rewritten;
            }
            crate::guardrail::InputDecision::Reject { reason } => {
                tracing::warn!("guardrail: input rejected (messages): {reason}");
                return anthropic_error(
                    "invalid_request_error",
                    &format!("Request blocked by guardrail: {reason}"),
                    StatusCode::BAD_REQUEST,
                )
                .into_response();
            }
            crate::guardrail::InputDecision::Degrade { reason, messages } => {
                let until = crate::guardrail::degrade::trigger();
                tracing::warn!(
                    "guardrail: input degraded to neutral prompt ({reason}), retry same account; degrade until {until}"
                );
                chat_req.messages = messages;
            }
        }
    }

    // 图片兼容数据面（#7，guardrail 之后、计费预留之前，一次请求只做一遍；
    // 与 chat 端点同口径）：describe 替换 + 压缩，失败保留原样不阻断。
    if image_ctx.has_images {
        let changed = image_ctx
            .prepare_attempt(&state, &mut chat_req.messages)
            .await;
        if changed {
            tracing::debug!("image_compat: anthropic request image processing applied");
        }
    }

    // R4 性能：请求体从这里起用 `Arc` 共享（与 chat.rs 同口径）——估算、
    // failover 守卫、流计费快照只 clone 指针；各轮默认共享同一请求体，仅当
    // 模型映射/提供商覆盖层要改字段时才按需克隆。guardrail/image 的原地改写
    // 在上方，之后不再有 `&mut chat_req`。
    let chat_req = std::sync::Arc::new(chat_req);

    // 出站脱敏的作用域是 provider。作用域为空时脱敏结果与 provider 无关，
    // 预先在共享基座上做一次，failover 各轮复用，避免逐候选深拷贝（与 chat.rs 同口径）。
    let sanitize_enabled = crate::config::sanitize_fingerprints_enabled();
    let sanitize_globally = sanitize_enabled && crate::sanitize::providers_is_empty();
    let base_req: std::sync::Arc<ChatFormat> = if sanitize_globally {
        let mut sanitized = (*chat_req).clone();
        crate::sanitize::sanitize_messages_for_provider("", &mut sanitized.messages);
        std::sync::Arc::new(sanitized)
    } else {
        std::sync::Arc::clone(&chat_req)
    };

    // P1 两段式计费：请求前预留配额，流式/非流式结算时多退少补。
    // 此前 Anthropic 分支未接两段式（reservation: None），余额耗尽用户可在
    // 单请求内超额消费。与 chat.rs 同口径。
    // P1 性能：短 prompt 就地估算，长 prompt 移到阻塞线程池（纯 CPU，避免阻塞 tokio worker）。
    let estimated_prompt_tokens = if let Some(inline) =
        crate::token_estimate::try_inline_short_chat_prompt(&model, &chat_req)
    {
        u64::from(inline)
    } else {
        crate::token_estimate::count_chat_prompt_blocking_arc(
            model.clone(),
            std::sync::Arc::clone(&chat_req),
        )
        .await as u64
    };
    let estimated_completion_tokens = chat_req.max_tokens.unwrap_or(256).clamp(256, 4096) as u64;
    let reservation = match super::openai::reserve_usage(
        &state,
        &api_key,
        &request_id,
        &sales_model,
        &model,
        &billing_group,
        estimated_prompt_tokens,
        estimated_completion_tokens,
    ) {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };

    let ctx = BridgeContext::new(request_id.clone(), model.clone());

    // P3 在途登记：管理员可在日志页看到这条请求并终止它。
    // guard 在流式路径移进 GuardedStream（流存活期间才算「在途」，函数返回
    // 响应后不立刻 drop），非流式路径随函数作用域在请求结束时自动注销。
    // `cancel_signal` 挂到流式响应流上：管理员点「终止」时置位，
    // GuardedStream::poll_next 立刻返回 None 收尾，上游连接随流 drop 断开。
    let (_inflight_id, inflight_guard) = state.inflight.begin(
        model.clone(),
        is_stream,
        api_key.user_id.clone(),
        Some(api_key.id.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    if is_stream {
        // B06：failover 循环——依次尝试候选渠道建立流，仅对上游可重试错误切换
        let mut stream_opt = None;
        // auto-continue：留住成功轮的桥与请求，续写轮复用同一渠道
        // （与 chat.rs 流式路径的 cont_bridge/cont_req 同口径）。
        let mut winner_receipt = None;
        let mut cont_bridge: Option<std::sync::Arc<dyn crate::bridge::Bridge>> = None;
        let mut cont_req: Option<std::sync::Arc<ChatFormat>> = None;
        let mut used_channel_id: Option<String> = None;
        let mut used_upstream: Option<String> = None;
        let mut last_error: Option<crate::bridge::BridgeError> = None;
        // 连接稳定性：failover 总预算（候选上限 + 总时长），与 openai 面同口径
        let mut failover_budget = crate::api::failover::FailoverBudget::new();
        // P1-7：调度决策回放——记录候选渠道与被过滤渠道（与 openai 流式路径
        // 对齐；C5：Hub 兜底候选用 `hub:cloudflare` 占位，不再被静默丢）。
        let candidate_channel_ids = super::openai::candidate_channel_ids(&candidates);
        let mut filtered_channels: Vec<crate::log::FilteredChannel> = Vec::new();
        // 失败终态归因：可重试失败分支不写 used_channel_id，需单独记「最后一次
        // 实际尝试」的渠道与 bridge 自报 provider；失败尝试明细在 route_replay
        // 关闭时也做有界采集（生产默认关闭，否则失败行 attempt_details 恒 null）。
        let mut last_attempt_channel_id: Option<String> = None;
        let mut last_attempt_provider: Option<String> = None;
        let mut failure_attempts: Vec<crate::log::AttemptDetail> = Vec::new();
        // #32 路由回放：真实上游调用计数 + 亲和命中判定（同 resolve 口径）

        // #47：AttemptStart 级守卫（同 openai 面；首事件前断开实测漏记漏计费）
        let mut attempt_guard = crate::api::openai::AttemptStartGuard {
            state: state.clone(),
            api_key: api_key.clone(),
            requested_model: model.clone(),
            group: billing_group.clone(),
            reservation: reservation.clone(),
            channel_id: String::new(),
            channel_name: String::new(),
            model: model.clone(),
            chat_req: std::sync::Arc::clone(&chat_req),
            request_id: request_id.clone(),
            purge_applied: purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            ip: client_ip.clone(),
            user_id: api_key.user_id.clone(),
            client: client.clone(),
            handled: false,
        };
        let mut attempt_counter: u32 = 0;
        // 亲和键统一用全局映射后的 routing_model（与写入同键）。
        let affinity_model = super::openai::routing_model_for(&state.model_mapper, &model);
        let affinity_hit_id = session_id.as_deref().and_then(|sid| {
            state
                .channel_store
                .affinity_cache()
                .lookup(sid, &affinity_model)
        });
        // 破甲异源递进：与 chat 端点共用同一计划构建（主模型候选在前，
        // fallback_models 候选在后；未定价的异源模型不进候选）。
        let attempt_plan = super::openai::build_attempt_plan(
            &state,
            &model,
            candidates,
            provider_filter.as_deref(),
            key_scope.as_ref(),
            crate::api::openai::from_chat_body(&body),
            &purge_cfg,
        );
        let mut remaining_plan = attempt_plan.into_iter();
        while let Some((plan_model, (bridge, cid, ch_ref, hit_target))) = remaining_plan.next() {
            // An earlier attempt may have awaited while the operator changed this route.
            // The API key's provider allowlist is not a provider-qualified model request.
            let route_exclusion = || {
                ch_ref.as_ref().and_then(|ch| {
                    super::openai::resolve::formal_route_exclusion(
                        &state,
                        ch,
                        plan_model,
                        hit_target.as_deref(),
                        false,
                    )
                })
            };
            if let Some(reason) = route_exclusion() {
                tracing::debug!(channel_id = ?cid, reason, "Skipping stale model route");
                continue;
            }
            let request_only = ch_ref
                .as_ref()
                .is_some_and(|ch| state.channel_store.request_only_failures(&ch.id));
            // 连接稳定性：候选上限/总时长耗尽即停止 failover，按既有失败路径返回
            if !failover_budget.can_attempt() {
                // 预算耗尽：保留上一次真实上游错误，不让 Config(exhausted)
                // 覆盖 5xx/超时（错误语义失真，审计 E3）。
                let reason = failover_budget.exhausted_reason();
                tracing::warn!("failover budget exhausted: {reason}");
                if last_error.is_none() {
                    last_error = Some(crate::bridge::BridgeError::Config(reason));
                }
                break;
            }
            if cid
                .as_deref()
                .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
            {
                last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
                continue;
            }
            if let Some(c) = &cid {
                state.channel_store.mark_used(c);
            }
            // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名
            //（§1 多 target），各候选各自命中（价格绑定请求别名，见入口计价）。
            let upstream = super::openai::resolve_upstream_model_for(
                plan_model,
                ch_ref.as_ref(),
                &state.model_mapper,
                hit_target.as_deref(),
            );
            // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价
            // 不再跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留
            // 改名诊断，不调用 `ensure_model_priced` 做候选级门禁。
            if upstream.as_str() != plan_model {
                tracing::debug!(
                    "messages stream mapping: {plan_model} -> {upstream} (billed by alias), channel {cid:?}"
                );
            }
            // 本次尝试的请求体：默认共享 `base_req`，上游模型名通过
            // `chat_stream_with_model` 覆盖（不为改 model 深拷贝整包对话）。
            // 仅当提供商覆盖层要重建消息、或脱敏按 provider 分作用域时才拥有副本。
            // 提供商覆盖层重套（模型覆盖 > 提供商覆盖 > 全局）：failover 到
            // 不同 provider 的渠道时按那一家的覆盖重建消息。判据 False 时
            // None → 保持入口层结果（默认路径零开销）。重建后必须重跑 purge
            // ——重建的消息来自 purge 前快照，本尝试的治理产物要在此补齐。
            let rebuilt = pre_purge_messages.as_ref().and_then(|pre_purge| {
                let provider = super::openai::sanitize_provider_id(&state, ch_ref.as_ref());
                crate::prompt::provider_prompt_rebuild(
                    &model,
                    &provider,
                    pre_purge,
                    &gateway_prompt,
                )
                .map(|mut rebuilt| {
                    crate::purge::apply_request_without_stats(&mut rebuilt, &purge_cfg, &model);
                    rebuilt
                })
            });
            let needs_owned = rebuilt.is_some() || (sanitize_enabled && !sanitize_globally);
            let attempt_req: std::sync::Arc<ChatFormat> = if needs_owned {
                let mut owned = (*base_req).clone();
                owned.model = upstream.clone();
                if let Some(rebuilt) = rebuilt {
                    owned.messages = rebuilt;
                    // 重建消息来自 purge 前快照、绕过了预脱敏，这里补齐
                    if sanitize_globally {
                        crate::sanitize::sanitize_messages_for_provider("", &mut owned.messages);
                    }
                }
                // 出站脱敏：在这一家即将发送之前判定（provider 作用域，A2A 同口径）
                if !sanitize_globally {
                    crate::api::openai::sanitize_attempt_messages(
                        &state,
                        ch_ref.as_ref(),
                        &mut owned.messages,
                    );
                }
                std::sync::Arc::new(owned)
            } else {
                std::sync::Arc::clone(&base_req)
            };
            attempt_counter += 1;
            // 连接稳定性：与 attempt_counter 同步记账一次候选尝试（上限/总时长收敛）
            if !failover_budget.try_start_candidate() {
                break;
            }

            // #47：更新最后尝试的渠道/模型归因（Drop 时 499 落在此渠道头上）
            attempt_guard.channel_id = cid.clone().unwrap_or_default();
            attempt_guard.channel_name =
                ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default();
            attempt_guard.model = upstream.clone();
            // 在途表的渠道/账号归属也在此回填（管理面「账号活跃连接」用；
            // 与 OpenAI 侧 chat/anthropic 两条流式路径同口径）：插件账号的
            // 合成渠道 id `plugin-route:<ver>:<account>` 才解析得出账号 id，
            // 普通渠道传 None，不拿渠道 id 顶替账号 id。
            let inflight_account = cid
                .as_deref()
                .and_then(super::openai::resolve::plugin_account_id_of_channel)
                .map(str::to_owned);
            inflight_guard.set_route(
                &state.inflight,
                cid.clone(),
                ch_ref.as_ref().map(|c| c.name.clone()),
                inflight_account,
            );
            // 记录「最后一次实际尝试」：失败终态用它保留真实承载者。
            last_attempt_channel_id = cid.clone();
            last_attempt_provider =
                Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
            // R4：本轮请求体 Arc 共享给守卫（499 兜底估算只读）
            attempt_guard.chat_req = std::sync::Arc::clone(&attempt_req);
            let attempt_index = attempt_counter;
            if attempt_index > 1 {
                crate::purge::record_retry();
            }
            let attempt_started_at = chrono::Utc::now().timestamp();
            let sticky_hit = affinity_hit_id.as_deref() == cid.as_deref();
            let attempt_start = std::time::Instant::now();
            // Apply one startup window to response headers, backup entry
            // connection attempts and the first usable SSE event. Never attach
            // this timer to the committed stream.
            let provider_window = crate::api::failover::managed_gateway_window(
                ch_ref.as_ref(),
                true,
                crate::bridge::first_event_deadline_for(bridge.name()),
            );
            let fast =
                failover_budget.fast_window(cid.as_deref(), plan_model, provider_window, || {
                    !request_only
                        && plan_model == model.as_str()
                        && !body_needs.tools
                        && remaining_plan
                            .as_slice()
                            .iter()
                            .all(|(name, _)| *name == plan_model)
                        && remaining_plan.as_slice().iter().any(
                            |(name, (_, _, candidate, target))| {
                                *name == plan_model
                                    && candidate.as_ref().is_some_and(|backup| {
                                        Some(backup.id.as_str()) != cid.as_deref()
                                            && super::openai::resolve::formal_route_exclusion(
                                                &state,
                                                backup,
                                                name,
                                                target.as_deref(),
                                                false,
                                            )
                                            .is_none()
                                    })
                            },
                        )
                });
            let bounded_attempt = failover_budget
                .run_stream_candidate(
                    provider_window,
                    fast,
                    super::openai::resolve::call_with_precommit_key_recovery_guarded(
                        &state,
                        ch_ref.as_ref(),
                        bridge.clone(),
                        &failover_budget,
                        Some(&route_exclusion),
                        |credential_bridge| {
                            let req = attempt_req.as_ref();
                            let model = upstream.as_str();
                            let context = &ctx;
                            async move {
                                let stream = credential_bridge
                                    .chat_stream_with_model(req, model, context)
                                    .await?;
                                messages_usable_stream(stream).await
                            }
                        },
                    ),
                )
                .await;
            let (attempt, bridge, request_budget_exhausted, early_cutover) = match bounded_attempt {
                Ok((result, used_bridge)) => (result, used_bridge, false, false),
                Err(deadline) => {
                    let exhausted = deadline.request_budget_exhausted;
                    {
                        let early = deadline.early_cutover;
                        (Err(deadline.into_bridge_error()), bridge, exhausted, early)
                    }
                }
            };
            match attempt {
                Ok(s) => {
                    // 护栏（HTTP 200 假答复门控，默认关闭）：与 chat 流式同口径。
                    // 词表非空时先读前缀；命中则丢弃本轮流，记录一次失败尝试、
                    // 换下一个候选，且不记渠道成功。词表为空时原流逐字下发。
                    let s = if guardrail.fake_reply_enabled() {
                        match crate::guardrail::peek_for_fake_reply(s, guardrail.fake_reply()).await
                        {
                            crate::guardrail::FakeReplyPeek::Refused { pattern } => {
                                let reason = format!("upstream fake reply matched {pattern}");
                                if let Some(c) = &cid {
                                    filtered_channels.push(crate::log::FilteredChannel {
                                        channel_id: c.clone(),
                                        reason: reason.clone(),
                                    });
                                    let fake_err =
                                        crate::bridge::BridgeError::Config(reason.clone());
                                    state.channel_store.record_channel_failure(
                                        c,
                                        Some(&upstream),
                                        crate::channel::ChannelStore::classify_bridge_error(
                                            &fake_err,
                                        ),
                                        &reason,
                                        session_id.as_deref(),
                                    );
                                    state.channel_store.mark_cooldown(c, reason.clone(), 60);
                                }
                                if let Some(capture) = route_capture.as_mut() {
                                    capture.push_attempt(crate::log::AttemptDetail {
                                        response_at: None,
                                        index: attempt_index,
                                        channel_id: cid.clone().unwrap_or_default(),
                                        channel_name: ch_ref
                                            .as_ref()
                                            .map(|c| c.name.clone())
                                            .unwrap_or_default(),
                                        provider: attempt_provider(
                                            &state,
                                            ch_ref.as_ref(),
                                            bridge.as_ref(),
                                        ),
                                        account: String::new(),
                                        model: upstream.clone(),
                                        sticky_hit,
                                        started_at: attempt_started_at,
                                        finished_at: Some(chrono::Utc::now().timestamp()),
                                        status: Some(200),
                                        error: Some(reason.clone()),
                                        notice: Some("fake reply detected in stream prefix".into()),
                                    });
                                }
                                tracing::warn!(
                                    "messages stream fake reply detected (prefix): {plan_model} -> next candidate"
                                );
                                last_error = Some(crate::bridge::BridgeError::Config(reason));
                                continue;
                            }
                            crate::guardrail::FakeReplyPeek::Pass(s) => s,
                        }
                    } else {
                        s
                    };
                    // 破甲异源递进（流式侧）：与非流式同口径——建流成功不代表没拒答。
                    // 仅在「异源已开 + 主模型 + 已达触发轮次 + 配了异源模型」时
                    // 先读前缀判定；其余情形原流逐字下发（零改动）。
                    let s = if purge_cfg.enabled
                        && purge_cfg.cross_source_fallback
                        && plan_model == model.as_str()
                        && attempt_index >= purge_cfg.fallback_trigger_attempt
                        && !purge_cfg.fallback_models.is_empty()
                    {
                        match super::openai::peek_for_refusal(
                            s,
                            &purge_cfg.refusal_patterns,
                            purge_cfg.reasoning_stop,
                            purge_cfg.reasoning_prefix_chars as usize,
                        )
                        .await
                        {
                            super::openai::Peek::Refused => {
                                crate::purge::record_refusal();
                                if let Some(capture) = route_capture.as_mut() {
                                    capture.push_attempt(crate::log::AttemptDetail {
                                        response_at: None,
                                        index: attempt_index,
                                        channel_id: cid.clone().unwrap_or_default(),
                                        channel_name: ch_ref
                                            .as_ref()
                                            .map(|c| c.name.clone())
                                            .unwrap_or_default(),
                                        provider: attempt_provider(
                                            &state,
                                            ch_ref.as_ref(),
                                            bridge.as_ref(),
                                        ),
                                        account: String::new(),
                                        model: upstream.clone(),
                                        sticky_hit,
                                        started_at: attempt_started_at,
                                        finished_at: Some(chrono::Utc::now().timestamp()),
                                        status: Some(200),
                                        error: Some("refusal detected".into()),
                                        notice: Some("refusal detected in stream prefix".into()),
                                    });
                                }
                                tracing::warn!(
                                    "messages stream refusal detected (prefix), switching model: {plan_model} -> next candidate"
                                );
                                last_error = Some(crate::bridge::BridgeError::Config(
                                    "refusal detected; switching to fallback model".into(),
                                ));
                                continue;
                            }
                            super::openai::Peek::Pass(s) => s,
                        }
                    } else {
                        s
                    };
                    // #47：计费接管点/记账点（见各分支语义）
                    attempt_guard.handoff();
                    if attempt_index > 1 {
                        crate::purge::record_early_success();
                    }
                    // 阶段2：流建立成功——记入断路器/健康追踪/亲和性
                    if let Some(c) = &cid {
                        state
                            .channel_store
                            .record_channel_success_with_sticky_tenant(
                                c,
                                Some(&upstream),
                                Some(&affinity_model),
                                attempt_start.elapsed().as_millis() as u64,
                                session_id.as_deref(),
                                crate::channel::routing_policy::StickyMode::sticky_enabled_from(
                                    &state.routing_policy.snapshot(),
                                ),
                                Some(api_key.id.as_str()),
                            );
                    }
                    // #32 路由回放：建流成功轮明细（流式终态在计费守卫）
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(crate::log::AttemptDetail {
                            response_at: None,
                            index: attempt_index,
                            channel_id: cid.clone().unwrap_or_default(),
                            channel_name: ch_ref
                                .as_ref()
                                .map(|c| c.name.clone())
                                .unwrap_or_default(),
                            provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                            account: String::new(),
                            model: upstream.clone(),
                            sticky_hit,
                            started_at: attempt_started_at,
                            finished_at: Some(chrono::Utc::now().timestamp()),
                            status: Some(200),
                            error: None,
                            notice: None,
                        });
                    }
                    stream_opt = Some(s);
                    winner_receipt = bridge.native_winner_receipt();
                    cont_bridge = Some(bridge.clone());
                    // 续写轮按上游真名再发：共享基座的 model 可能仍是入口名，
                    // 仅在续写开启时按需生成覆盖副本（一次，非逐候选）。
                    cont_req = if crate::continuation::plan().is_some() {
                        Some(crate::continuation::with_upstream_model(
                            std::sync::Arc::clone(&attempt_req),
                            &upstream,
                        ))
                    } else {
                        None
                    };
                    used_channel_id = cid;
                    used_upstream = Some(upstream);
                    break;
                }
                Err(e) => {
                    // 阶段2：失败分类记入断路器/健康追踪/亲和清除
                    let key_failure_only =
                        ch_ref.as_ref().is_some_and(|ch| !ch.api_keys.is_empty())
                            && if request_only {
                                super::openai::request_only_key_failure(&e)
                            } else {
                                super::openai::is_key_auth_failure(&e)
                            };
                    if let Some(c) = cid.as_ref().filter(|_| {
                        !request_budget_exhausted
                            && !early_cutover
                            && !key_failure_only
                            && !e.is_applicability_error()
                    }) {
                        // P1-7：记录被过滤的渠道及原因
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: c.clone(),
                            reason: e.to_string(),
                        });
                        let failure_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                        state.channel_store.record_channel_failure(
                            c,
                            Some(&upstream),
                            failure_type,
                            &e.to_string(),
                            session_id.as_deref(),
                        );
                        // P0-2/P0-1：确定性失败隔离（与 chat 面同口径），
                        // 首次建立时按渠道去重告警。§1 多 target：隔离键 =
                        // 本候选命中的 target（与选路侧 `is_model_isolated`
                        // 同键）；无命中时退回链式选路键（历史口径）。
                        let isolation_model = hit_target.clone().unwrap_or_else(|| {
                            super::openai::routing_model_for(&state.model_mapper, plan_model)
                        });
                        if let Some(event) = state.channel_store.note_deterministic_isolation(
                            c,
                            &isolation_model,
                            &e,
                        ) {
                            super::openai::notify_isolation_event(&state, c, &event);
                        }
                    }
                    // #32 路由回放：失败轮明细（route_replay 关闭时改入 failure_attempts）
                    let failure_detail = crate::log::AttemptDetail {
                        response_at: None,
                        index: attempt_index,
                        channel_id: cid.clone().unwrap_or_default(),
                        channel_name: ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default(),
                        provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                        account: String::new(),
                        model: upstream.clone(),
                        sticky_hit,
                        started_at: attempt_started_at,
                        finished_at: Some(chrono::Utc::now().timestamp()),
                        status: Some(e.http_status()),
                        error: Some(e.to_string()),
                        notice: request_budget_exhausted
                            .then(|| "gateway failover budget exhausted".into()),
                    };
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(failure_detail);
                    } else {
                        crate::log::push_failure_attempt(&mut failure_attempts, failure_detail);
                    }
                    if request_budget_exhausted {
                        // This candidate may have seen only part of its own
                        // deadline: do not penalize its health or clear affinity.
                        last_error = Some(e);
                        used_channel_id = cid;
                        break;
                    }
                    if (request_only && super::openai::request_only_stops_failover(&e))
                        || (!key_failure_only && !super::openai::is_retryable_bridge_error(&e))
                    {
                        // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                        super::openai::prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    // Retry-After still extends the failed channel's cooldown.
                    let retry_after = if key_failure_only {
                        0 // A credential-only Retry-After is already applied to that key.
                    } else {
                        super::openai::bridge_error_retry_after_secs(&e)
                    };
                    // P0-2/P0-1：404 只记负缓存不冷却渠道；余额类长隔离
                    // 已由 note_deterministic_isolation 设置；候选不适用
                    // （桥不支持该端点）同样不冷却。
                    let cooldown_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                    if let Some(cid) = cid.as_deref().filter(|_| {
                        !early_cutover
                            && !key_failure_only
                            && !e.is_applicability_error()
                            && !matches!(
                                cooldown_type,
                                crate::channel::circuit_breaker::FailureType::ModelNotFound
                                    | crate::channel::circuit_breaker::FailureType::PaymentRequired
                            )
                    }) {
                        state
                            .channel_store
                            .mark_cooldown(cid, e.to_string(), retry_after.max(60));
                    }
                    // Retry-After belongs to the failed channel, not its backup.
                    tracing::warn!("messages stream failover: channel {cid:?} failed: {e}, trying next channel");
                    // #47：计费接管点/记账点（见各分支语义）
                    attempt_guard.handoff();
                    super::openai::prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                }
            }
        }
        let stream = match stream_opt {
            Some(s) => s,
            None => {
                let e = last_error.unwrap_or_else(|| {
                    crate::bridge::BridgeError::AllAccountsFailed(
                        "all channels failed for streaming request".into(),
                    )
                });
                crate::purge::record_failure(crate::purge::classify_failure_with(
                    &e.to_string(),
                    &purge_cfg.refusal_patterns,
                    &purge_cfg.failure_filter_keywords,
                    &purge_cfg.failure_empty_keywords,
                ));
                // #47：计费接管点/记账点（见各分支语义）
                attempt_guard.handoff();
                let latency_ms = request_start.elapsed().as_millis() as u64;
                let status_code = StatusCode::from_u16(e.http_status())
                    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                let mut log = crate::log::RequestLog::new();
                log.special_route = special_route.clone();
                log.record_purge_evaluation(
                    purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
                );
                log.record_purge_detail(&purge_applied);
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                // 全失败：可重试失败分支从不写 used_channel_id，这里回填最后一次
                // 实际尝试的渠道，避免 404/405/5xx 行丢失 channel/selected 归因。
                used_channel_id = resolve_failure_channel_id(
                    used_channel_id.as_deref(),
                    last_attempt_channel_id.as_deref(),
                );
                log.channel_id = used_channel_id.clone();
                log.channel_name = used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone());
                // provider：渠道反查优先；无渠道（Hub 兜底）回落 hub:cloudflare。
                log.provider = resolve_log_provider(
                    used_channel_id
                        .as_deref()
                        .and_then(|cid| provider_of_channel_id(&state, cid)),
                    last_attempt_provider.as_deref(),
                );
                log.model = used_upstream.clone().unwrap_or_else(|| model.clone());
                log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                };
                log.latency_ms = latency_ms;
                log.status_code = status_code.as_u16();
                log.error_msg = Some(e.to_string());
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                log.upstream_request_id = ctx.upstream_request_id();
                // P1-7：调度决策回放字段（与 openai 失败路径对齐）
                log.candidate_channels = candidate_channel_ids.clone();
                log.filtered_channels = filtered_channels.clone();
                log.selected_channel = used_channel_id.clone();
                // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照
                // （as_mut：attempt_details 按值取出，as_ref 借用不可）
                if let Some(capture) = route_capture.as_mut() {
                    log.filtered_channels
                        .extend(capture.filtered.iter().cloned());
                    log.route_config = capture.config.clone();
                    log.route_truncated = capture.filtered_truncated;
                    log.attempt_details = std::mem::take(&mut capture.attempts);
                    log.attempt_details_truncated = capture.attempts_truncated;
                    log.account_skips = capture
                        .account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                }
                // route_replay 关闭时：用失败路径的兜底采集补齐 attempt_details。
                if log.attempt_details.is_empty() && !failure_attempts.is_empty() {
                    log.attempt_details = std::mem::take(&mut failure_attempts);
                }
                // D2：route_replay 关闭时也把「为什么没候选/被跳过」的原因码并入
                // 失败日志（explain_failure_filters 不依赖开关，O(渠道数)）。
                if route_capture.is_none() {
                    let (explained, explained_truncated) = super::openai::explain_failure_filters(
                        &state,
                        &model,
                        &affinity_model,
                        provider_filter.as_deref(),
                    );
                    log.filtered_channels.extend(explained);
                    log.route_truncated += explained_truncated;
                }
                log.attempts = attempt_counter.max(1);
                log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                // G5：失败路径释放预留——渠道全败时解冻，防止预留永久冻结
                super::openai::release_reservation(&state, &api_key, &reservation);
                crate::metrics::global().record_request(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    "error",
                    latency_ms,
                );
                // P1 指标：错误类型标签（区分 429/5xx/超时等终态错误）
                crate::metrics::global().record_request_error(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    e.error_type(),
                );
                // 渠道故障通知（仅 5xx，避免 4xx 刷屏）
                if status_code.as_u16() >= 500 {
                    state
                        .notify_service
                        .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                            channel_name: model.clone(),
                            error: e.to_string(),
                        });
                }
                // T3：发给客户端的错误消息先脱敏（截断 + 凭据模式遮蔽），
                // 日志/熔断侧保留原始消息（见 error_translate::sanitize_error_message）
                // 原文（未脱敏）落服务端日志供排障；客户端只收脱敏版。
                tracing::warn!("messages error (raw, ops): {e}");
                let retry_after = used_channel_id
                    .as_deref()
                    .filter(|id| state.channel_store.request_only_failures(id))
                    .and_then(|_| super::openai::upstream_retry_after(&e));
                return super::openai::with_retry_after(
                    anthropic_terminal_error(
                        &e,
                        &crate::error_translate::sanitize_error_message(&e.to_string()),
                    )
                    .into_response(),
                    retry_after,
                );
            }
        };
        // auto-continue（流式）：与 chat 流式完全同一条判据与预算闸；在
        // ChatChunk 层透传全部续写轮，再交给 Anthropic SSE 编码。关着时不
        // 包装（零开销），下发字节与接线前逐字一致。终止帧由 wrap_stream
        // 压住，Anthropic 编码器不会提前收尾。
        let budget_allows_visible = cont_req
            .as_ref()
            .map(|r| crate::bridge::output_budget_allows_visible_text(r.declared_output_budget()))
            .unwrap_or(false);
        let stream = match (
            crate::continuation::plan().filter(|_| budget_allows_visible),
            cont_bridge.take(),
            cont_req.take(),
        ) {
            (Some(max_rounds), Some(bridge), Some(req)) => crate::continuation::wrap_stream(
                stream,
                bridge,
                ChatFormat::from_arc(req),
                ctx.clone(),
                max_rounds,
            ),
            _ => stream,
        };
        // 护栏（输出侧，默认关闭）：命中输出词表时把标准错误帧作为流的最后
        // 一项吐出（middle 发错误终帧；suffix 仅结算与记录，不发成功终帧）。
        let stream = crate::guardrail::guard_output_stream(stream, &guardrail);
        {
            let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
            let acc_for_map = acc.clone();
            // 工具按次调用计数表（流式过程统计 tool_use 起始块）
            let tool_calls = std::sync::Arc::new(parking_lot::Mutex::new(
                crate::pricing::ToolCallCounts::new(),
            ));
            let tool_calls_for_map = tool_calls.clone();

            // 流中途出错标志：Err 分支置位，suffix 据此给 finalize 传 errored
            // （日志 status_code 记 500 而非恒 200）
            let stream_errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stream_errored_for_map = stream_errored.clone();
            // P2-6：流中途错误的日志快照（finalize 落真实状态/消息用）
            let stream_error = std::sync::Arc::new(parking_lot::Mutex::new(
                None::<crate::api::openai::StreamErrorRecord>,
            ));
            let stream_error_for_map = stream_error.clone();

            // 上游上报的 usage（Anthropic 的 `message_start` 带 input+缓存、
            // `message_delta` 带 output，各带一半）。逐帧合并后交给
            // `finalize_with_usage` —— 否则 `cache_read_input_tokens` /
            // `cache_creation_input_tokens` 完全不计费（它们在 prompt_tokens
            // **之外**，本地 BPE 估算看不见），实测少扣 10 额度起。
            let stream_usage =
                std::sync::Arc::new(parking_lot::Mutex::new(None::<crate::bridge::UsageStats>));
            let stream_usage_for_map = stream_usage.clone();

            // 前缀事件：仅 message_start（内容块统一由 middle 动态开启，
            // 参照 aisix AnthropicSseEncoder：文本块在首个文本增量到达时才开块，
            // 避免 thinking/文本/tool 块 index 冲突）
            let msg_id = format!("msg_{}", uuid::Uuid::new_v4());
            // TTFB：首帧不再为 message_start 单独再做一次整段 prompt 的 BPE 计数。
            // input_tokens 直接复用请求前已算好的 `estimated_prompt_tokens`
            // （配额预留用过同一个值，零额外开销）；Anthropic 官方口径里
            // input_tokens 只在 message_start 出现，message_delta 只报 output。
            // message_start 对客户端回显**请求的对外模型名**（A2A
            // `rewrite_response_model` 同口径）：上游映射后的实际模型名
            // 只在内部计费/日志使用，不泄漏给下游。
            let input_tokens_for_start = estimated_prompt_tokens;
            let model_for_prefix = model.clone();
            let prefix = futures::stream::once(async move {
                Ok::<_, Infallible>(
                    Event::default().event("message_start").data(
                        serde_json::json!({
                            "type": "message_start",
                            "message": {
                                "id": msg_id,
                                "type": "message",
                                "role": "assistant",
                                "content": [],
                                "model": model_for_prefix,
                                "stop_reason": null,
                                "stop_sequence": null,
                                "usage": {"input_tokens": input_tokens_for_start, "output_tokens": 0}
                            }
                        })
                        .to_string(),
                    ),
                )
            });

            // 中间流：动态开块（thinking/文本/tool 共用递增 index）+ 增量
            let has_tool = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let has_tool_middle = has_tool.clone();
            let has_reasoning = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let has_reasoning_middle = has_reasoning.clone();
            // 是否开启过任意内容块（thinking/文本/tool）——空流兜底用
            let has_any_block = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let has_any_block_middle = has_any_block.clone();
            // 块 index 状态：thinking_block_index / text_block_index 首次开启时
            // 取 next_block_index 并自增，此后固定。tool_use 沿用 OpenAI 的
            // tc.index（参照 aisix：tool_use 块 index = 下一个可用块 index）。
            let mut next_block_index = 0usize;
            let mut thinking_block_index: Option<usize> = None;
            let mut text_block_index: Option<usize> = None;
            let mut tool_block_indexes_mid: std::collections::BTreeMap<usize, usize> =
                std::collections::BTreeMap::new();
            // 已发过 content_block_stop（finish_reason 分支置位）——force_finish 兜底用
            let stop_emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_emitted_middle = stop_emitted.clone();
            let finish_reason = std::sync::Arc::new(parking_lot::Mutex::new(None));
            let finish_reason_middle = finish_reason.clone();
            let errored_before_poll = stream_errored.clone();
            let mut stream = stream;
            let stream = futures::stream::poll_fn(move |cx| {
                if errored_before_poll.load(std::sync::atomic::Ordering::SeqCst) {
                    std::task::Poll::Ready(None)
                } else {
                    stream.as_mut().poll_next(cx)
                }
            });
            let middle = stream.flat_map(move |chunk_result| {
                    use std::sync::atomic::Ordering;
                    let mut events: Vec<std::result::Result<Event, Infallible>> = Vec::new();
                    match chunk_result {
                        Ok(chunk) => {
                            // 上游 usage 逐帧合并（后到的非零字段覆盖先到的）：
                            // Anthropic 的 input+缓存与 output 分两帧到，谁后到
                            // 都不能抹掉对方（与 `chat.rs` 同口径）。
                            if let Some(usage) = chunk.usage {
                                let mut slot = stream_usage_for_map.lock();
                                *slot = Some(crate::api::openai::merge_stream_usage(
                                    *slot, usage,
                                ));
                            }
                            // 推理内容增量 → Anthropic thinking 块（首个增量开块）
                            if let Some(reasoning) = &chunk.delta.reasoning {
                                has_reasoning_middle.store(true, Ordering::Relaxed);
                                has_any_block_middle.store(true, Ordering::Relaxed);
                                // 推理内容计入 completion token 估算（与 cf-ai-gw reasoningTokens 对齐）
                                let mut buf = acc_for_map.lock();
                                crate::token_estimate::push_capped(&mut buf, reasoning);
                                drop(buf);
                                let idx = match thinking_block_index {
                                    Some(i) => i,
                                    None => {
                                        let i = next_block_index;
                                        next_block_index += 1;
                                        thinking_block_index = Some(i);
                                        events.push(Ok(
                                            Event::default().event("content_block_start").data(
                                                serde_json::json!({
                                                    "type": "content_block_start",
                                                    "index": i,
                                                    "content_block": {"type": "thinking", "thinking": ""}
                                                })
                                                .to_string(),
                                            ),
                                        ));
                                        i
                                    }
                                };
                                events.push(Ok(
                                    Event::default().event("content_block_delta").data(
                                        serde_json::json!({
                                            "type": "content_block_delta",
                                            "index": idx,
                                            "delta": {"type": "thinking_delta", "thinking": reasoning}
                                        })
                                        .to_string(),
                                    ),
                                ));
                            }
                            if let Some(text) = &chunk.delta.content {
                                has_any_block_middle.store(true, Ordering::Relaxed);
                                let mut buf = acc_for_map.lock();
                                crate::token_estimate::push_capped(&mut buf, text);
                                // 工具调用参数计入 completion token 估算
                                if let Some(tcs) = &chunk.delta.tool_calls {
                                    for tc in tcs {
                                        if let Some(name) = &tc.function_name {
                                            crate::token_estimate::push_capped(&mut buf, name);
                                        }
                                        if let Some(args) = &tc.arguments {
                                            crate::token_estimate::push_capped(&mut buf, args);
                                        }
                                    }
                                }
                                drop(buf);
                                let idx = match text_block_index {
                                    Some(i) => i,
                                    None => {
                                        let i = next_block_index;
                                        next_block_index += 1;
                                        text_block_index = Some(i);
                                        events.push(Ok(
                                            Event::default().event("content_block_start").data(
                                                serde_json::json!({
                                                    "type": "content_block_start",
                                                    "index": i,
                                                    "content_block": {"type": "text", "text": ""}
                                                })
                                                .to_string(),
                                            ),
                                        ));
                                        i
                                    }
                                };
                                events.push(Ok(Event::default().event("content_block_delta").data(
                                    serde_json::json!({
                                        "type": "content_block_delta",
                                        "index": idx,
                                        "delta": {"type": "text_delta", "text": text}
                                    })
                                    .to_string(),
                                )));
                            }
                            if let Some(tool_calls) = &chunk.delta.tool_calls {
                                has_tool_middle.store(true, Ordering::Relaxed);
                                has_any_block_middle.store(true, Ordering::Relaxed);
                                for tc in tool_calls {
                                    let idx = *tool_block_indexes_mid
                                        .entry(tc.index)
                                        .or_insert_with(|| {
                                            let i = next_block_index;
                                            next_block_index += 1;
                                            i
                                        });
                                    // 首帧带 id/name，用于启动 tool_use 块
                                    if tc.id.is_some() || tc.function_name.is_some() {
                                        let id = tc.id.clone().unwrap_or_else(|| {
                                            format!("toolu_{}", uuid::Uuid::new_v4())
                                        });
                                        let name = tc.function_name.clone().unwrap_or_default();
                                        // 统计工具调用（仅首帧），计费时折算附加费
                                        if tc.id.is_some() && tc.function_name.is_some() {
                                            *tool_calls_for_map
                                                .lock()
                                                .entry(name.clone())
                                                .or_insert(0) += 1;
                                        }
                                        events.push(Ok(
                                            Event::default().event("content_block_start").data(
                                                serde_json::json!({
                                                    "type": "content_block_start",
                                                    "index": idx,
                                                    "content_block": {"type": "tool_use", "id": id, "name": name}
                                                })
                                                .to_string(),
                                            ),
                                        ));
                                    }
                                    if let Some(pj) = &tc.arguments {
                                        events.push(Ok(
                                            Event::default().event("content_block_delta").data(
                                                serde_json::json!({
                                                    "type": "content_block_delta",
                                                    "index": idx,
                                                    "delta": {"type": "input_json_delta", "partial_json": pj}
                                                })
                                                .to_string(),
                                            ),
                                        ));
                                    }
                                }
                            }
                            // 收尾块（方案 A，参照 aisix AnthropicSseEncoder）：
                            // finish_reason chunk 到达时，用中间流自己的块 index 状态
                            // 发 content_block_stop——此时这些状态才是实际开启过的块。
                            // 后缀只负责 message_delta + message_stop，不再重复发 stop。
                            if let Some(reason) = chunk.finish_reason {
                                *finish_reason_middle.lock() = Some(reason);
                            }
                            if chunk.finish_reason.is_some()
                                && !stop_emitted_middle.swap(true, Ordering::Relaxed)
                            {
                                if let Some(i) = thinking_block_index {
                                    events.push(Ok(Event::default().event("content_block_stop").data(
                                        serde_json::json!({"type": "content_block_stop", "index": i})
                                            .to_string(),
                                    )));
                                }
                                if let Some(i) = text_block_index {
                                    events.push(Ok(Event::default().event("content_block_stop").data(
                                        serde_json::json!({"type": "content_block_stop", "index": i})
                                            .to_string(),
                                    )));
                                }
                                for i in tool_block_indexes_mid.values() {
                                    events.push(Ok(Event::default().event("content_block_stop").data(
                                        serde_json::json!({"type": "content_block_stop", "index": i})
                                            .to_string(),
                                    )));
                                }
                            }
                            if events.is_empty() {
                                events.push(Ok(Event::default().event("ping").data("{}")));
                            }
                        }
                        Err(e) => {
                            // 标记流中途出错：suffix 据此给 finalize 传 errored
                            stream_errored_for_map.store(
                                true,
                                std::sync::atomic::Ordering::SeqCst,
                            );
                            // P2-6：记录真实错误状态/消息供 finalize 落日志
                            *stream_error_for_map.lock() =
                                Some(crate::api::openai::StreamErrorRecord {
                                    status: e.http_status(),
                                    message: e.to_string(),
                                });
                            // T3：发给客户端的错误消息先脱敏（日志侧保留原始消息）
                            // 原文（未脱敏）落服务端日志供排障；客户端只收脱敏版。
                            tracing::warn!("messages stream chunk error (raw, ops): {e}");
                            let safe_msg =
                                crate::error_translate::sanitize_error_message(&e.to_string());
                            let err = serde_json::json!({
                                "type": "error",
                                "error": {"type": "api_error", "message": safe_msg}
                            })
                            .to_string();
                            events.push(Ok(Event::default().event("error").data(err)));
                        }
                    }
                    futures::stream::iter(events)
                });

            // 后缀：计费 + 按块序收尾 content_block_stop + message_delta + message_stop（问题 3/7）
            // B05：计费状态由后缀事件与 Drop 守卫共享（原子标志互斥）——
            // 正常结束时后缀事件计费；客户端断连导致流被 drop 时由守卫兜底。
            // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照
            if let Some(capture) = route_capture.as_ref() {
                filtered_channels.extend(capture.filtered.iter().cloned());
            }
            let route_config = route_capture.as_ref().and_then(|c| c.config.clone());
            let route_truncated = route_capture
                .as_ref()
                .map(|c| c.filtered_truncated)
                .unwrap_or(0);
            // #32：流式路径把 failover 循环里捕获的逐次尝试明细移交给计费守卫
            // （成功轮的终态在守卫里写，故此处按值取出而非借用）。
            let (attempt_details, attempt_details_truncated) = route_capture
                .as_mut()
                .map(|c| {
                    (
                        std::mem::take(&mut c.attempts),
                        std::mem::take(&mut c.attempts_truncated),
                    )
                })
                .unwrap_or_default();
            let account_skips = route_capture
                .as_ref()
                .map(|c| {
                    c.account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                })
                .unwrap_or_default();
            // 流式：请求已成功打到上游并在出流，请求计数就此锁定
            // （handler 持有的 bundle 原件马上 Drop；token 记账由后缀
            // 事件/守卫补交，见 chat 面同一处理）。
            rate_bundle.retain_counts();
            let billing = std::sync::Arc::new(super::openai::StreamBillingState {
                state: state.clone(),
                api_key: api_key.clone(),
                model: used_upstream.clone().unwrap_or_else(|| model.clone()),
                origin_model: if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                },
                group: billing_group.clone(),
                // Arc 共享请求快照：suffix 的 spawn_blocking 预估算可廉价
                // clone（P1 性能——BPE 估算移出 tokio worker）
                chat_req: std::sync::Arc::clone(&chat_req),
                tool_calls: tool_calls.clone(),
                acc: acc.clone(),
                charged: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                stream_error: stream_error.clone(),
                rate_bundle: Some(rate_bundle.clone()),
                request_start,
                client_ip: client_ip.clone(),
                client: client.clone(),
                request_id: request_id.clone(),
                upstream_request_id: ctx.upstream_request_id.clone(),
                purge_applied: purge_cfg.enabled
                    && (purge_applied.changed || purge_applied.skill_hit),
                channel_id: used_channel_id.clone(),
                channel_name: used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone()),
                // Hub 兜底成功（无渠道 id）时也要自报 provider，不再留空。
                provider: last_attempt_provider.clone(),
                candidate_channels: candidate_channel_ids.clone(),
                filtered_channels: filtered_channels.clone(),
                route_config,
                route_truncated,
                attempt_details,
                attempt_details_truncated,
                account_skips,
                // 两段式计费：reserve_usage 已在请求前完成，finalize 走 settle_usage
                reservation: Some(reservation.clone()),
                debug_request_body: if crate::config::log_body_enabled() {
                    Some(crate::bridge::chat_format_debug_json(&chat_req))
                } else {
                    None
                },
            });
            let billing_fin = billing.clone();
            let has_tool_fin = has_tool.clone();
            let has_any_block_fin = has_any_block.clone();
            let stop_emitted_fin = stop_emitted.clone();
            // P1 指标：TTFT 的共享句柄（与日志 first_response_ms 同源）
            let ttft_arc = ctx.first_response_ms.clone();
            let admission_prompt = (billing_fin.model == model
                && estimated_prompt_tokens > 0
                && std::sync::Arc::ptr_eq(&billing_fin.chat_req, &chat_req))
            .then_some(estimated_prompt_tokens);
            let suffix = futures::stream::once(async move {
                let fast_path = super::openai::stream_estimate_fast_path_enabled();
                let usage = if fast_path {
                    *stream_usage.lock()
                } else {
                    None
                };
                let admission_prompt = if fast_path { admission_prompt } else { None };
                let (est_prompt, est_completion) = billing_fin
                    .estimate_missing_tokens(usage.as_ref(), admission_prompt)
                    .await;

                let errored = stream_errored.load(std::sync::atomic::Ordering::SeqCst);
                // 原子抢占计费权：断连场景守卫可能已兜底计费，双保险防重复
                let (prompt_tokens, completion_tokens) = if !billing_fin
                    .charged
                    .swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    let (pt, ct) = billing_fin.finalize_with_usage(
                        errored,
                        stream_usage.lock().take(),
                        est_prompt,
                        est_completion,
                    );
                    // 事后限流记账
                    rate_bundle.commit_tokens(pt + ct).await;
                    (pt, ct)
                } else {
                    // 守卫已兜底计费：保留本地估算口径，仅用于回显与指标。
                    if usage.is_none() {
                        (est_prompt, est_completion)
                    } else {
                        billing_fin
                            .estimate_missing_tokens(None, admission_prompt)
                            .await
                    }
                };

                // Prometheus 指标（流中途出错记 error——此前 anthropic 面
                // 恒记 ok，错误率失真；与 chat.rs 面同口径）
                crate::metrics::global().record_request(
                    &billing_fin.model,
                    billing_fin.channel_id.as_deref().unwrap_or("unknown"),
                    if errored { "error" } else { "ok" },
                    billing_fin.request_start.elapsed().as_millis() as u64,
                );
                if errored {
                    crate::metrics::global().record_request_error(
                        &billing_fin.model,
                        billing_fin.channel_id.as_deref().unwrap_or("unknown"),
                        "stream_error",
                    );
                }
                // P1 指标：TTFT（首字节延迟）
                if let Some(ttft) = ttft_arc.lock().ok().and_then(|g| *g) {
                    crate::metrics::global().record_ttft(&billing_fin.model, ttft);
                }
                crate::metrics::global().record_tokens(&billing_fin.model, "prompt", prompt_tokens);
                crate::metrics::global().record_tokens(
                    &billing_fin.model,
                    "completion",
                    completion_tokens,
                );

                // 结束事件序列（方案 A）：content_block_stop 已由中间流在
                // finish_reason chunk 处发出（用中间流自己的块 index 状态），
                // 后缀只负责：空流兜底 + force_finish 兜底 + message_delta + message_stop。
                let mut events: Vec<std::result::Result<Event, Infallible>> = Vec::new();
                let Some(stop_reason) = anthropic_stream_stop_reason(
                    errored,
                    *finish_reason.lock(),
                    has_tool_fin.load(std::sync::atomic::Ordering::Relaxed),
                ) else {
                    return events;
                };
                let has_any_block = has_any_block_fin.load(std::sync::atomic::Ordering::Relaxed);
                let stop_sent = stop_emitted_fin.load(std::sync::atomic::Ordering::Relaxed);
                // force_finish 兜底（参照 aisix AnthropicSseEncoder::force_finish）：
                // 上游没发过 finish_reason，直接流结束。此时：
                // - 若开过块但 stop 未发 → 补发 stop（非空流漏 stop）
                // - 若一个块都没开过 → 补空文本块 + stop（空流兜底）
                // 两者都用 index 0（此场景下中间流必然只有一个活动块，
                // 多个块混排时上游必然发了 finish_reason 走中间流收尾）。
                if !stop_sent {
                    let i = 0;
                    if has_any_block {
                        events.push(Ok(Event::default().event("content_block_stop").data(
                            serde_json::json!({"type": "content_block_stop", "index": i})
                                .to_string(),
                        )));
                    } else {
                        events.push(Ok(Event::default().event("content_block_start").data(
                            serde_json::json!({
                                "type": "content_block_start",
                                "index": i,
                                "content_block": {"type": "text", "text": ""}
                            })
                            .to_string(),
                        )));
                        events.push(Ok(Event::default().event("content_block_stop").data(
                            serde_json::json!({"type": "content_block_stop", "index": i})
                                .to_string(),
                        )));
                    }
                }
                events.push(Ok(Event::default().event("message_delta").data(
                    serde_json::json!({
                        "type": "message_delta",
                        "delta": {"stop_reason": stop_reason, "stop_sequence": null},
                        // 官方口径：message_delta 的 usage 只报 output_tokens（累计值）；
                        // input_tokens 已在 message_start 给出，不在终帧重复。
                        "usage": {"output_tokens": completion_tokens}
                    })
                    .to_string(),
                )));
                events.push(Ok(Event::default()
                    .event("message_stop")
                    .data(serde_json::json!({"type": "message_stop"}).to_string())));
                events
            })
            .map(futures::stream::iter)
            .flatten();

            let combined = prefix.chain(middle).chain(suffix);

            // B05：包装守卫流——流被 drop（含客户端断连）时兜底计费
            let guarded = super::openai::GuardedStream {
                inner: Box::pin(combined),
                _guard: super::openai::StreamUsageGuard::new(billing),
                // P3：管理员「终止在途请求」时立刻收尾下游流
                cancel: Some(cancel_signal),
                // guard 移进流：流存活期间才算是「在途」。函数返回响应后
                // guard 不能立刻 drop，否则列表里会立刻消失。
                _inflight: Some(inflight_guard),
                // 用量租约随流存活：断连/结束才释放在途占额
                _usage_lease: usage_lease.take(),
            };
            let mut resp = Sse::new(guarded)
                // Anthropic 上游自带 `event: ping`，但那是**上游**的心跳，
                // 不会自动转发（bridge 里 ping 被丢弃，见 parse_stream_event）。
                // 这里给下游补 SSE 注释行保活，语义与 OpenAI 侧一致：
                // 注释行被客户端忽略，但能刷新代理/CDN 的空闲计时器。
                .keep_alive(
                    axum::response::sse::KeepAlive::new()
                        .interval(crate::bridge::SSE_KEEPALIVE_INTERVAL)
                        .text(crate::bridge::SSE_KEEPALIVE_TEXT),
                )
                .into_response();
            crate::sse::mark_unbuffered(resp.headers_mut());
            // 预算不够时**只能靠响应头告知**：流一旦开始，正文碎片已经逐帧
            // 发出去了，事后收不回来。非流式那条（本函数末尾）发这个头，
            // 流式这条此前**漏发** —— 于是同一份 `max_tokens < 1024` 的请求，
            // 非流式能看出「预算被思考吃穿」，流式只能看到空正文而拿不到
            // 任何线索。判据与 OpenAI 面流式路径（`chat.rs`）逐字同一把刀：
            // 请求期事实，与流里最终发生什么无关。
            if !crate::bridge::output_budget_allows_visible_text(chat_req.declared_output_budget())
            {
                resp.headers_mut().insert(
                    "x-aigx-output-budget",
                    "below-visible-minimum".parse().unwrap(),
                );
            }
            let resp = crate::bridge::logical_accounts::hold_response(
                resp,
                winner_receipt,
                "anthropic_messages_native_winner_body",
            );
            // Claude Code Auto mode 安全检查（默认关闭）：流末尾 message_delta 注入 safeguard_results。
            match safeguard_plan.take() {
                Some(plan) => crate::safeguards::wrap_sse_response(plan, resp),
                None => resp,
            }
        }
    } else {
        // B06：failover 循环——依次尝试候选渠道，仅对上游可重试错误切换
        let mut response_opt = None;
        // auto-continue：留住成功轮的桥与请求，续写轮复用同一渠道
        // （与 chat.rs 非流式路径的 cont_bridge/cont_req 同口径）。
        let mut winner_receipt = None;
        let mut cont_bridge: Option<std::sync::Arc<dyn crate::bridge::Bridge>> = None;
        let mut cont_req: Option<std::sync::Arc<ChatFormat>> = None;
        let mut used_channel_id: Option<String> = None;
        let mut used_upstream: Option<String> = None;
        let mut last_error: Option<crate::bridge::BridgeError> = None;
        // 输出侧护栏命中（非流式）：终止候选循环并按标准错误返回
        let mut output_block: Option<String> = None;
        let (mut failover_budget, body_window) =
            crate::api::failover::FailoverBudget::for_nonstream();
        // P1-7：调度决策回放——记录候选渠道与被过滤渠道（与 openai 非流式
        // 路径对齐；C5：Hub 兜底候选用 `hub:cloudflare` 占位）。
        let candidate_channel_ids = super::openai::candidate_channel_ids(&candidates);
        let mut filtered_channels: Vec<crate::log::FilteredChannel> = Vec::new();
        // 失败终态归因：可重试失败分支不写 used_channel_id，需单独记「最后一次
        // 实际尝试」的渠道与 bridge 自报 provider；失败尝试明细在 route_replay
        // 关闭时也做有界采集（生产默认关闭，否则失败行 attempt_details 恒 null）。
        let mut last_attempt_channel_id: Option<String> = None;
        let mut last_attempt_provider: Option<String> = None;
        let mut failure_attempts: Vec<crate::log::AttemptDetail> = Vec::new();
        // #32 路由回放：真实上游调用计数 + 亲和命中判定（同 resolve 口径）

        // #47：AttemptStart 级守卫（同 openai 面；首事件前断开实测漏记漏计费）
        let mut attempt_guard = crate::api::openai::AttemptStartGuard {
            state: state.clone(),
            api_key: api_key.clone(),
            requested_model: model.clone(),
            group: billing_group.clone(),
            reservation: reservation.clone(),
            channel_id: String::new(),
            channel_name: String::new(),
            model: model.clone(),
            chat_req: std::sync::Arc::clone(&chat_req),
            request_id: request_id.clone(),
            purge_applied: purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            ip: client_ip.clone(),
            user_id: api_key.user_id.clone(),
            client: client.clone(),
            handled: false,
        };
        let mut attempt_counter: u32 = 0;
        // 亲和键统一用全局映射后的 routing_model（与写入同键）。
        let affinity_model = super::openai::routing_model_for(&state.model_mapper, &model);
        let affinity_hit_id = session_id.as_deref().and_then(|sid| {
            state
                .channel_store
                .affinity_cache()
                .lookup(sid, &affinity_model)
        });
        // 破甲异源递进：与流式/chat 端点共用同一计划构建。
        let attempt_plan = super::openai::build_attempt_plan(
            &state,
            &model,
            candidates,
            provider_filter.as_deref(),
            key_scope.as_ref(),
            crate::api::openai::from_chat_body(&body),
            &purge_cfg,
        );
        for (plan_model, (bridge, cid, ch_ref, hit_target)) in attempt_plan {
            // An earlier attempt may have awaited while the operator changed this route.
            // The API key's provider allowlist is not a provider-qualified model request.
            let route_exclusion = || {
                ch_ref.as_ref().and_then(|ch| {
                    super::openai::resolve::formal_route_exclusion(
                        &state,
                        ch,
                        plan_model,
                        hit_target.as_deref(),
                        false,
                    )
                })
            };
            if let Some(reason) = route_exclusion() {
                tracing::debug!(channel_id = ?cid, reason, "Skipping stale model route");
                continue;
            }
            let request_only = ch_ref
                .as_ref()
                .is_some_and(|ch| state.channel_store.request_only_failures(&ch.id));
            // 连接稳定性：候选上限/总时长耗尽即停止 failover，按既有失败路径返回
            if !failover_budget.can_attempt() {
                // 预算耗尽：保留上一次真实上游错误，不让 Config(exhausted)
                // 覆盖 5xx/超时（错误语义失真，审计 E3）。
                let reason = failover_budget.exhausted_reason();
                tracing::warn!("failover budget exhausted: {reason}");
                if last_error.is_none() {
                    last_error = Some(crate::bridge::BridgeError::Config(reason));
                }
                break;
            }
            if cid
                .as_deref()
                .is_some_and(|id| !state.channel_store.try_dispatch_aimd(id))
            {
                last_error.get_or_insert(crate::bridge::BridgeError::RateLimited);
                continue;
            }
            if let Some(c) = &cid {
                state.channel_store.mark_used(c);
            }
            // 渠道级模型映射最优先；否则用选路命中的 target 作上游真名
            //（§1 多 target），各候选各自命中（价格绑定请求别名，见入口计价）。
            let upstream = super::openai::resolve_upstream_model_for(
                plan_model,
                ch_ref.as_ref(),
                &state.model_mapper,
                hit_target.as_deref(),
            );
            // 计价绑定请求别名（§4）：入口已按 alias 定价，target 自身未定价
            // 不再跳过渠道（多 target / 别名价格是销售侧唯一计费键）；仅保留
            // 改名诊断，不调用 `ensure_model_priced` 做候选级门禁。
            if upstream.as_str() != plan_model {
                tracing::debug!(
                    "messages mapping: {plan_model} -> {upstream} (billed by alias), channel {cid:?}"
                );
            }
            // 本次尝试的请求体：默认共享 `base_req`，上游模型名通过
            // `chat_with_model` 覆盖（不为改 model 深拷贝整包对话）。仅当提供商
            // 覆盖层要重建消息、或脱敏按 provider 分作用域时才拥有副本。
            let rebuilt = pre_purge_messages.as_ref().and_then(|pre_purge| {
                let provider = super::openai::sanitize_provider_id(&state, ch_ref.as_ref());
                crate::prompt::provider_prompt_rebuild(
                    &model,
                    &provider,
                    pre_purge,
                    &gateway_prompt,
                )
                .map(|mut rebuilt| {
                    crate::purge::apply_request_without_stats(&mut rebuilt, &purge_cfg, &model);
                    rebuilt
                })
            });
            let needs_owned = rebuilt.is_some() || (sanitize_enabled && !sanitize_globally);
            let attempt_req: std::sync::Arc<ChatFormat> = if needs_owned {
                let mut owned = (*base_req).clone();
                owned.model = upstream.clone();
                if let Some(rebuilt) = rebuilt {
                    owned.messages = rebuilt;
                    // 重建消息来自 purge 前快照、绕过了预脱敏，这里补齐
                    if sanitize_globally {
                        crate::sanitize::sanitize_messages_for_provider("", &mut owned.messages);
                    }
                }
                // 出站脱敏：在这一家即将发送之前判定（provider 作用域，A2A 同口径）
                if !sanitize_globally {
                    crate::api::openai::sanitize_attempt_messages(
                        &state,
                        ch_ref.as_ref(),
                        &mut owned.messages,
                    );
                }
                std::sync::Arc::new(owned)
            } else {
                std::sync::Arc::clone(&base_req)
            };
            attempt_counter += 1;
            // 连接稳定性：与 attempt_counter 同步记账一次候选尝试（上限/总时长收敛）
            if !failover_budget.try_start_candidate() {
                break;
            }

            // #47：更新最后尝试的渠道/模型归因（Drop 时 499 落在此渠道头上）
            attempt_guard.channel_id = cid.clone().unwrap_or_default();
            attempt_guard.channel_name =
                ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default();
            attempt_guard.model = upstream.clone();
            // 在途表的渠道/账号归属（非流式分支，口径与流式分支逐字相同）：
            // 只有插件账号的合成渠道 id 解析得出账号 id，普通渠道传 None。
            let inflight_account = cid
                .as_deref()
                .and_then(super::openai::resolve::plugin_account_id_of_channel)
                .map(str::to_owned);
            inflight_guard.set_route(
                &state.inflight,
                cid.clone(),
                ch_ref.as_ref().map(|c| c.name.clone()),
                inflight_account,
            );
            // 记录「最后一次实际尝试」：失败终态用它保留真实承载者。
            last_attempt_channel_id = cid.clone();
            last_attempt_provider =
                Some(attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()));
            // R4：本轮请求体 Arc 共享给守卫（499 兜底估算只读）
            attempt_guard.chat_req = std::sync::Arc::clone(&attempt_req);
            let attempt_index = attempt_counter;
            if attempt_index > 1 {
                crate::purge::record_retry();
            }
            let attempt_started_at = chrono::Utc::now().timestamp();
            let sticky_hit = affinity_hit_id.as_deref() == cid.as_deref();
            let attempt_start = std::time::Instant::now();
            // E1：备用入口接线——主入口 DNS/连接失败时按序改试
            // `backup_base_urls`（其余错误原样交给既有 failover）。
            let provider_window =
                crate::api::failover::managed_gateway_window(ch_ref.as_ref(), false, body_window);
            let bounded_attempt =
                failover_budget
                    .run_candidate(
                        Some(provider_window),
                        super::openai::resolve::call_with_key_recovery_if_guarded(
                            &state,
                            ch_ref.as_ref(),
                            bridge.clone(),
                            messages_explicit_key_rejection,
                            &failover_budget,
                            Some(&route_exclusion),
                            |credential_bridge| {
                                let req = attempt_req.as_ref();
                                let model = upstream.as_str();
                                let context = &ctx;
                                async move {
                                    credential_bridge.chat_with_model(req, model, context).await
                                }
                            },
                        ),
                    )
                    .await;
            let (chat_result, bridge, request_budget_exhausted) = match bounded_attempt {
                Ok((result, used_bridge)) => (result, used_bridge, false),
                Err(deadline) => {
                    let exhausted = deadline.request_budget_exhausted;
                    (Err(deadline.into_bridge_error()), bridge, exhausted)
                }
            };
            match chat_result {
                Ok(resp) => {
                    // #47：计费接管点/记账点（见各分支语义）
                    attempt_guard.handoff();
                    // 护栏（HTTP 200 假答复门控，默认关闭）：与 chat 非流式同口径。
                    // 命中 → 记录一次失败尝试、换下一个候选，且不记渠道成功。
                    if guardrail.fake_reply_enabled() {
                        if let Some(pattern) = guardrail.fake_reply_hit(resp.message.content_str())
                        {
                            let reason = format!("upstream fake reply matched {pattern}");
                            crate::purge::record_refusal();
                            if let Some(c) = &cid {
                                filtered_channels.push(crate::log::FilteredChannel {
                                    channel_id: c.clone(),
                                    reason: reason.clone(),
                                });
                                let fake_err = crate::bridge::BridgeError::Config(reason.clone());
                                state.channel_store.record_channel_failure(
                                    c,
                                    Some(&upstream),
                                    crate::channel::ChannelStore::classify_bridge_error(&fake_err),
                                    &reason,
                                    session_id.as_deref(),
                                );
                                state.channel_store.mark_cooldown(c, reason.clone(), 60);
                            }
                            if let Some(capture) = route_capture.as_mut() {
                                capture.push_attempt(crate::log::AttemptDetail {
                                    response_at: None,
                                    index: attempt_index,
                                    channel_id: cid.clone().unwrap_or_default(),
                                    channel_name: ch_ref
                                        .as_ref()
                                        .map(|c| c.name.clone())
                                        .unwrap_or_default(),
                                    provider: attempt_provider(
                                        &state,
                                        ch_ref.as_ref(),
                                        bridge.as_ref(),
                                    ),
                                    account: String::new(),
                                    model: upstream.clone(),
                                    sticky_hit,
                                    started_at: attempt_started_at,
                                    finished_at: Some(chrono::Utc::now().timestamp()),
                                    status: Some(200),
                                    error: Some(reason.clone()),
                                    notice: Some("fake reply (HTTP 200) detected".into()),
                                });
                            }
                            tracing::warn!(
                                "messages fake reply detected (HTTP 200): {plan_model} -> next candidate"
                            );
                            last_error = Some(crate::bridge::BridgeError::Config(reason));
                            continue;
                        }
                    }
                    // 破甲异源递进（非流式侧）：到达触发轮次后，主模型响应若判定
                    // 为拒答则不结算本轮，直接尝试后续候选（通常是异源模型）。
                    // 与 chat 端点同口径；拒答不是渠道不健康，不记渠道失败。
                    if purge_cfg.enabled
                        && purge_cfg.cross_source_fallback
                        && plan_model == model.as_str()
                        && attempt_index >= purge_cfg.fallback_trigger_attempt
                        && !purge_cfg.fallback_models.is_empty()
                        && (crate::purge::looks_refusal_with(
                            resp.message.content_str(),
                            &purge_cfg.refusal_patterns,
                        ) || crate::purge::looks_like_refusal(resp.message.content_str()))
                    {
                        crate::purge::record_refusal();
                        last_error = Some(crate::bridge::BridgeError::Config(
                            "refusal detected; switching to fallback model".into(),
                        ));
                        continue;
                    }
                    // 护栏（输出侧，非流式）：命中输出词表 → 不结算、不记渠道
                    // 成功，按标准错误返回（内容问题与渠道无关，不换渠道）。
                    if let Some(reason) = guardrail.output_hit(resp.message.content_str()) {
                        tracing::warn!("guardrail: output blocked (messages): {reason}");
                        if let Some(c) = &cid {
                            filtered_channels.push(crate::log::FilteredChannel {
                                channel_id: c.clone(),
                                reason: format!("output blocked by {reason}"),
                            });
                        }
                        if let Some(capture) = route_capture.as_mut() {
                            capture.push_attempt(crate::log::AttemptDetail {
                                response_at: None,
                                index: attempt_index,
                                channel_id: cid.clone().unwrap_or_default(),
                                channel_name: ch_ref
                                    .as_ref()
                                    .map(|c| c.name.clone())
                                    .unwrap_or_default(),
                                provider: attempt_provider(
                                    &state,
                                    ch_ref.as_ref(),
                                    bridge.as_ref(),
                                ),
                                account: String::new(),
                                model: upstream.clone(),
                                sticky_hit,
                                started_at: attempt_started_at,
                                finished_at: Some(chrono::Utc::now().timestamp()),
                                status: Some(200),
                                error: Some(format!("output blocked by {reason}")),
                                notice: Some("guardrail output blocked".into()),
                            });
                        }
                        output_block = Some(reason.clone());
                        last_error = Some(crate::bridge::BridgeError::Config(format!(
                            "guardrail: output blocked by {reason}"
                        )));
                        used_channel_id = cid;
                        used_upstream = Some(upstream);
                        break;
                    }
                    if attempt_index > 1 {
                        crate::purge::record_early_success();
                    }
                    // 阶段2：成功——记入断路器/健康追踪/亲和性
                    if let Some(c) = &cid {
                        state
                            .channel_store
                            .record_channel_success_with_sticky_tenant(
                                c,
                                Some(&upstream),
                                Some(&affinity_model),
                                attempt_start.elapsed().as_millis() as u64,
                                session_id.as_deref(),
                                crate::channel::routing_policy::StickyMode::sticky_enabled_from(
                                    &state.routing_policy.snapshot(),
                                ),
                                Some(api_key.id.as_str()),
                            );
                    }
                    // #32 路由回放：非流式成功轮明细
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(crate::log::AttemptDetail {
                            response_at: None,
                            index: attempt_index,
                            channel_id: cid.clone().unwrap_or_default(),
                            channel_name: ch_ref
                                .as_ref()
                                .map(|c| c.name.clone())
                                .unwrap_or_default(),
                            provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                            account: String::new(),
                            model: upstream.clone(),
                            sticky_hit,
                            started_at: attempt_started_at,
                            finished_at: Some(chrono::Utc::now().timestamp()),
                            status: Some(200),
                            error: None,
                            notice: None,
                        });
                    }
                    response_opt = Some(resp);
                    winner_receipt = bridge.native_winner_receipt();
                    cont_bridge = Some(bridge.clone());
                    // 续写轮按上游真名再发：共享基座的 model 可能仍是入口名，
                    // 仅在续写开启时按需生成覆盖副本（一次，非逐候选）。
                    cont_req = if crate::continuation::plan().is_some() {
                        Some(crate::continuation::with_upstream_model(
                            std::sync::Arc::clone(&attempt_req),
                            &upstream,
                        ))
                    } else {
                        None
                    };
                    used_channel_id = cid;
                    used_upstream = Some(upstream);
                    break;
                }
                Err(e) => {
                    // 阶段2：失败分类记入断路器/健康追踪/亲和清除
                    let key_failure_only =
                        ch_ref.as_ref().is_some_and(|ch| !ch.api_keys.is_empty())
                            && if request_only {
                                super::openai::request_only_key_failure(&e)
                            } else {
                                messages_explicit_key_rejection(&e)
                            };
                    if let Some(c) = cid.as_ref().filter(|_| {
                        !request_budget_exhausted
                            && !key_failure_only
                            && !e.is_applicability_error()
                    }) {
                        // P1-7：记录被过滤的渠道及原因
                        filtered_channels.push(crate::log::FilteredChannel {
                            channel_id: c.clone(),
                            reason: e.to_string(),
                        });
                        let failure_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                        state.channel_store.record_channel_failure(
                            c,
                            Some(&upstream),
                            failure_type,
                            &e.to_string(),
                            session_id.as_deref(),
                        );
                        // P0-2/P0-1：确定性失败隔离（与 chat 面同口径），
                        // 首次建立时按渠道去重告警。§1 多 target：隔离键 =
                        // 本候选命中的 target（与选路侧 `is_model_isolated`
                        // 同键）；无命中时退回链式选路键（历史口径）。
                        let isolation_model = hit_target.clone().unwrap_or_else(|| {
                            super::openai::routing_model_for(&state.model_mapper, plan_model)
                        });
                        if let Some(event) = state.channel_store.note_deterministic_isolation(
                            c,
                            &isolation_model,
                            &e,
                        ) {
                            super::openai::notify_isolation_event(&state, c, &event);
                        }
                    }
                    // #32 路由回放：失败轮明细（route_replay 关闭时改入 failure_attempts）
                    let failure_detail = crate::log::AttemptDetail {
                        response_at: None,
                        index: attempt_index,
                        channel_id: cid.clone().unwrap_or_default(),
                        channel_name: ch_ref.as_ref().map(|c| c.name.clone()).unwrap_or_default(),
                        provider: attempt_provider(&state, ch_ref.as_ref(), bridge.as_ref()),
                        account: String::new(),
                        model: upstream.clone(),
                        sticky_hit,
                        started_at: attempt_started_at,
                        finished_at: Some(chrono::Utc::now().timestamp()),
                        status: Some(e.http_status()),
                        error: Some(e.to_string()),
                        notice: request_budget_exhausted
                            .then(|| "gateway failover budget exhausted".into()),
                    };
                    if let Some(capture) = route_capture.as_mut() {
                        capture.push_attempt(failure_detail);
                    } else {
                        crate::log::push_failure_attempt(&mut failure_attempts, failure_detail);
                    }
                    if request_budget_exhausted {
                        // This candidate may have seen only part of its own
                        // deadline: do not penalize its health or clear affinity.
                        last_error = Some(e);
                        used_channel_id = cid;
                        break;
                    }
                    if (request_only && super::openai::request_only_stops_failover(&e))
                        || !super::openai::is_retryable_bridge_error(&e)
                    {
                        // 4xx 客户端错误与请求本身相关，换渠道大概率同样失败，直接返回
                        super::openai::prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                        used_channel_id = cid;
                        break;
                    }
                    // Retry-After still extends the failed channel's cooldown.
                    let retry_after = if key_failure_only {
                        0
                    } else {
                        super::openai::bridge_error_retry_after_secs(&e)
                    };
                    // P0-2/P0-1：404 只记负缓存不冷却渠道；余额类长隔离
                    // 已由 note_deterministic_isolation 设置；候选不适用
                    // （桥不支持该端点）同样不冷却。
                    let cooldown_type = crate::channel::ChannelStore::classify_bridge_error(&e);
                    if let Some(cid) = cid.as_deref().filter(|_| {
                        !key_failure_only
                            && !e.is_applicability_error()
                            && !matches!(
                                cooldown_type,
                                crate::channel::circuit_breaker::FailureType::ModelNotFound
                                    | crate::channel::circuit_breaker::FailureType::PaymentRequired
                            )
                    }) {
                        state
                            .channel_store
                            .mark_cooldown(cid, e.to_string(), retry_after.max(60));
                    }
                    // Retry-After belongs to the failed channel, not its backup.
                    tracing::warn!(
                        "messages failover: channel {cid:?} failed: {e}, trying next channel"
                    );
                    // #47：计费接管点/记账点（见各分支语义）
                    attempt_guard.handoff();
                    super::openai::prefer_non_hub_error(&mut last_error, cid.is_none(), e);
                }
            }
        }
        let response = match response_opt {
            Some(r) => r,
            None => {
                let e = last_error.unwrap_or_else(|| {
                    crate::bridge::BridgeError::AllAccountsFailed(
                        "all channels failed for non-streaming request".into(),
                    )
                });
                crate::purge::record_failure(crate::purge::classify_failure_with(
                    &e.to_string(),
                    &purge_cfg.refusal_patterns,
                    &purge_cfg.failure_filter_keywords,
                    &purge_cfg.failure_empty_keywords,
                ));
                // #47：计费接管点/记账点（见各分支语义）
                attempt_guard.handoff();
                let latency_ms = request_start.elapsed().as_millis() as u64;
                let status_code = if output_block.is_some() {
                    // 输出被护栏拦截：客户端收到 400（不是 5xx）
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::from_u16(e.http_status())
                        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
                };
                let mut log = crate::log::RequestLog::new();
                log.special_route = special_route.clone();
                log.record_purge_evaluation(
                    purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
                );
                log.record_purge_detail(&purge_applied);
                log.user_id = api_key.user_id.clone();
                log.key_id = Some(api_key.id.clone());
                // 全失败：可重试失败分支从不写 used_channel_id，这里回填最后一次
                // 实际尝试的渠道，避免 404/405/5xx 行丢失 channel/selected 归因。
                used_channel_id = resolve_failure_channel_id(
                    used_channel_id.as_deref(),
                    last_attempt_channel_id.as_deref(),
                );
                log.channel_id = used_channel_id.clone();
                log.channel_name = used_channel_id
                    .as_ref()
                    .and_then(|cid| state.channel_store.get(cid))
                    .map(|c| c.name.clone());
                // provider：渠道反查优先；无渠道（Hub 兜底）回落 hub:cloudflare。
                log.provider = resolve_log_provider(
                    used_channel_id
                        .as_deref()
                        .and_then(|cid| provider_of_channel_id(&state, cid)),
                    last_attempt_provider.as_deref(),
                );
                log.model = used_upstream.clone().unwrap_or_else(|| model.clone());
                log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                    None
                } else {
                    Some(model.clone())
                };
                log.latency_ms = latency_ms;
                log.status_code = status_code.as_u16();
                log.error_msg = Some(e.to_string());
                log.ip = client_ip.clone();
                log.request_id = Some(request_id.clone());
                log.upstream_request_id = ctx.upstream_request_id();
                // P1-7：调度决策回放字段（与 openai 失败路径对齐）
                log.candidate_channels = candidate_channel_ids.clone();
                log.filtered_channels = filtered_channels.clone();
                log.selected_channel = used_channel_id.clone();
                // Phase1-B 路由回放：并入 resolve 层过滤原因与策略快照。
                // 此前非流式失败路径漏记这些字段，attempt_details 恒 null；
                // route_replay 关闭时再用失败路径兜底采集补齐。
                if let Some(capture) = route_capture.as_mut() {
                    log.filtered_channels
                        .extend(capture.filtered.iter().cloned());
                    log.route_config = capture.config.clone();
                    log.route_truncated = capture.filtered_truncated;
                    log.attempt_details = std::mem::take(&mut capture.attempts);
                    log.attempt_details_truncated = capture.attempts_truncated;
                    log.account_skips = capture
                        .account_buf
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                }
                if log.attempt_details.is_empty() && !failure_attempts.is_empty() {
                    log.attempt_details = std::mem::take(&mut failure_attempts);
                }
                // D2：route_replay 关闭时也把「为什么没候选/被跳过」的原因码并入
                // 失败日志（explain_failure_filters 不依赖开关，O(渠道数)）。
                if route_capture.is_none() {
                    let (explained, explained_truncated) = super::openai::explain_failure_filters(
                        &state,
                        &model,
                        &affinity_model,
                        provider_filter.as_deref(),
                    );
                    log.filtered_channels.extend(explained);
                    log.route_truncated += explained_truncated;
                }
                log.attempts = attempt_counter.max(1);
                // 失败路径也记对话快照：管理员能看到「用户问了什么导致失败」，
                // 比只有一句 error_msg 有用得多。
                {
                    let conv = crate::log::LogConversation::from_chat_messages(&chat_req.messages);
                    if !conv.is_empty() {
                        log.conversation = Some(conv);
                    }
                }
                log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
                crate::api::client_id::attach(&mut log, &client);
                state.log_store.record_request(log);
                rate_bundle.commit_tokens(0).await;
                // G5：失败路径释放预留——渠道全败时解冻，防止预留永久冻结
                super::openai::release_reservation(&state, &api_key, &reservation);
                crate::metrics::global().record_request(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    "error",
                    latency_ms,
                );
                // P1 指标：错误类型标签（区分 429/5xx/超时等终态错误）
                crate::metrics::global().record_request_error(
                    &model,
                    used_channel_id.as_deref().unwrap_or("unknown"),
                    e.error_type(),
                );
                // 渠道故障通知（仅 5xx，避免 4xx 刷屏）
                if status_code.as_u16() >= 500 {
                    state
                        .notify_service
                        .notify_spawn(crate::notify::NotifyEvent::ChannelFailure {
                            channel_name: model.clone(),
                            error: e.to_string(),
                        });
                }
                // T3：发给客户端的错误消息先脱敏（截断 + 凭据模式遮蔽），
                // 日志/熔断侧保留原始消息（见 error_translate::sanitize_error_message）
                // 原文（未脱敏）落服务端日志供排障；客户端只收脱敏版。
                tracing::warn!("messages error (raw, ops): {e}");
                if let Some(reason) = output_block {
                    return anthropic_error(
                        "invalid_request_error",
                        &format!("Response blocked by guardrail: {reason}"),
                        StatusCode::BAD_REQUEST,
                    )
                    .into_response();
                }
                // Claude Code Auto mode 安全检查（默认关闭）：与 A2A `Completion` 出口同口径，
                // 上游错误响应也注入 `safeguard_results`（此时无可用 tool_use → 空 available），
                // 使客户端无论在成功还是失败响应里都能读到安全检查状态，而非缺字段自行猜测。
                let mut terminal = anthropic_terminal_error(
                    &e,
                    &crate::error_translate::sanitize_error_message(&e.to_string()),
                );
                if let Some(plan) = safeguard_plan.as_ref() {
                    plan.inject_error_results(&mut terminal.1 .0).await;
                }
                let retry_after = used_channel_id
                    .as_deref()
                    .filter(|id| state.channel_store.request_only_failures(id))
                    .and_then(|_| super::openai::upstream_retry_after(&e));
                return super::openai::with_retry_after(terminal.into_response(), retry_after);
            }
        };
        // auto-continue（非流式）：与 chat 非流式完全同一条判据与预算闸
        // （`max_tokens` 低于可见正文下限时不续写，见
        // `bridge::MIN_VISIBLE_OUTPUT_TOKENS`）。续写轮失败保留已得内容。
        let budget_allows_visible = cont_req
            .as_ref()
            .map(|r| crate::bridge::output_budget_allows_visible_text(r.declared_output_budget()))
            .unwrap_or(false);
        let response = match (
            crate::continuation::plan().filter(|_| budget_allows_visible),
            cont_bridge.take(),
            cont_req.take(),
        ) {
            (Some(max_rounds), Some(bridge), Some(req)) => {
                crate::continuation::continue_non_streaming(
                    bridge,
                    ChatFormat::from_arc(req),
                    &ctx,
                    response,
                    max_rounds,
                )
                .await
            }
            _ => response,
        };
        {
            let latency_ms = request_start.elapsed().as_millis() as u64;
            state.usage_tracker.accumulate(
                response.usage.prompt_tokens,
                response.usage.completion_tokens,
                0,
                0,
                0,
                0.0,
            );

            // 计费扣减：复用 charge_usage 以保证 QuotaLow 通知等行为与流式分支一致
            // （问题 5/6；M10 同类问题。原内联实现缺少 QuotaLow 通知，属行为 bug）
            // 缓存透传：Anthropic 的 input_tokens 不含 cache 分量，按计费口径
            // 归一（prompt 补上 creation+read，read 单独走缓存价）
            let billing_model = used_upstream.as_deref().unwrap_or(&model);
            let (billing_prompt, billing_cached) = response.usage.billing_tokens();
            // 两段式计费：settle_usage 结算之前预留的配额，多退少补
            let cost = super::openai::settle_usage(
                &state,
                &api_key,
                &model,
                billing_model,
                &billing_group,
                &reservation,
                billing_prompt,
                response.usage.completion_tokens,
                billing_cached,
                None,
            );

            // 事后限流记账
            let total_tokens = response.usage.prompt_tokens + response.usage.completion_tokens;
            rate_bundle.commit_tokens(total_tokens).await;

            // 记录请求日志（含 channel_id，问题 4）
            let mut log = crate::log::RequestLog::new();
            log.special_route = special_route.clone();
            log.record_purge_evaluation(
                purge_cfg.enabled && (purge_applied.changed || purge_applied.skill_hit),
            );
            log.record_purge_detail(&purge_applied);
            log.user_id = api_key.user_id.clone();
            log.key_id = Some(api_key.id.clone());
            log.channel_id = used_channel_id.clone();
            log.channel_name = used_channel_id
                .as_ref()
                .and_then(|cid| state.channel_store.get(cid))
                .map(|c| c.name.clone());
            log.provider = resolve_log_provider(
                used_channel_id
                    .as_deref()
                    .and_then(|cid| provider_of_channel_id(&state, cid)),
                last_attempt_provider.as_deref(),
            );
            log.model = billing_model.to_string();
            log.origin_model = if used_upstream.as_deref() == Some(model.as_str()) {
                None
            } else {
                Some(model.clone())
            };
            log.record_channel_cost(
                super::openai::compute_channel_cost(
                    &state,
                    used_channel_id.as_deref(),
                    billing_model,
                    response.usage.prompt_tokens,
                    response.usage.completion_tokens,
                ),
                cost,
            );
            log.input_tokens = response.usage.prompt_tokens;
            log.output_tokens = response.usage.completion_tokens;
            log.cost = cost;
            log.latency_ms = latency_ms;
            log.status_code = 200;
            log.ip = client_ip.clone();
            log.request_id = Some(request_id.clone());
            log.upstream_request_id = ctx.upstream_request_id();
            // P1-7：调度决策回放字段（与 openai 非流式成功路径对齐）
            // + Phase1-B 路由回放策略快照 / #32 逐次尝试明细
            log.candidate_channels = candidate_channel_ids.clone();
            log.filtered_channels = filtered_channels.clone();
            log.selected_channel = used_channel_id.clone();
            if let Some(capture) = route_capture.as_mut() {
                log.filtered_channels
                    .extend(capture.filtered.iter().cloned());
                log.route_config = capture.config.clone();
                log.route_truncated = capture.filtered_truncated;
                log.attempt_details = std::mem::take(&mut capture.attempts);
                log.attempt_details_truncated = capture.attempts_truncated;
                log.account_skips = capture
                    .account_buf
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
            }
            // 对话快照（默认记录，不依赖 log_body 开关）
            {
                let mut conv = crate::log::LogConversation::from_chat_messages(&chat_req.messages);
                conv.push_assistant(response.message.content_str());
                if !conv.is_empty() {
                    log.conversation = Some(conv);
                }
            }
            // log_body：快照 = 请求体 + 响应正文（content 优先，tool_calls 计数）
            let debug_request_body = if crate::config::log_body_enabled() {
                Some(crate::bridge::chat_format_debug_json(&chat_req))
            } else {
                None
            };
            if debug_request_body.is_some() {
                let resp_snapshot = serde_json::json!({
                    "content": response.message.content_str(),
                    "reasoning": response.message.reasoning,
                    "tool_calls_count": response.message.tool_calls.as_ref().map_or(0, |t| t.len()),
                    "usage": { "prompt_tokens": response.usage.prompt_tokens, "completion_tokens": response.usage.completion_tokens },
                });
                log.debug = crate::log::LogDebugSnapshot::new(
                    debug_request_body,
                    Some(resp_snapshot.to_string()),
                    None,
                );
            }
            log.first_response_ms = ctx.first_response_ms.lock().ok().and_then(|g| *g);
            crate::api::client_id::attach(&mut log, &client);
            state.log_store.record_request(log);

            // Prometheus 指标
            crate::metrics::global().record_request(
                billing_model,
                used_channel_id.as_deref().unwrap_or("unknown"),
                "ok",
                latency_ms,
            );
            // P1 指标：TTFT（首字节延迟）
            if let Some(ttft) = ctx.first_response_ms.lock().ok().and_then(|g| *g) {
                crate::metrics::global().record_ttft(billing_model, ttft);
            }
            crate::metrics::global().record_tokens(
                billing_model,
                "prompt",
                response.usage.prompt_tokens,
            );
            crate::metrics::global().record_tokens(
                billing_model,
                "completion",
                response.usage.completion_tokens,
            );

            let msg_id = format!("msg_{}", uuid::Uuid::new_v4());
            // 工具调用时输出 tool_use 内容块（与流式分支保持一致）
            let mut content_blocks: Vec<Value> = Vec::new();
            if let Some(tool_calls) = &response.message.tool_calls {
                for tc in tool_calls {
                    let input = serde_json::from_str::<Value>(&tc.arguments)
                        .unwrap_or_else(|_| Value::Object(Default::default()));
                    content_blocks.push(serde_json::json!({
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.function_name,
                        "input": input,
                    }));
                }
            }
            let text = response.message.content_str();
            // 与 OpenAI 面同一把刀（`bridge::is_markup_debris`）：预算被思考
            // 吃穿后正文只剩 `**` / `****` 这类 markdown 残渣时**不当答案发出**，
            // 而是省略 text 块 —— `stop_reason=max_tokens` 已经足够让客户端
            // 判断「预算不够」，残渣只会被当成答案。不伪造内容。
            let debris_only = response.finish_reason == FinishReason::Length
                && !text.is_empty()
                && crate::bridge::is_markup_debris(text);
            if !text.is_empty() && !debris_only {
                content_blocks.push(serde_json::json!({
                    "type": "text",
                    "text": text,
                }));
            }
            let anthropic_resp = serde_json::json!({
                "id": msg_id,
                "type": "message",
                "role": "assistant",
                "content": content_blocks,
                "model": model.clone(),
                "stop_reason": to_anthropic_stop_reason(&response.finish_reason),
                "stop_sequence": null,
                "usage": {
                    "input_tokens": response.usage.prompt_tokens,
                    "output_tokens": response.usage.completion_tokens,
                }
            });
            // Claude Code Auto mode 安全检查（默认关闭）：非流式响应注入顶层 safeguard_results。
            let mut anthropic_resp = anthropic_resp;
            if let Some(plan) = safeguard_plan.as_ref() {
                plan.inject_non_streaming(&mut anthropic_resp).await;
            }
            let mut resp = Json(anthropic_resp).into_response();
            // 与 OpenAI 面同名同值：请求期预算不够 / 响应期预算被思考吃穿。
            // auto-continue 已接入本端点，但预算闸与 OpenAI 面同一把刀：
            // 预算不够时**不续写**，只发这个头告知「不够」。
            if !crate::bridge::output_budget_allows_visible_text(chat_req.declared_output_budget())
            {
                resp.headers_mut().insert(
                    "x-aigx-output-budget",
                    "below-visible-minimum".parse().unwrap(),
                );
            }
            if debris_only {
                resp.headers_mut().insert(
                    "x-aigx-finish-detail",
                    "reasoning-budget-exhausted".parse().unwrap(),
                );
            }
            crate::bridge::logical_accounts::hold_response(
                resp,
                winner_receipt,
                "anthropic_messages_native_winner_body",
            )
        }
    }
}

/// POST /v1/messages/count_tokens — Anthropic 计数估算端点（Claude Code 启动探测）
///
/// 不做真实 token 计数，按 chars/3.5 估算并标记 estimated:true。
/// 不转发上游，故跳过模型白名单校验；但过期/禁用/额度/IP/用户余额仍校验
/// （用 validate_listing，此前用 validate 只查 is_active，被禁用或额度耗尽
/// 的 Key 仍可调，属鉴权口径不一致、可枚举 Key 有效性）。
pub async fn handle_count_tokens(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let key = match extract_api_key(&headers) {
        Some(k) => k,
        None => {
            return anthropic_error(
                "authentication_error",
                "Missing API key",
                StatusCode::UNAUTHORIZED,
            )
            .into_response()
        }
    };
    let client_ip = extract_client_ip(&headers);
    let key_obj = match state
        .api_key_store
        .validate_listing(&key, client_ip.as_deref())
    {
        Ok(k) => k,
        Err(e) => {
            let (msg, code) = match &e {
                crate::api::auth::ApiKeyError::Disabled => {
                    ("API key is disabled".to_string(), StatusCode::FORBIDDEN)
                }
                crate::api::auth::ApiKeyError::QuotaExhausted
                | crate::api::auth::ApiKeyError::UserQuotaExhausted => (
                    "API key quota exhausted".to_string(),
                    StatusCode::PAYMENT_REQUIRED,
                ),
                crate::api::auth::ApiKeyError::IpNotAllowed(ip) => (
                    format!("IP '{ip}' is not allowed for this API key"),
                    StatusCode::FORBIDDEN,
                ),
                _ => ("Invalid API key".to_string(), StatusCode::UNAUTHORIZED),
            };
            return anthropic_error("authentication_error", &msg, code).into_response();
        }
    };
    // P1-2：列举/计数入口同样给活跃订阅用户豁免（钱包 0 但有订阅池可用）。
    if !crate::api::openai::user_balance_allows_call(&state, &key_obj, None) {
        return anthropic_error(
            "authentication_error",
            &crate::api::auth::ApiKeyError::UserQuotaExhausted.to_string(),
            StatusCode::PAYMENT_REQUIRED,
        )
        .into_response();
    }

    let mut total_chars: usize = 0;
    if let Some(msgs) = body.get("messages").and_then(|m| m.as_array()) {
        for msg in msgs {
            if let Some(content) = msg.get("content") {
                if let Some(text) = content.as_str() {
                    total_chars += text.chars().count();
                } else if let Some(blocks) = content.as_array() {
                    for block in blocks {
                        if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                            total_chars += text.chars().count();
                        }
                    }
                }
            }
        }
    }

    let estimated = ((total_chars as f64) / 3.5).round() as u64;
    Json(serde_json::json!({
        "count": estimated,
        "estimated": true
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::parse_anthropic_messages;
    use crate::bridge::Role;
    use serde_json::json;

    #[test]
    fn streaming_stop_reason_uses_upstream_finish_and_never_succeeds_after_error() {
        use crate::bridge::FinishReason;
        let reason = super::anthropic_stream_stop_reason;
        assert_eq!(
            reason(false, Some(FinishReason::Length), true),
            Some("max_tokens")
        );
        assert_eq!(
            reason(false, Some(FinishReason::ContentFilter), false),
            Some("refusal")
        );
        assert_eq!(
            reason(false, Some(FinishReason::ToolCalls), false),
            Some("tool_use")
        );
        assert_eq!(reason(false, None, true), Some("tool_use"));
        assert_eq!(reason(false, None, false), Some("end_turn"));
        assert_eq!(reason(true, Some(FinishReason::Stop), false), None);
    }

    #[test]
    fn non_stream_messages_only_rotates_on_explicit_credential_rejection() {
        use crate::bridge::BridgeError;
        let rejection = super::messages_explicit_key_rejection;
        assert!(rejection(&BridgeError::upstream_status(
            401,
            "invalid credential"
        )));
        for status in [400, 402, 403, 408, 429, 500, 503] {
            assert!(!rejection(&BridgeError::upstream_status(
                status,
                "insufficient quota",
            )));
        }
        assert!(!rejection(&BridgeError::Transport(
            "fixture failure".into()
        )));
    }

    fn startup_chunk(id: &str, content: Option<&str>) -> crate::bridge::ChatChunk {
        crate::bridge::ChatChunk {
            id: id.into(),
            model: "mock-model".into(),
            delta: crate::bridge::ChatDelta {
                content: content.map(str::to_owned),
                ..Default::default()
            },
            finish_reason: None,
            usage: None,
        }
    }

    #[tokio::test]
    async fn messages_prelude_propagates_status_and_rejects_eof_without_output() {
        use crate::bridge::{BridgeError, UsageStats};
        let mut metadata = startup_chunk("rejected", Some(""));
        metadata.usage = Some(UsageStats::new(9, 0));

        let overload = BridgeError::upstream_status(503, "upstream overloaded");
        let stream = Box::pin(futures::stream::iter([Ok(metadata.clone()), Err(overload)]));
        assert!(matches!(
            super::messages_usable_stream(stream).await,
            Err(BridgeError::UpstreamStatus { status: 503, .. })
        ));
        assert!(matches!(
            super::messages_usable_stream(Box::pin(futures::stream::iter([Ok(metadata)]))).await,
            Err(BridgeError::StreamAborted)
        ));
    }

    #[tokio::test]
    async fn messages_credential_rejection_only_reaches_precommit_recovery() {
        use crate::api::openai::is_key_auth_failure;
        use crate::bridge::BridgeError;
        use futures::StreamExt;

        let metadata = startup_chunk("metadata", None);
        let rejected = || BridgeError::upstream_status(401, "fixture credential rejected");
        let before_output = Box::pin(futures::stream::iter([
            Ok(metadata.clone()),
            Err(rejected()),
        ]));
        assert!(super::messages_usable_stream(before_output)
            .await
            .err()
            .is_some_and(|error| is_key_auth_failure(&error)));

        let after_output = Box::pin(futures::stream::iter([
            Ok(metadata),
            Ok(startup_chunk("committed", Some("hello"))),
            Err(rejected()),
        ]));
        let mut committed = super::messages_usable_stream(after_output).await.unwrap();
        assert!(matches!(committed.next().await, Some(Ok(chunk)) if chunk.id == "metadata"));
        assert!(matches!(committed.next().await, Some(Ok(chunk)) if chunk.id == "committed"));
        assert!(matches!(committed.next().await, Some(Err(_))));
        assert!(!is_key_auth_failure(&BridgeError::upstream_status(
            429,
            "resource pool instance tpm exhausted",
        )));
    }

    #[tokio::test(start_paused = true)]
    async fn messages_startup_bounds_headers_and_usage_only_frames_for_failover() {
        use crate::{api::failover::FailoverBudget, bridge::UsageStats};
        use futures::StreamExt;
        use std::time::Duration;

        let mut budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let window = Duration::from_secs(3);
        let mut failed_usage = startup_chunk("failed", None);
        failed_usage.usage = Some(UsageStats::new(99, 0));
        budget.record_attempt();
        let result = budget
            .run_candidate(Some(window), async {
                tokio::time::sleep(Duration::from_secs(2)).await; // Upstream headers.
                let stream =
                    futures::stream::iter([Ok(failed_usage)]).chain(futures::stream::pending());
                super::messages_usable_stream(Box::pin(stream)).await
            })
            .await;
        assert!(matches!(result, Err(timeout) if !timeout.request_budget_exhausted));

        assert!(budget.can_attempt());
        budget.record_attempt();
        let mut winning_usage = startup_chunk("winning", None);
        winning_usage.usage = Some(UsageStats::new(7, 0));
        let stream = Box::pin(futures::stream::iter([
            Ok(winning_usage),
            Ok(startup_chunk("winning", Some("hello"))),
            Err(crate::bridge::BridgeError::StreamAborted),
        ]));
        let mut committed = budget
            .run_candidate(Some(window), super::messages_usable_stream(stream))
            .await
            .unwrap()
            .unwrap();

        // Wait longer than the entire startup budget before consuming the
        // committed stream. Its later error belongs to the client, not failover.
        tokio::time::sleep(Duration::from_secs(10)).await;
        let metadata = committed.next().await.unwrap().unwrap();
        assert_eq!(metadata.id, "winning");
        assert_eq!(metadata.usage.unwrap().prompt_tokens, 7);
        let content = committed.next().await.unwrap().unwrap();
        assert_eq!(content.delta.content.as_deref(), Some("hello"));
        assert!(matches!(
            committed.next().await,
            Some(Err(crate::bridge::BridgeError::StreamAborted))
        ));
        assert_eq!(budget.attempts(), 2);
    }

    #[tokio::test]
    async fn messages_startup_accepts_a_terminal_reason_and_bounds_metadata() {
        let mut terminal = startup_chunk("empty-but-valid", None);
        terminal.finish_reason = Some(crate::bridge::FinishReason::Stop);
        let stream = Box::pin(futures::stream::iter([Ok(terminal)]));
        assert!(super::messages_usable_stream(stream).await.is_ok());

        let metadata = startup_chunk("flood", None);
        let stream = Box::pin(futures::stream::iter(
            (0..65).map(move |_| Ok(metadata.clone())),
        ));
        assert!(matches!(
            super::messages_usable_stream(stream).await,
            Err(crate::bridge::BridgeError::UpstreamDecode(_))
        ));
    }

    #[test]
    fn anthropic_image_block_becomes_image_url() {
        // base64 + url 两形态
        let msgs = vec![json!({
            "role": "user",
            "content": [
                {"type": "text", "text": "看图"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}},
                {"type": "image", "source": {"type": "url", "url": "https://example.com/a.jpg"}},
            ]
        })];
        let out = parse_anthropic_messages(&msgs, false);
        assert_eq!(out.len(), 1);
        let blocks = out[0]
            .content_blocks
            .as_ref()
            .expect("含 image 块应触发 content_blocks");
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[0]["text"], "看图");
        assert_eq!(blocks[1]["type"], "image_url");
        assert_eq!(blocks[1]["image_url"]["url"], "data:image/png;base64,AAAA");
        assert_eq!(blocks[2]["type"], "image_url");
        assert_eq!(blocks[2]["image_url"]["url"], "https://example.com/a.jpg");
        // content 仍为拼接纯文本
        assert_eq!(out[0].content_str(), "看图");
    }

    #[test]
    fn anthropic_text_only_message_keeps_bare_content() {
        // 正向对照：无图、无 cache_control 的文本消息仍走 bare-string，
        // 不得误加 content_blocks（否则负向断言恒真）。
        let msgs = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "你好"}]}),
            json!({"role": "assistant", "content": "直接字符串"}),
        ];
        let out = parse_anthropic_messages(&msgs, false);
        assert_eq!(out.len(), 2);
        assert!(
            out[0].content_blocks.is_none(),
            "纯文本数组不应触发 content_blocks"
        );
        assert_eq!(out[0].content_str(), "你好");
        assert!(
            out[1].content_blocks.is_none(),
            "字符串 content 不应触发 blocks"
        );
        assert_eq!(out[1].content_str(), "直接字符串");
    }

    #[test]
    fn anthropic_thinking_accumulates_into_reasoning() {
        let msgs = vec![json!({
            "role": "assistant",
            "content": [
                {"type": "thinking", "thinking": "让我想想"},
                {"type": "redacted_thinking", "data": "ciphertext"},
                {"type": "text", "text": "答案"},
            ]
        })];
        let out = parse_anthropic_messages(&msgs, false);
        assert_eq!(out.len(), 1);
        // redacted_thinking 的密文不入 reasoning
        assert_eq!(out[0].reasoning.as_deref(), Some("让我想想"));
        assert_eq!(out[0].content_str(), "答案");
        assert!(
            out[0].content_blocks.is_none(),
            "thinking 不应触发 content_blocks"
        );
    }

    #[test]
    fn anthropic_tool_result_array_images_appended_after_tool_messages() {
        let msgs = vec![json!({
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": [
                    {"type": "text", "text": "结果1"}
                ]},
                {"type": "tool_result", "tool_use_id": "t2", "content": [
                    {"type": "text", "text": "结果2"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "BBBB"}},
                ]},
            ]
        })];
        let out = parse_anthropic_messages(&msgs, false);
        assert_eq!(out.len(), 3, "两条 tool 消息 + 一条图片 user 消息");
        // 顺序：tool 消息在前
        assert_eq!(out[0].role, Role::Tool);
        assert_eq!(out[0].tool_call_id.as_deref(), Some("t1"));
        assert_eq!(out[0].content_str(), "结果1");
        assert_eq!(out[1].role, Role::Tool);
        assert_eq!(out[1].tool_call_id.as_deref(), Some("t2"));
        assert_eq!(out[1].content_str(), "结果2");
        // 图片 user 消息在后
        assert_eq!(out[2].role, Role::User);
        let blocks = out[2]
            .content_blocks
            .as_ref()
            .expect("tool_result 数组内的图片应落成 user content_blocks");
        assert_eq!(blocks[0]["type"], "image_url");
        assert_eq!(blocks[0]["image_url"]["url"], "data:image/png;base64,BBBB");
    }

    #[test]
    fn anthropic_cache_control_forces_block_form() {
        let msgs = vec![json!({
            "role": "user",
            "content": [
                {"type": "text", "text": "缓存前缀", "cache_control": {"type": "ephemeral"}}
            ]
        })];
        let out = parse_anthropic_messages(&msgs, false);
        assert_eq!(out.len(), 1);
        let blocks = out[0]
            .content_blocks
            .as_ref()
            .expect("带 cache_control 的 text 块应走块形态");
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[0]["text"], "缓存前缀");
        assert_eq!(blocks[0]["cache_control"]["type"], "ephemeral");
        assert_eq!(out[0].content_str(), "缓存前缀");
    }

    /// 连接稳定性：Anthropic failover 循环依赖的预算语义——进入每次候选尝试前
    /// `can_attempt()` 把关，末尾 `record_attempt()` 记账，达到候选上限后必须停止。
    #[test]
    fn failover_budget_gate_stops_after_max_attempts() {
        use crate::api::failover::FailoverBudget;
        use std::time::Duration;

        let mut budget = FailoverBudget::with_limits(2, Duration::from_secs(3600));
        // 第 1 次：允许进入
        assert!(budget.can_attempt());
        budget.record_attempt();
        // 第 2 次：允许进入
        assert!(budget.can_attempt());
        budget.record_attempt();
        // 达到候选上限：循环入口的 can_attempt 必须拒绝，停止 failover
        assert!(!budget.can_attempt());
        let reason = budget.exhausted_reason();
        assert!(reason.contains("max 2"), "{reason}");
    }

    /// P3：GuardedStream 挂上 cancel 信号后，poll_next 必须立刻收尾（返回 None），
    /// 上游连接随流 drop 断开——这是 Anthropic 数据面「终止在途请求」的接线核心。
    /// 用本地最小守卫（GuardedStream 仅要求 G: Unpin，真实守卫只含 Arc）验证真实
    /// 的 Stream 实现行为，而非仅编译期接线。
    #[tokio::test]
    async fn guarded_stream_cancel_signal_ends_stream() {
        use crate::api::openai::GuardedStream;
        use crate::log::inflight::CancelSignal;
        use futures::StreamExt;

        struct NoopGuard;

        // 对照：未取消时正常消费到产物（防止「恒收尾」的假绿）
        let mut live = GuardedStream {
            inner: Box::pin(futures::stream::once(async { 1 })),
            _guard: NoopGuard,
            cancel: Some(CancelSignal::new()),
            _inflight: None,
            _usage_lease: None,
        };
        assert_eq!(live.next().await, Some(1), "未取消时必须正常下发事件");

        // 取消置位后：第一次 poll 直接返回 None，不下发任何事件
        let cancelled = CancelSignal::new();
        cancelled.cancel();
        let mut ended = GuardedStream {
            inner: Box::pin(futures::stream::once(async { 1 })),
            _guard: NoopGuard,
            cancel: Some(cancelled),
            _inflight: None,
            _usage_lease: None,
        };
        assert_eq!(
            ended.next().await,
            None,
            "cancel 置位后 GuardedStream 必须立刻收尾"
        );
    }

    /// 续写闸（/v1/messages）：预算够才允许续写，判据与 chat.rs 同一把刀。
    /// 这条钉住本入口用的是哪条闸，改判据会立刻红。
    #[test]
    fn continuation_budget_gate_matches_chat() {
        assert!(!crate::bridge::output_budget_allows_visible_text(Some(32)));
        assert!(!crate::bridge::output_budget_allows_visible_text(Some(512)));
        assert!(crate::bridge::output_budget_allows_visible_text(None));
        assert!(crate::bridge::output_budget_allows_visible_text(Some(2048)));
        // 总轮数换算与 chat 面同源（设 1 = 续一轮 = 共 2 轮）
        assert_eq!(crate::continuation::total_rounds_of(1), 2);
        assert_eq!(crate::continuation::total_rounds_of(3), 4);
    }
}
