//! 渠道对话调试（Chat Tester）链路：请求模型、三协议 payload 构造、
//! failover、流式透传与用量尾帧回写。
//!
//! 自 `legacy.rs` move-only 迁入（函数体逐字不变，仅调整可见性与 use 路径）。

use axum::{
    body::Body,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures::{stream::BoxStream, Stream, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

use crate::api::failover::FailoverBudget;
use crate::channel::{Channel, ChannelType, WebsiteDispatchProbe};

use super::super::common::{error_response, verify_user};
use super::chat_quota::{ChatQuota, ChatQuotaError, CHAT_TEST_QUOTA_PER_REQUEST};
use crate::api::openai::AppState;

/// 调试入口的选路键：与数据面同口径走**链式**全局映射（A→B→C 追到链尾）。
///
/// 单跳 `resolve` 在多跳别名下会拿中间名 B 去分类候选，与数据面不同深度。
/// 抽成纯函数便于单测；调用点只能从这里取键（防止退回单跳）。
fn debug_routing_model(mapper: &crate::model::ModelMapper, requested_model: &str) -> String {
    mapper.resolve_chain(requested_model)
}

// ============================================================
// 渠道对话调试（Chat Tester）请求模型与执行链路
// ============================================================

#[derive(Debug, Clone, Deserialize)]
pub struct ChannelChatTestRequest {
    /// 渠道 ID；Playground（不绑定渠道）传空字符串，由后端按候选链逐个尝试
    ///（priority 降序，失败切下一个直到成功）。
    #[serde(default)]
    pub channel_id: String,
    /// 协议：openai（/v1/chat/completions）或 anthropic（/v1/messages）
    #[serde(default = "default_chat_protocol")]
    pub protocol: String,
    /// 要发送的用户消息。
    /// 接受字符串或 OpenAI content blocks 数组（多模态：
    /// image_url / video_url / audio_url / text 块）。
    pub message: Value,
    /// 对话历史（role/content），用于多轮调试
    #[serde(default)]
    pub history: Vec<Value>,
    /// 目标模型（默认取渠道 models[0]；Playground 下取启用渠道首个模型）
    #[serde(default)]
    pub model: String,
    /// 是否流式返回（默认 true；流式时以 SSE 原样透传，前端解析增量）
    #[serde(default = "default_true")]
    pub stream: bool,
    /// 采样参数（缺省 = 不发送；与「游乐园」参数面板一致）
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub top_p: Option<f64>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub frequency_penalty: Option<f64>,
    #[serde(default)]
    pub presence_penalty: Option<f64>,
    /// 深度思考强度：off/low/medium/high（off/缺省 = 不发送）
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// 系统提示词。前端 `Chat.tsx` / `ChatDebugger` 早已发送该字段，但此前本结构
    /// 无此键且无 `#[serde(flatten)]`，serde 静默丢弃 ⇒ 用户配的系统提示词永远
    /// 到不了上游。此处显式收下，由 `chat_test_attempt_once` 按协议注入：
    /// OpenAI 拼到 messages 头，Anthropic 塞顶层 `system` 字段。
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// 工具 schema（OpenAI function-calling `tools` 数组）。助手聊天页按勾选
    /// 注入（对齐 A2A `streamChat` 的 `body.tools`）；调试面不传。
    /// 有值时按协议注入：OpenAI payload 顶层 `tools`，bridge 路径走
    /// `ChatFormat.tools`（原生协议渠道由各 Bridge 归一化，不另写形状）。
    #[serde(default)]
    pub tools: Option<Vec<Value>>,
    /// 工具结果续跑消息（`role:"tool"` 数组）。助手聊天页执行完确认的工具后，
    /// 把结果作为**末条**消息送上游触发续生成（对齐 A2A 的 `role:"tool"` 回灌）。
    /// 有值时不再拼 `message` 为 user 消息（工具回路的下一轮没有用户输入）。
    #[serde(default)]
    pub tool_results: Option<Vec<Value>>,
    /// 客户端自报的页面，仅接受固定标签，不参与转发或访问控制。
    #[serde(default)]
    pub chat_surface: Option<Value>,
}

fn default_chat_protocol() -> String {
    "openai".to_string()
}

/// 在 messages 头部拼一条 system 消息（OpenAI 协议用）。
///
/// 系统提示词必须排在历史与当前轮之前。`system` 为 None / 空白时原样返回
/// 一份克隆（调用方通常持有 `&[Value]`，统一返回 owned Vec 便于直接喂给
/// payload 构造）。Anthropic 协议**不要**用它 —— 那边 system 是顶层字段。
fn with_system_message(messages: &[Value], system: Option<&str>) -> Vec<Value> {
    let sys = system.map(str::trim).filter(|s| !s.is_empty());
    match sys {
        Some(text) => {
            let mut out = Vec::with_capacity(messages.len() + 1);
            out.push(serde_json::json!({ "role": "system", "content": text }));
            out.extend_from_slice(messages);
            out
        }
        None => messages.to_vec(),
    }
}

/// B-09：Anthropic 出站体的 system 注入（顶层 `system` 字段，不是 messages 头）。
///
/// 抽成纯函数供单测钉住「三路出站 payload 真含 system」；空/空白视为未设置。
fn apply_anthropic_system(mut payload: Value, system: Option<&str>) -> Value {
    if let Some(text) = system.map(str::trim).filter(|s| !s.is_empty()) {
        payload["system"] = Value::String(text.to_string());
    }
    payload
}

/// 网页聊天 / 心动梦境命中的破甲治理面。
///
/// 标题总结、反推角色卡、`ChatDebugger` 也走 `/api/channels/chat_test`，但
/// 它们要么不是聊天面（无 `chat_surface`），要么是裸调试面，不能被破甲控制台
/// 改写，否则会把标题/角色卡生成和渠道调试结果一起带偏。
fn chat_test_policy_surface(surface: Option<&crate::log::ChatLogSurface>) -> bool {
    matches!(
        surface,
        Some(crate::log::ChatLogSurface::WebChat | crate::log::ChatLogSurface::Dreamland)
    )
}

/// 破甲控制台权限：管理员默认拥有；普通用户按所属分组的 `purge_enabled`。
fn purge_permitted(is_admin: bool, group_purge_enabled: bool) -> bool {
    is_admin || group_purge_enabled
}

/// 网关/破甲治理后的 `ChatMessage` 再序列化成 OpenAI wire。
///
/// 保留多模态 `content_blocks` 与 `tool_calls` / `tool_call_id` / `name`，
/// 避免治理后把图片、视频块和工具消息历史丢掉。
fn chat_messages_to_values(messages: &[crate::bridge::ChatMessage]) -> Vec<Value> {
    use crate::bridge::Role;
    messages
        .iter()
        .map(|m| {
            let role = match m.role {
                Role::System => "system",
                Role::User => "user",
                Role::Assistant => "assistant",
                Role::Tool => "tool",
            };
            let mut obj = serde_json::Map::new();
            obj.insert("role".to_string(), Value::String(role.to_string()));
            obj.insert(
                "content".to_string(),
                match (&m.content_blocks, &m.content) {
                    (Some(blocks), _) => Value::Array(blocks.clone()),
                    (None, Some(text)) => Value::String(text.clone()),
                    (None, None) => Value::Null,
                },
            );
            if let Some(name) = &m.name {
                obj.insert("name".to_string(), Value::String(name.clone()));
            }
            if let Some(tool_call_id) = &m.tool_call_id {
                obj.insert(
                    "tool_call_id".to_string(),
                    Value::String(tool_call_id.clone()),
                );
            }
            if let Some(tool_calls) = &m.tool_calls {
                obj.insert(
                    "tool_calls".to_string(),
                    Value::Array(
                        tool_calls
                            .iter()
                            .map(|call| {
                                serde_json::json!({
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
            if let Some(reasoning) = &m.reasoning {
                obj.insert(
                    "reasoning_content".to_string(),
                    Value::String(reasoning.clone()),
                );
            }
            Value::Object(obj)
        })
        .collect()
}

/// chat_test 的提示词治理结果（消息、Anthropic system 字段、命中明细）。
struct ChatTestPolicy {
    messages: Vec<Value>,
    system_prompt: Option<String>,
    applied: crate::purge::Applied,
}

/// 从 wire content 抽纯文本（Anthropic 顶层 system 只接受文本）。
fn wire_content_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    block.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// 对 chat_test 的消息套用与数据面 `/v1/chat/completions` 相同的提示词链路：
/// `prompt::apply_prompt_for` → `purge::apply_request`。
///
/// Anthropic 协议的 system 必须留在顶层 `system` 字段（消息数组里不能有
/// role=system），治理后把 system 消息抽回 `system_prompt` 并从消息里剥掉；
/// 其余协议保留 system 消息并把 `system_prompt` 置空，避免 attempt 内重复注入。
#[allow(clippy::too_many_arguments)]
fn apply_chat_test_policy(
    history: &[Value],
    message: &Value,
    tool_results: Option<&[Value]>,
    system_prompt: Option<&str>,
    model: &str,
    is_anthropic: bool,
    gateway: &crate::prompt::GatewayPrompt,
    purge_cfg: &crate::purge::PurgeSettings,
) -> ChatTestPolicy {
    let mut wire: Vec<Value> = Vec::with_capacity(history.len() + 2);
    if let Some(prompt) = system_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        wire.push(serde_json::json!({ "role": "system", "content": prompt }));
    }
    wire.extend_from_slice(history);
    // 工具回路续跑：末条是 tool 结果（没有用户消息）；否则按原样拼当前用户消息。
    match tool_results {
        Some(results) if !results.is_empty() => wire.extend_from_slice(results),
        _ => wire.push(serde_json::json!({ "role": "user", "content": message.clone() })),
    }

    let mut parsed = crate::api::openai::parse_messages_with_dev(
        Some(&Value::Array(wire)),
        gateway.developer_role_compat,
    )
    .unwrap_or_default();

    if let Some(injected) = crate::prompt::apply_prompt_for(model, &parsed, gateway) {
        parsed = injected;
    }
    let applied = crate::purge::apply_request(&mut parsed, purge_cfg, model);

    let values = chat_messages_to_values(&parsed);
    if is_anthropic {
        let mut system_parts = Vec::new();
        let mut rest = Vec::with_capacity(values.len());
        for value in values {
            if value.get("role").and_then(Value::as_str) == Some("system") {
                let text = value
                    .get("content")
                    .map(wire_content_text)
                    .unwrap_or_default();
                if !text.trim().is_empty() {
                    system_parts.push(text);
                }
            } else {
                rest.push(value);
            }
        }
        let next_system = if system_parts.is_empty() {
            None
        } else {
            Some(system_parts.join("\n\n"))
        };
        ChatTestPolicy {
            messages: rest,
            system_prompt: next_system,
            applied,
        }
    } else {
        ChatTestPolicy {
            messages: values,
            system_prompt: None,
            applied,
        }
    }
}

/// B-09：原生 bridge 的入参消息形状（role/content 归一化）。
///
/// 抽出来供单测断言「system 消息经 parse_messages 后首条是 Role::System」，
/// 避免测试复刻与真实路径漂移。
fn bridge_messages_from_values(messages: &[Value]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            serde_json::json!({
                "role": m.get("role").and_then(|r| r.as_str()).unwrap_or("user"),
                "content": m.get("content").cloned().unwrap_or(Value::String(String::new())),
            })
        })
        .collect()
}

/// B-03：普通用户分组白名单闸（纯函数，供单测钉住「空 model 不再绕过」）。
///
/// 返回 `Err((状态码, 中文消息))` 表示拒绝。管理员由调用方在外部豁免（不进此函数）。
/// - 空 model → 400（无法确定目标模型）；
/// - 不在分组白名单 → 403。
///
/// 未定价模型的 403 需要 `AppState`（`ensure_model_priced`），留在 handler 内。
fn group_model_gate(
    model: &str,
    allows_model: impl FnOnce(&str) -> bool,
) -> Result<(), (StatusCode, String)> {
    if model.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "无法确定目标模型：请指定 model，或为渠道配置模型清单".to_string(),
        ));
    }
    if !allows_model(model) {
        return Err((
            StatusCode::FORBIDDEN,
            format!("模型 '{model}' 不在当前分组允许范围内"),
        ));
    }
    Ok(())
}

/// A completed stream without meaningful output is not billable. An upstream
/// error remains non-billable; disconnect after meaningful output retains the
/// existing charge policy for an already delivered portion.
fn stream_guard_outcome(
    completed: bool,
    errored: bool,
    produced: bool,
) -> (u16, bool, Option<&'static str>) {
    if errored {
        (502, false, Some("upstream stream error"))
    } else if produced {
        (200, true, None)
    } else if completed {
        (200, false, None)
    } else {
        (499, false, Some("client closed before first event"))
    }
}

fn nonempty_output(text: Option<&str>) -> bool {
    text.is_some_and(|text| !text.trim().is_empty())
}

fn has_tool_output(calls: Option<&Value>) -> bool {
    calls.and_then(Value::as_array).is_some_and(|calls| {
        calls.iter().any(|call| {
            nonempty_output(call.pointer("/function/name").and_then(Value::as_str))
                || nonempty_output(call.pointer("/function/arguments").and_then(Value::as_str))
                // Explicit Anthropic non-stream normalizes tool_use to name/input.
                || nonempty_output(call.get("name").and_then(Value::as_str))
        })
    })
}

fn passthrough_output(frame: &Value) -> bool {
    let delta = frame.pointer("/choices/0/delta").unwrap_or(&Value::Null);
    ["content", "reasoning_content", "reasoning"]
        .into_iter()
        .any(|key| nonempty_output(delta.get(key).and_then(Value::as_str)))
        || nonempty_output(frame.pointer("/delta/text").and_then(Value::as_str))
        || has_tool_output(delta.get("tool_calls"))
}

///
/// - 请求是 openai 协议、但渠道是 Anthropic/Gemini/Zai 原生协议：走该渠道的
///   原生 Bridge，出站原生端点、回前端 OpenAI chunk（聊天页恒 openai，靠这条
///   兜底才能用只挂在原生渠道上的模型）。
/// - 显式 `protocol:"anthropic"`：保持原样透传，不改变协议语义。
fn should_use_channel_bridge(channel_type: ChannelType, is_anthropic: bool) -> bool {
    let native_protocol_channel = matches!(
        channel_type,
        ChannelType::Anthropic | ChannelType::Gemini | ChannelType::Zai
    );
    !is_anthropic && native_protocol_channel
}

/// B-06（非流式）：把 Anthropic `/v1/messages` 非流式响应归一化为 OpenAI 友好形状。
///
/// 聊天页恒流式（走上面的流归一化器）；此函数供 chat_test 显式 `protocol:anthropic`
/// 的**非流式**调试路径使用，把 text/thinking/tool_use/usage 全部摊平成前端能直接
/// 展示的字段（usage 同时保留原始 input/output_tokens，另补 prompt/completion/total）。
fn normalize_anthropic_response(json: &Value) -> Value {
    let blocks = json
        .get("content")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    for b in &blocks {
        match b.get("type").and_then(|t| t.as_str()) {
            Some("text") => {
                if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                    content.push_str(t);
                }
            }
            Some("thinking") => {
                if let Some(t) = b.get("thinking").and_then(|t| t.as_str()) {
                    reasoning.push_str(t);
                }
            }
            Some("tool_use") => {
                tool_calls.push(serde_json::json!({
                    "id": b.get("id"),
                    "type": "function",
                    "function": {
                        "name": b.get("name"),
                        "arguments": b.get("input").map(|i| i.to_string()).unwrap_or_else(|| "{}".to_string()),
                    },
                }));
            }
            _ => {}
        }
    }
    let mut usage = json.get("usage").cloned().unwrap_or(Value::Null);
    if let (Some(u), Some(inp), Some(out)) = (
        usage.as_object_mut(),
        json.pointer("/usage/input_tokens").and_then(|v| v.as_u64()),
        json.pointer("/usage/output_tokens")
            .and_then(|v| v.as_u64()),
    ) {
        u.insert("prompt_tokens".to_string(), serde_json::json!(inp));
        u.insert("completion_tokens".to_string(), serde_json::json!(out));
        u.insert("total_tokens".to_string(), serde_json::json!(inp + out));
    }
    let mut data = serde_json::json!({
        "content": content,
        "model": json.get("model"),
        "usage": usage,
    });
    if !reasoning.is_empty() {
        data["reasoning"] = Value::String(reasoning);
    }
    if !tool_calls.is_empty() {
        data["tool_calls"] = Value::Array(tool_calls);
    }
    data
}

fn default_true() -> bool {
    true
}

/// 归一化思考强度：off/空/未知 → None；low/medium/high 原样。
fn reasoning_effort_level(raw: &Option<String>) -> Option<&'static str> {
    match raw
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("low") => Some("low"),
        Some("medium") => Some("medium"),
        Some("high") => Some("high"),
        _ => None,
    }
}

const ASTRA_ID: &str = "gpt-6.3-astra";
const CHAT_REASONING_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Only publish the site's explicit declaration; catalog inference is not proof
/// that this gateway route supports the option.
pub(super) fn declared_chat_reasoning_levels(
    model: &str,
    levels: &[String],
    sources: &Value,
) -> Vec<&'static str> {
    if sources["reasoning_levels"].as_str() != Some("user") {
        return Vec::new();
    }
    CHAT_REASONING_LEVELS
        .into_iter()
        .filter(|level| {
            (model == ASTRA_ID || !matches!(*level, "xhigh" | "max"))
                && levels.iter().any(|value| value.as_str() == *level)
        })
        .collect()
}

fn openai_chat_reasoning_effort(
    raw: &Option<String>,
    requested_model: &str,
    upstream_model: &str,
    declared: &[&str],
) -> Option<&'static str> {
    if requested_model == ASTRA_ID && upstream_model == ASTRA_ID {
        match raw.as_deref() {
            Some("xhigh") if declared.contains(&"xhigh") => return Some("xhigh"),
            Some("max") if declared.contains(&"max") => return Some("max"),
            _ => {}
        }
    }
    reasoning_effort_level(raw)
}

/// OpenAI 协议 chat_test 出站请求体（抽纯函数供单测钉住注入行为）。
///
/// #21/F1：流式必须带 `stream_options.include_usage=true`——OpenAI 兼容
/// 上游只在收到该字段时才发 usage 终帧，透传链路此前恒缺，导致前端
/// extractUsage 拿不到数字、记账只能用文本估算兜底。注入先例背书：
/// 数据面 chat.rs 对客户端 stream_options 原样并入、
/// bridge/session/codearts.rs 无条件注入长期在跑未见 400 事故；
/// 个别不识别的老上游（老 vLLM/自建网关）由调用侧 400 兜底单次重试。
#[allow(clippy::too_many_arguments)] // 参数即请求体字段，平铺比再包一层结构体直白
fn build_openai_chat_test_payload(
    upstream: &str,
    messages: Vec<Value>,
    stream: bool,
    temperature: Option<f64>,
    top_p: Option<f64>,
    max_tokens: Option<u32>,
    frequency_penalty: Option<f64>,
    presence_penalty: Option<f64>,
    reasoning: Option<&'static str>,
    tools: Option<&[Value]>,
) -> Value {
    let mut payload = serde_json::json!({
        "model": upstream,
        "messages": messages,
        "stream": stream,
    });
    // 工具 schema（助手聊天页按勾选注入；空清单不发，保持与改造前一致的纯聊天）
    if let Some(list) = tools.filter(|list| !list.is_empty()) {
        payload["tools"] = Value::Array(list.to_vec());
    }
    // 采样参数（原本前端发了但后端未落地，导致参数面板形同虚设）
    if let Some(v) = temperature {
        payload["temperature"] = serde_json::json!(v);
    }
    if let Some(v) = top_p {
        payload["top_p"] = serde_json::json!(v);
    }
    if let Some(v) = max_tokens {
        payload["max_tokens"] = serde_json::json!(v);
    }
    if let Some(v) = frequency_penalty {
        payload["frequency_penalty"] = serde_json::json!(v);
    }
    if let Some(v) = presence_penalty {
        payload["presence_penalty"] = serde_json::json!(v);
    }
    // 深度思考：OpenAI 兼容上游统一用 reasoning_effort
    if let Some(effort) = reasoning {
        payload["reasoning_effort"] = serde_json::json!(effort);
    }
    if stream {
        payload["stream_options"] = serde_json::json!({ "include_usage": true });
    }
    payload
}

// ── chat_test 的候选 failover（与数据面 B06 同一判据）────────────────────
//
// 改造前：按 priority 只挑**一个**渠道，失败即把错误原样回给用户 —— 同一个上游
// 故障，`/v1/chat/completions` 会切到下一个候选成功，AI 运维页直接报错。
// 现在：候选全量、priority 降序（同优先级保持渠道表顺序，不引入随机）逐个尝试，
// 失败切下一个直到成功；全败时把「试过哪些渠道、各自什么错」聚合成一条错误给
// 前端，逐次明细同时落进请求日志（`attempt_details`），调试面能看到完整链路。
//
// 复用的数据面判据（不写第二份）：
// - 换不换渠道：[`crate::api::openai::resolve::is_retryable_bridge_error`]
//   —— 裸 reqwest 的 HTTP 状态/传输/解码失败先映射成 `BridgeError` 再问它；
// - 冷却/断路器：只读判定（`is_in_cooldown` / `get_state`），不抢半开租约、
//   不改渠道健康状态（一次调试探针不该改写生产选路）；
// - 尝试明细：字段与 `crate::log::AttemptDetail` 同口径。

/// 单次尝试的失败摘要上限（与数据面 `AttemptDetail.error` 的 300 字符口径一致）。
const CHAT_TEST_ATTEMPT_ERROR_CHARS: usize = 300;
/// 聚合错误里每条渠道错误的展示上限（一条错误要能在一屏里读完）。
const CHAT_TEST_AGGREGATE_ERROR_CHARS: usize = 200;

/// 截断到 `max` 个字符（按字符不按字节，避免切碎 UTF-8）。
fn truncate_chars(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// 一次 chat_test 尝试的失败。
///
/// 普通渠道与只处理本次失败的渠道共用数据面错误判定。
struct ChatTestAttemptError {
    /// 上游 HTTP 状态（`None` = 传输层失败/无状态码）
    status: Option<u16>,
    /// 回给前端与日志的错误摘要
    message: String,
    retryable: bool,
    request_only_stops_failover: bool,
    in_place_delay: Option<std::time::Duration>,
}

impl ChatTestAttemptError {
    #[cfg(test)]
    fn from_http_status(status: u16, message: String) -> Self {
        Self::from_http_rejection(status, message, None)
    }

    fn from_http_rejection(
        status: u16,
        message: String,
        retry_after: Option<std::time::Duration>,
    ) -> Self {
        let probe = crate::bridge::BridgeError::upstream_status_with_retry_after(
            status,
            message.clone(),
            retry_after,
        );
        Self::classify(Some(status), &probe, message)
    }

    fn from_send_error(error: &reqwest::Error) -> Self {
        Self::classify(
            None,
            &crate::bridge::transport_error(error),
            format!("Request failed: {error}"),
        )
    }

    fn from_transport(message: String) -> Self {
        let probe = crate::bridge::BridgeError::Transport(message.clone());
        Self::classify(None, &probe, message)
    }

    fn from_decode(message: String) -> Self {
        let probe = crate::bridge::BridgeError::UpstreamDecode(message.clone());
        Self::classify(None, &probe, message)
    }

    fn from_bridge(error: &crate::bridge::BridgeError, message: String) -> Self {
        Self::classify(Some(error.http_status()), error, message)
    }

    fn classify(status: Option<u16>, error: &crate::bridge::BridgeError, message: String) -> Self {
        Self {
            status,
            message: truncate_chars(message, CHAT_TEST_ATTEMPT_ERROR_CHARS),
            retryable: crate::api::openai::resolve::is_retryable_bridge_error(error),
            request_only_stops_failover: crate::api::openai::request_only_stops_failover(error),
            in_place_delay: crate::api::openai::in_place_retry_delay(error, true),
        }
    }

    fn allows_next_channel(&self, request_only: bool) -> bool {
        self.retryable && !(request_only && self.request_only_stops_failover)
    }
}

/// chat_test 的调度留痕（与数据面 `RequestLog` 同字段，AI 运维调试面据此看链路）。
#[derive(Clone)]
struct ChatTestTrace {
    request_id: Option<String>,
    fast_startup_allowed: bool,
    quota: Option<std::sync::Arc<ChatQuota>>,
    chat_surface: Option<crate::log::ChatLogSurface>,
    /// 破甲控制台是否参与本次请求、是否命中（日志与数据面同字段）。
    purge_applied: bool,
    purge_evaluated: Option<bool>,
    purge_preset_id: Option<String>,
    purge_match_kind: Option<String>,
    purge_structured_appended: Option<bool>,
    /// 候选渠道 id（按尝试顺序）
    candidate_channels: Vec<String>,
    /// 被跳过的渠道及原因（冷却/断路器/限速）
    filtered_channels: Vec<crate::log::FilteredChannel>,
    /// 逐次尝试明细（成功轮也占一条）
    attempt_details: Vec<crate::log::AttemptDetail>,
    /// 实际服务的那一个渠道
    selected_channel: Option<String>,
}

impl Default for ChatTestTrace {
    fn default() -> Self {
        Self {
            request_id: None,
            fast_startup_allowed: false,
            quota: None,
            chat_surface: None,
            purge_applied: false,
            purge_evaluated: Some(false),
            purge_preset_id: None,
            purge_match_kind: None,
            purge_structured_appended: None,
            candidate_channels: Vec::new(),
            filtered_channels: Vec::new(),
            attempt_details: Vec::new(),
            selected_channel: None,
        }
    }
}

impl ChatTestTrace {
    fn finish_quota(&self, billable: bool) -> Option<i64> {
        match &self.quota {
            Some(quota) => quota.finish(billable),
            None if !billable => Some(0),
            None => None,
        }
    }

    /// 真实上游调用次数（含重试；为空时按 1 计——与改造前的固定值同口径）。
    fn attempts(&self) -> u32 {
        std::cmp::max(1, self.attempt_details.len() as u32)
    }

    /// 派生「含本轮成功轮」的快照：给流式守卫/非流式落账用。
    fn with_success(&self, detail: &crate::log::AttemptDetail, channel_id: &str) -> Self {
        let mut next = self.clone();
        next.selected_channel = Some(channel_id.to_string());
        next.attempt_details.push(detail.clone());
        next
    }
}

/// 一次尝试的上下文（渠道相关的派生量在进入尝试前就定好，明细与落账都用它）。
#[derive(Clone)]
struct ChatTestAttemptContext {
    /// 本次尝试的序号（1 起）
    index: u32,
    /// 请求口径的模型名（记账/回显用，跨渠道不变）
    model: String,
    /// 本轮渠道映射后的上游真实模型名（每轮按该轮渠道重算）
    upstream: String,
    /// 本轮开始时刻（unix 秒）
    started_at: i64,
    /// 渠道供应商标识（`AttemptDetail.provider`）
    provider: String,
    /// 明细提示（全部渠道都在冷却时的「最后手段」标记）
    notice: Option<String>,
    /// 之前各轮明细 + 候选/过滤快照（成功轮落账与流式守卫要用完整链路）
    trace: ChatTestTrace,
    dispatch_probe: Option<Arc<WebsiteDispatchProbe>>,
}

impl ChatTestAttemptContext {
    /// 构造一条 `AttemptDetail`（成功轮 `error=None`）。
    fn detail(
        &self,
        channel: &Channel,
        status: Option<u16>,
        error: Option<String>,
        finished_at: Option<i64>,
    ) -> crate::log::AttemptDetail {
        crate::log::AttemptDetail {
            response_at: None,
            index: self.index,
            channel_id: channel.id.clone(),
            channel_name: channel.name.clone(),
            provider: self.provider.clone(),
            account: String::new(),
            model: self.upstream.clone(),
            sticky_hit: false,
            started_at: self.started_at,
            finished_at,
            status,
            error,
            notice: self.notice.clone(),
        }
    }
}

/// 非流式成功轮待落的账（链路完整后由调用方写一条请求日志）。
struct ChatTestSuccessLog {
    channel_id: String,
    channel_name: String,
    model: String,
    usage_json: Value,
    billable: bool,
    accumulated_text: Option<String>,
    request_body: Value,
    upstream_url: String,
}

/// 一次成功的尝试。
struct ChatTestSuccess {
    /// 可直接回给前端的响应（流式轮已包好保活与记账守卫）
    response: Response,
    /// 本轮成功明细（调用方并入链路）
    detail: crate::log::AttemptDetail,
    /// 非流式轮：待写日志；流式轮为 `None`（守卫在流结束时落账）
    log: Option<ChatTestSuccessLog>,
}

/// failover 的最终结论。
struct ChatTestFailover {
    /// 成功的尝试（`None` = 全败）
    success: Option<ChatTestSuccess>,
    /// 完整尝试链（成功时含成功轮）
    trace: ChatTestTrace,
    /// 全败时的聚合错误文案
    error: Option<String>,
}

/// 注入式尝试的 future（`'static`：调用方把需要的状态克隆进去）。
#[allow(clippy::type_complexity)] // 别名就是为了把这一长串收成一处
type ChatTestAttemptFut = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<ChatTestSuccess, ChatTestAttemptError>> + Send>,
>;

/// 把一次尝试的 future 装箱成 [`ChatTestAttemptFut`]。
///
/// 独立成函数而不是在闭包里 `let fut: ChatTestAttemptFut = Box::pin(…); fut`：
/// 后者正好是 `clippy::let_and_return`（本仓 CI 用 `-D warnings`，那条会直接判红）。
fn boxed_attempt<F>(fut: F) -> ChatTestAttemptFut
where
    F: std::future::Future<Output = Result<ChatTestSuccess, ChatTestAttemptError>> + Send + 'static,
{
    Box::pin(fut)
}

/// 逐候选尝试，直到成功 —— failover 的驱动（尝试本体由 `attempt` 注入，便于单测）。
///
/// 普通渠道失败就切换。显式保护的单 Key 渠道最多在原地重试一次，
/// 只在上游明确拒绝受理时重试；每次派发都经过相同的路由和请求预算。
///
/// 自动请求使用共享预算；显式固定渠道诊断保留原有行为。
#[allow(clippy::too_many_arguments)]
async fn chat_test_failover<A>(
    candidates: Vec<(Channel, Option<String>)>,
    model: &str,
    // P2：上游真名解析与数据面同一把刀（`resolve_upstream_model`：渠道级映射
    // > 全局映射 > 原名）；由调用方注入以便单测不依赖全局 ModelMapper。
    upstream_of: impl Fn(&Channel, &str) -> String,
    trace: ChatTestTrace,
    mut budget: Option<(FailoverBudget, std::time::Duration)>,
    provider_of: impl Fn(&str) -> Option<String>,
    refresh: impl Fn(Channel) -> Result<Channel, &'static str>,
    claim: impl Fn(&Channel) -> Result<Option<Arc<WebsiteDispatchProbe>>, &'static str>,
    mut attempt: A,
) -> ChatTestFailover
where
    A: FnMut(Channel, ChatTestAttemptContext) -> ChatTestAttemptFut,
{
    let mut chain = trace;
    let mut last_error: Option<String> = None;
    let mut exhausted_reason = None;
    let mut pending: std::collections::VecDeque<_> = candidates
        .into_iter()
        .map(|(channel, notice)| (channel, notice, false))
        .collect();
    while let Some((ch, notice, in_place_retry)) = pending.pop_front() {
        if let Some((budget, _)) = &budget {
            if !budget.can_attempt() {
                exhausted_reason = Some(budget.exhausted_reason());
                break;
            }
        }
        let channel_id = ch.id.clone();
        let ch = match refresh(ch) {
            Ok(current) => current,
            Err(reason) => {
                chain.filtered_channels.push(crate::log::FilteredChannel {
                    channel_id,
                    reason: reason.into(),
                });
                last_error.get_or_insert_with(|| "No eligible channel is available".into());
                if in_place_retry {
                    break;
                }
                continue;
            }
        };
        let dispatch_probe = match claim(&ch) {
            Ok(probe) => probe,
            Err(reason) => {
                chain.filtered_channels.push(crate::log::FilteredChannel {
                    channel_id: ch.id.clone(),
                    reason: reason.into(),
                });
                last_error.get_or_insert_with(|| "No eligible channel is available".into());
                if in_place_retry {
                    break;
                }
                continue;
            }
        };
        let index = (chain.attempt_details.len() + 1) as u32;
        // 渠道级模型映射：每轮按该轮渠道重算（不跨模型——候选都声明了同一个模型，
        // 只有上游真名可能不同）
        let upstream = upstream_of(&ch, model);
        let ctx = ChatTestAttemptContext {
            index,
            model: model.to_string(),
            upstream,
            started_at: chrono::Utc::now().timestamp(),
            provider: provider_of(&ch.id).unwrap_or_default(),
            notice,
            trace: chain.clone(),
            dispatch_probe,
        };
        // 失败轮明细复用同一上下文（尝试内部只负责状态位）
        let detail_ctx = ctx.clone();
        let result = if let Some((budget, window)) = &mut budget {
            if !budget.try_start_candidate() {
                exhausted_reason =
                    Some("gateway retry capacity or request budget exhausted".into());
                break;
            }
            let fast = budget.fast_window(Some(&ch.id), model, *window, || {
                chain.fast_startup_allowed
                    && !ch.request_only_failures()
                    && pending.iter().any(|(backup, _, _)| backup.id != ch.id)
            });
            match budget
                .run_stream_candidate(*window, fast, attempt(ch.clone(), ctx))
                .await
            {
                Ok(result) => result,
                Err(deadline) => {
                    if deadline.request_budget_exhausted {
                        exhausted_reason = Some(budget.exhausted_reason());
                    }
                    let error = deadline.into_bridge_error();
                    Err(ChatTestAttemptError::from_bridge(&error, error.to_string()))
                }
            }
        } else {
            attempt(ch.clone(), ctx).await
        };
        match result {
            Ok(success) => {
                chain.selected_channel = Some(ch.id.clone());
                chain.attempt_details.push(success.detail.clone());
                return ChatTestFailover {
                    success: Some(success),
                    trace: chain,
                    error: None,
                };
            }
            Err(err) => {
                let finished_at = chrono::Utc::now().timestamp();
                let detail = detail_ctx.detail(
                    &ch,
                    err.status,
                    Some(err.message.clone()),
                    Some(finished_at),
                );
                chain.attempt_details.push(detail);
                let request_only = budget.is_some() && ch.request_only_failures();
                let retryable = err.allows_next_channel(request_only);
                last_error = Some(err.message);
                let retry_delay = err.in_place_delay.filter(|delay| {
                    !in_place_retry
                        && ch.retries_in_place()
                        && budget.as_ref().is_some_and(|(budget, _)| {
                            budget.can_attempt() && budget.remaining() > *delay
                        })
                });
                if let Some(delay) = retry_delay {
                    tokio::time::sleep(delay).await;
                    // Do not switch providers after an explicitly pinned attempt,
                    // even if the route disappears during the wait.
                    pending.clear();
                    pending.push_front((ch, None, true));
                    continue;
                }
                if !retryable {
                    break;
                }
            }
        }
    }
    let mut error = chat_test_aggregate_error(&chain.attempt_details, last_error);
    if let Some(reason) = exhausted_reason {
        error = format!("网站聊天尝试预算耗尽：{error}（{reason}）");
    }
    ChatTestFailover {
        success: None,
        trace: chain,
        error: Some(error),
    }
}

/// 全败时的聚合错误文案：**试过哪些渠道、各自什么错**。
///
/// 单渠道（指定 `channel_id`、或模型只被一个渠道声明）时与改造前逐字相同
/// （直接回那一条上游错误）；多渠道时逐条列出，便于用户判断该找哪一家。
fn chat_test_aggregate_error(
    attempts: &[crate::log::AttemptDetail],
    last_error: Option<String>,
) -> String {
    if attempts.is_empty() {
        return last_error.unwrap_or_else(|| "所有候选渠道均失败".to_string());
    }
    if attempts.len() == 1 {
        return attempts[0]
            .error
            .clone()
            .unwrap_or_else(|| last_error.unwrap_or_else(|| "所有候选渠道均失败".to_string()));
    }
    let mut out = format!("所有 {} 个候选渠道均失败：", attempts.len());
    for (i, a) in attempts.iter().enumerate() {
        if i > 0 {
            out.push('；');
        }
        out.push_str(&format!(
            "{}. {}（{}）→ {}",
            i + 1,
            a.channel_name,
            a.channel_id,
            truncate_chars(
                a.error.clone().unwrap_or_default(),
                CHAT_TEST_AGGREGATE_ERROR_CHARS
            )
        ));
    }
    out
}

/// Hold dispatch leases for the stream lifetime without letting a late drop
/// clear an unrelated replacement lease.
fn hold_website_probe<S: Stream>(
    stream: S,
    probe: Option<Arc<WebsiteDispatchProbe>>,
) -> impl Stream<Item = S::Item> {
    stream.inspect(move |_| {
        let _probe = &probe;
    })
}

/// Buffer framing metadata only while selection is in progress; replay it
/// unchanged on success. No response or billable guard exists to drop on a
/// timeout here, so the next candidate cannot duplicate visible output.
async fn preflight_chat_stream<T, E>(
    mut stream: BoxStream<'static, Result<T, E>>,
    mut usable: impl FnMut(&T) -> Result<bool, ChatTestAttemptError>,
) -> Result<BoxStream<'static, Result<T, E>>, ChatTestAttemptError>
where
    T: Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    const MAX_PREFIX_CHUNKS: usize = 128;
    let mut prefix = Vec::new();
    while let Some(item) = stream.next().await {
        let chunk =
            item.map_err(|error| ChatTestAttemptError::from_transport(error.to_string()))?;
        let ready = usable(&chunk)?;
        prefix.push(Ok(chunk));
        if ready {
            return Ok(futures::stream::iter(prefix).chain(stream).boxed());
        }
        if prefix.len() >= MAX_PREFIX_CHUNKS {
            return Err(ChatTestAttemptError::from_decode(
                "等待首个有效 SSE 事件时帧数超限".into(),
            ));
        }
    }
    Err(ChatTestAttemptError::from_decode(
        "上游 SSE 在首个有效事件前结束".into(),
    ))
}

fn chat_sse_has_output(frame: &Value) -> bool {
    let choices = frame.get("choices").and_then(Value::as_array);
    frame.get("usage").is_some_and(Value::is_object)
        || choices.is_some_and(|choices| {
            choices.iter().any(|choice| {
                let terminal = choice.get("finish_reason").is_some_and(|r| !r.is_null());
                terminal
                    || choice.get("delta").is_some_and(|delta| {
                        let text = ["content", "reasoning_content", "reasoning", "refusal"];
                        text.into_iter().any(|key| {
                            delta
                                .get(key)
                                .and_then(Value::as_str)
                                .is_some_and(|text| !text.is_empty())
                        }) || delta
                            .get("tool_calls")
                            .and_then(Value::as_array)
                            .is_some_and(|calls| !calls.is_empty())
                            || delta.get("function_call").is_some_and(Value::is_object)
                    })
            })
        })
}

async fn preflight_chat_sse<E>(
    stream: BoxStream<'static, Result<bytes::Bytes, E>>,
) -> Result<BoxStream<'static, Result<bytes::Bytes, E>>, ChatTestAttemptError>
where
    E: std::fmt::Display + Send + 'static,
{
    let mut decoder = crate::sse::SseDecoder::new();
    let mut prefix_bytes = 0usize;
    preflight_chat_stream(stream, |bytes| {
        prefix_bytes = prefix_bytes.saturating_add(bytes.len());
        if prefix_bytes > crate::sse::MAX_EVENT_BYTES {
            return Err(ChatTestAttemptError::from_decode(
                "等待首个有效 SSE 事件时字节数超限".into(),
            ));
        }
        for event in decoder.feed(bytes.as_ref()) {
            match event {
                crate::sse::SseEvent::Data(data) => {
                    if let Ok(frame) = serde_json::from_str::<Value>(&data) {
                        if frame.get("error").is_some_and(|error| !error.is_null()) {
                            return Err(ChatTestAttemptError::from_decode(
                                "上游 SSE 在有效输出前返回错误".into(),
                            ));
                        }
                        if chat_sse_has_output(&frame) {
                            return Ok(true);
                        }
                    }
                }
                crate::sse::SseEvent::Done => {
                    return Err(ChatTestAttemptError::from_decode(
                        "上游 SSE 在首个有效事件前结束".into(),
                    ));
                }
                crate::sse::SseEvent::Error(error) => {
                    return Err(ChatTestAttemptError::from_decode(error));
                }
            }
        }
        Ok(false)
    })
    .await
}

/// 单渠道尝试（原 handler 的协议分支逐字搬入，失败改成返回 `Err`）。
///
/// 三种链路各自把失败映射成 [`ChatTestAttemptError`]：
/// - 原生协议渠道（Bridge 归一化）：原生 `BridgeError`；
/// - OpenAI 透传：状态码/传输/解码三类失败；
/// - Anthropic 透传：同上。
///
/// 流式轮在这里就把保活与记账守卫包好（守卫持有截至本轮的完整尝试链），
/// 因此流式只在「建流」阶段可切渠道 —— 已开始推流后字节已发给前端，无法回滚
/// （与数据面一致：数据面也只 failover 到建立流为止）。
#[allow(clippy::too_many_arguments)]
async fn chat_test_attempt_once(
    state: AppState,
    user: crate::user::User,
    body: ChannelChatTestRequest,
    messages: Vec<Value>,
    client: reqwest::Client,
    ch: Channel,
    ctx: ChatTestAttemptContext,
    request_start: std::time::Instant,
) -> Result<ChatTestSuccess, ChatTestAttemptError> {
    let model = ctx.model.clone();
    let stream = body.stream;
    let automatic = body.channel_id.trim().is_empty();
    let protocol = body.protocol.to_lowercase();
    let is_anthropic = protocol == "anthropic";

    // B-01：聊天页请求体 `protocol` 恒为 `openai`（`Chat.tsx` 硬编码），而此前
    // 后端只按「请求里的 protocol」选协议、完全无视 `ch.channel_type`。于是命中
    // Anthropic/Gemini/Zai 原生渠道时，会把 OpenAI 请求发到 `{base}/chat/completions`
    //（原生上游没有该端点）→ 必失败。这里改为：**请求仍是 openai 协议、但渠道是
    // 原生协议**时，走渠道自己的 Bridge 归一化，出站用各家的
    // 原生端点，返回给前端的仍是 OpenAI chunk 方言（前端零改动）。
    //
    // 显式 `protocol:"anthropic"`（ChatDebugger 选 anthropic 调试）保持原样透传，
    // 不改其协议语义。
    let use_bridge = should_use_channel_bridge(ch.channel_type, is_anthropic);

    // 系统提示词：OpenAI 拼到 messages 头；Anthropic 走顶层 `system`。
    // 空/空白视为未设置（不注入空 system，避免部分上游把空 system 当异常）。
    let system_prompt: Option<String> = body
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // OpenAI 用的 messages（含 system 头）；Anthropic 分支改用原始 messages
    // + 顶层 system 字段，故此处只在非 Anthropic 时生效。
    let messages_with_system: Vec<Value> = if is_anthropic {
        messages.clone()
    } else {
        with_system_message(&messages, system_prompt.as_deref())
    };

    let Some(api_key) = chat_attempt_key(&ch, !body.channel_id.trim().is_empty()) else {
        return Err(ChatTestAttemptError::from_transport(
            "渠道没有可用的凭证".into(),
        ));
    };

    // 构造上游 URL
    let base = if is_anthropic {
        // Anthropic：base_url 通常不含 /v1（上游根就是 api.anthropic.com）
        ch.base_url.trim().trim_end_matches('/').to_string()
    } else {
        // OpenAI 兼容：归一化补 /v1（与 bridge::openai::normalize_base_url 一致）
        crate::bridge::openai::normalize_base_url(ch.base_url.trim().to_string())
    };

    // 原生协议渠道（Anthropic/Gemini/Zai）统一走 Bridge 归一化：直接用渠道级
    // base_url 构造对应 Bridge（B-01）。出站用原生端点，返回统一成 OpenAI chunk。
    if use_bridge {
        let bridge_msgs = bridge_messages_from_values(&messages_with_system);
        let parsed = crate::api::openai::parse_messages(Some(&Value::Array(bridge_msgs)))
            .unwrap_or_default();
        let chat_req = crate::bridge::ChatFormat {
            model: ctx.upstream.clone(),
            messages: parsed,
            tools: body.tools.clone(),
            max_tokens: body.max_tokens,
            temperature: body.temperature,
            top_p: body.top_p,
            stream,
            top_k: None,
            stop: None,
            tool_choice: None,
            reasoning_effort: reasoning_effort_level(&body.reasoning_effort).map(String::from),
            web_search_options: None,
            extra: None,
        };
        let bridge_ctx =
            crate::bridge::BridgeContext::new(uuid::Uuid::new_v4().to_string(), model.clone());
        // B-07：原生协议渠道的 OpenAI 兼容 bridge 在未收到 include_usage 时
        // 上游不发 usage 终帧，导致尾帧只能自报估算。OpenAI 兼容 bridge 的
        // 流式入口（chat_stream_impl）已统一注入 include_usage（见 bridge/openai.rs），
        // 这里无需额外塞 extra。
        let bridge: std::sync::Arc<dyn crate::bridge::Bridge> =
            match crate::api::openai::resolve::build_channel_bridge_at_with_key(
                &state,
                &ch,
                &ch.base_url,
                &api_key,
            ) {
                Some(b) => b,
                None => {
                    return Err(ChatTestAttemptError::from_transport(format!(
                        "渠道 '{}' 不支持原生协议归一化",
                        ch.name
                    )))
                }
            };
        // 记账用请求体快照（与既有透传路径口径一致：含 model + messages；
        // 带上 system 头以反映真实发往上游的消息序列）
        let payload_for_log = serde_json::json!({
            "model": ctx.upstream.clone(),
            "messages": messages_with_system,
        });
        let bridge_url = ch.base_url.clone();
        if stream {
            let s = match bridge.chat_stream(&chat_req, &bridge_ctx).await {
                Ok(s) => s,
                Err(e) => {
                    return Err(ChatTestAttemptError::from_bridge(
                        &e,
                        format!("原生协议桥接失败：{e}"),
                    ))
                }
            };
            let detail = ctx.detail(&ch, Some(200), None, Some(chrono::Utc::now().timestamp()));
            let s = if automatic {
                preflight_chat_stream(s, |chunk| {
                    Ok(crate::api::openai::chat_chunk_has_output(chunk))
                })
                .await?
            } else {
                s
            };
            let body_stream = bridge_chat_test_stream(
                s,
                state.clone(),
                user.clone(),
                ch.id.clone(),
                ch.name.clone(),
                model.clone(),
                payload_for_log.clone(),
                bridge_url.clone(),
                request_start,
                // #21/B：提示 token 估算（与数据面 / 499 同款口径），仅在
                // 上游未回 usage 时用于合成尾帧与记账
                crate::token_estimate::count_chat_prompt(&model, &chat_req) as u64,
                // 守卫持有截至本轮（含本轮成功）的完整链路，落账时一并写入
                ctx.trace.with_success(&detail, &ch.id),
            );
            // 保活：长思考模型调试时上游长时间无输出，空闲期注入 ": keepalive"
            // 注释行（SSE 规范要求解析器忽略注释行，与数据面 /v1/responses 同法），
            // 防前端/反代在响应完成前断流。
            let keepalive_stream = crate::sse::KeepaliveStream::new(
                body_stream,
                crate::bridge::SSE_KEEPALIVE_INTERVAL,
            );
            let mut response = Body::from_stream(hold_website_probe(
                keepalive_stream,
                ctx.dispatch_probe.clone(),
            ))
            .into_response();
            response.headers_mut().insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream; charset=utf-8"),
            );
            crate::sse::mark_unbuffered(response.headers_mut());
            return Ok(ChatTestSuccess {
                response,
                detail,
                log: None,
            });
        }
        return match bridge.chat(&chat_req, &bridge_ctx).await {
            Ok(resp) => {
                let content = resp.message.content_str().to_string();
                let usage_json = serde_json::json!({
                    "usage": {
                        "prompt_tokens": resp.usage.prompt_tokens,
                        "completion_tokens": resp.usage.completion_tokens,
                        "total_tokens": resp.usage.total_tokens,
                    }
                });
                let detail = ctx.detail(&ch, Some(200), None, Some(chrono::Utc::now().timestamp()));
                let response = Json(serde_json::json!({
                    "success": true,
                    "data": { "content": content, "model": model, "usage": usage_json.get("usage") }
                }))
                .into_response();
                Ok(ChatTestSuccess {
                    response,
                    detail,
                    log: Some(ChatTestSuccessLog {
                        channel_id: ch.id.clone(),
                        channel_name: ch.name.clone(),
                        model: model.clone(),
                        usage_json,
                        billable: nonempty_output(Some(&content)),
                        accumulated_text: Some(content),
                        request_body: payload_for_log,
                        upstream_url: bridge_url,
                    }),
                })
            }
            Err(e) => Err(ChatTestAttemptError::from_bridge(
                &e,
                format!("原生协议桥接失败：{e}"),
            )),
        };
    }

    // ── OpenAI 协议 ──
    if !is_anthropic {
        let url = ch.quirks.append_suffix(&format!("{base}/chat/completions"));
        // Extended Astra levels are opt-in on the exact requested and
        // mapped model. Do not copy them to aliases or native bridges.
        let declared = if model == ASTRA_ID
            && ctx.upstream == ASTRA_ID
            && matches!(body.reasoning_effort.as_deref(), Some("xhigh" | "max"))
        {
            let (meta, sources) = state.model_metadata.resolve_with_sources(&model, None);
            declared_chat_reasoning_levels(&model, &meta.reasoning_levels, &sources)
        } else {
            Vec::new()
        };
        let mut payload = build_openai_chat_test_payload(
            &ctx.upstream,
            messages_with_system.clone(),
            stream,
            body.temperature,
            body.top_p,
            body.max_tokens,
            body.frequency_penalty,
            body.presence_penalty,
            openai_chat_reasoning_effort(&body.reasoning_effort, &model, &ctx.upstream, &declared),
            body.tools.as_deref(),
        );
        let build_req = |p: &Value| {
            let mut r = client.post(&url).json(p);
            if !api_key.is_empty() {
                r = r.bearer_auth(&api_key);
            }
            // 渠道级静态头（预置供应商的客户端伪装头等）
            ch.quirks.apply_headers(r)
        };
        let sent = build_req(&payload).send().await;
        // #21/A 400 兜底：个别 OpenAI 兼容上游（老 vLLM/自建网关）不识别
        // stream_options 直接 400 → 去掉该字段单次重试（成本一次往返，
        // 不新增渠道能力位开关）。重试也发不出去则保留原 400 走统一失败分支。
        let sent = match sent {
            Ok(resp) if stream && resp.status() == reqwest::StatusCode::BAD_REQUEST => {
                let mut stripped = payload.clone();
                if let Some(obj) = stripped.as_object_mut() {
                    obj.remove("stream_options");
                }
                match build_req(&stripped).send().await {
                    Ok(retry) => {
                        tracing::warn!(
                            "chat_test 上游 400（疑似不识别 stream_options），去字段重试一次: ch={}",
                            ch.id
                        );
                        payload = stripped;
                        Ok(retry)
                    }
                    Err(e) => {
                        tracing::warn!(
                            "chat_test stream_options 重试发送失败: {e}，保留原 400 响应"
                        );
                        Ok(resp)
                    }
                }
            }
            other => other,
        };
        let resp = match sent {
            Ok(resp) => resp,
            Err(e) => return Err(ChatTestAttemptError::from_send_error(&e)),
        };
        let status = resp.status();
        if !status.is_success() {
            let retry_after = crate::bridge::parse_retry_after(resp.headers());
            let text = resp.text().await.unwrap_or_default();
            return Err(ChatTestAttemptError::from_http_rejection(
                status.as_u16(),
                format!("Upstream HTTP {status}: {text}"),
                retry_after,
            ));
        }
        if stream {
            // 流式：上游 SSE 字节流原样透传。
            // 不能再包一层 Sse::Event —— 那会产出 data: data: {...}
            // 嵌套帧，前端按 OpenAI SSE 解析时全部丢弃，表现为无回复。
            // 保活：透传流空闲期注入 ": keepalive" 注释行（与 responses 同法）
            let upstream_stream = resp.bytes_stream().boxed();
            let upstream_stream = if automatic {
                preflight_chat_sse(upstream_stream).await?
            } else {
                upstream_stream
            };
            let detail = ctx.detail(
                &ch,
                Some(status.as_u16()),
                None,
                Some(chrono::Utc::now().timestamp()),
            );
            let logged = chat_test_logged_stream(
                upstream_stream,
                state.clone(),
                user.clone(),
                ch.id.clone(),
                ch.name.clone(),
                model.clone(),
                payload.clone(),
                url.clone(),
                request_start,
                ctx.trace.with_success(&detail, &ch.id),
            );
            let keepalive_stream =
                crate::sse::KeepaliveStream::new(logged, crate::bridge::SSE_KEEPALIVE_INTERVAL);
            let mut response = Body::from_stream(hold_website_probe(
                keepalive_stream,
                ctx.dispatch_probe.clone(),
            ))
            .into_response();
            response.headers_mut().insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream; charset=utf-8"),
            );
            crate::sse::mark_unbuffered(response.headers_mut());
            return Ok(ChatTestSuccess {
                response,
                detail,
                log: None,
            });
        }
        return match resp.json::<Value>().await {
            Ok(json) => {
                let content = json
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .to_string();
                let detail = ctx.detail(
                    &ch,
                    Some(status.as_u16()),
                    None,
                    Some(chrono::Utc::now().timestamp()),
                );
                let response = Json(serde_json::json!({
                    "success": true,
                    "data": { "content": content, "model": model, "usage": json.get("usage") }
                }))
                .into_response();
                Ok(ChatTestSuccess {
                    response,
                    detail,
                    log: Some(ChatTestSuccessLog {
                        channel_id: ch.id.clone(),
                        channel_name: ch.name.clone(),
                        model: model.clone(),
                        usage_json: json,
                        billable: nonempty_output(Some(&content)),
                        accumulated_text: None,
                        request_body: payload,
                        upstream_url: url,
                    }),
                })
            }
            Err(e) => Err(ChatTestAttemptError::from_decode(format!(
                "Upstream returned non-JSON: {e}"
            ))),
        };
    }

    // ── Anthropic 协议 ──
    let url = ch.quirks.append_suffix(&format!("{base}/v1/messages"));
    let mut payload = serde_json::json!({
        "model": ctx.upstream.clone(),
        "max_tokens": body.max_tokens.unwrap_or(1024),
        "messages": messages,
    });
    // Anthropic 的系统提示词是**顶层 `system` 字段**（不是 messages 里的 role=system，
    // 那会被上游拒绝）。空/空白已在上面归一为 None，此处只在 Some 时写入。
    payload = apply_anthropic_system(payload, system_prompt.as_deref());
    if let Some(v) = body.temperature {
        payload["temperature"] = serde_json::json!(v);
    }
    if let Some(v) = body.top_p {
        payload["top_p"] = serde_json::json!(v);
    }
    // 深度思考（Anthropic）：thinking.enabled + budget_tokens，且 max_tokens 必须更大
    if let Some(effort) = reasoning_effort_level(&body.reasoning_effort) {
        let budget: u64 = match effort {
            "high" => 4096,
            "medium" => 2048,
            _ => 1024,
        };
        payload["thinking"] = serde_json::json!({ "type": "enabled", "budget_tokens": budget });
        let need = budget + 1;
        if payload["max_tokens"].as_u64().unwrap_or(0) < need {
            payload["max_tokens"] = serde_json::json!(need);
        }
    }
    if stream {
        payload["stream"] = serde_json::json!(true);
    }
    let mut req = client.post(&url).json(&payload);
    if !api_key.is_empty() {
        req = req.header("x-api-key", &api_key);
    }
    req = req.header("anthropic-version", "2023-06-01");
    req = ch.quirks.apply_headers(req);
    let resp = match req.send().await {
        Ok(resp) => resp,
        Err(e) => return Err(ChatTestAttemptError::from_send_error(&e)),
    };
    let status = resp.status();
    if !status.is_success() {
        let retry_after = crate::bridge::parse_retry_after(resp.headers());
        let text = resp.text().await.unwrap_or_default();
        return Err(ChatTestAttemptError::from_http_rejection(
            status.as_u16(),
            format!("Upstream HTTP {status}: {text}"),
            retry_after,
        ));
    }
    if stream {
        // B-06：显式 anthropic 透传路径经归一化器转成 OpenAI chunk（usage/
        // thinking/tool_use 不再丢）。归一化后的流是 OpenAI 形状，正好喂给
        // chat_test_logged_stream 的嗅探与记账。
        let normalized = anthropic_normalize_stream(
            resp.bytes_stream(),
            format!("msg_{}", uuid::Uuid::new_v4()),
            model.clone(),
        );
        // 保活：透传流空闲期注入 ": keepalive" 注释行（与 responses 同法）
        let normalized = normalized.boxed();
        let normalized = if automatic {
            preflight_chat_sse(normalized).await?
        } else {
            normalized
        };
        let detail = ctx.detail(
            &ch,
            Some(status.as_u16()),
            None,
            Some(chrono::Utc::now().timestamp()),
        );
        let logged = chat_test_logged_stream(
            normalized,
            state.clone(),
            user.clone(),
            ch.id.clone(),
            ch.name.clone(),
            model.clone(),
            payload.clone(),
            url.clone(),
            request_start,
            ctx.trace.with_success(&detail, &ch.id),
        );
        let keepalive_stream =
            crate::sse::KeepaliveStream::new(logged, crate::bridge::SSE_KEEPALIVE_INTERVAL);
        let mut response = Body::from_stream(hold_website_probe(
            keepalive_stream,
            ctx.dispatch_probe.clone(),
        ))
        .into_response();
        response.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream; charset=utf-8"),
        );
        crate::sse::mark_unbuffered(response.headers_mut());
        return Ok(ChatTestSuccess {
            response,
            detail,
            log: None,
        });
    }
    match resp.json::<Value>().await {
        Ok(json) => {
            // B-06（非流式）：usage/thinking/tool_use 归一化（见函数注释）。
            let data = normalize_anthropic_response(&json);
            let billable = nonempty_output(data.get("content").and_then(Value::as_str))
                || nonempty_output(data.get("reasoning").and_then(Value::as_str))
                || has_tool_output(data.get("tool_calls"));
            let detail = ctx.detail(
                &ch,
                Some(status.as_u16()),
                None,
                Some(chrono::Utc::now().timestamp()),
            );
            let response = Json(serde_json::json!({
                "success": true,
                "data": data
            }))
            .into_response();
            Ok(ChatTestSuccess {
                response,
                detail,
                log: Some(ChatTestSuccessLog {
                    channel_id: ch.id.clone(),
                    channel_name: ch.name.clone(),
                    model: model.clone(),
                    usage_json: json,
                    billable,
                    accumulated_text: None,
                    request_body: payload,
                    upstream_url: url,
                }),
            })
        }
        Err(e) => Err(ChatTestAttemptError::from_decode(format!(
            "Upstream returned non-JSON: {e}"
        ))),
    }
}

const CHAT_INPUT_BLOCKED: &str = "This message was blocked by the configured input content policy";

fn append_policy_text(out: &mut String, content: &Value) {
    if let Some(text) = content.as_str() {
        out.push_str(text);
    } else if let Some(blocks) = content.as_array() {
        for block in blocks {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    out.push_str(text);
                }
            }
        }
    }
}

fn chat_input_blocked(
    runtime: &crate::guardrail::settings::GuardrailRuntime,
    body: &ChannelChatTestRequest,
    explicit_channel: bool,
) -> bool {
    // Only an authorized administrator can pin a diagnostic to a channel.
    // Never use the untrusted page label to opt out of the chat policy.
    if explicit_channel || !runtime.input_enabled() {
        return false;
    }
    let mut text = String::new();
    if let Some(prompt) = body.system_prompt.as_deref() {
        text.push_str(prompt);
        text.push('\n');
    }
    for message in &body.history {
        if let Some(content) = message.get("content") {
            append_policy_text(&mut text, content);
            text.push('\n');
        }
    }
    append_policy_text(&mut text, &body.message);
    runtime.blocks_input_text(&text)
}

fn blocked_chat_input_log(
    user_id: &str,
    requested_model: &str,
    body: &ChannelChatTestRequest,
    latency_ms: u64,
) -> crate::log::RequestLog {
    let log = crate::log::RequestLog::new();
    crate::log::RequestLog {
        user_id: Some(user_id.to_string()),
        key_id: Some("chat_test".to_string()),
        request_id: Some(log.id.clone()),
        model: requested_model.to_string(),
        origin_model: Some(requested_model.to_string()),
        status_code: StatusCode::FORBIDDEN.as_u16(),
        error_msg: Some(CHAT_INPUT_BLOCKED.to_string()),
        latency_ms,
        attempts: 0,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        chat_surface: body
            .chat_surface
            .as_ref()
            .and_then(crate::log::ChatLogSurface::from_client_hint),
        purge_evaluated: Some(false),
        ..log
    }
}

/// Production-style eligibility for automatic website requests. Explicit,
/// authenticated admin pinning is the only diagnostics exception.
fn automatic_chat_exclusion(
    store: &crate::channel::ChannelStore,
    ch: &Channel,
    routing_model: &str,
) -> Option<&'static str> {
    if !ch.is_enabled() {
        Some("渠道已禁用")
    } else if matches!(ch.channel_type, ChannelType::Account | ChannelType::Plugin) {
        Some("渠道类型已下线")
    } else if store.is_in_cooldown(&ch.id) {
        Some("渠道冷却中")
    } else if store.circuit_breaker().is_open_for_routing(&ch.id) {
        Some("渠道断路器打开")
    } else if store.circuit_breaker().is_rate_limited(&ch.id) || !store.aimd_allows(&ch.id) {
        Some("渠道限速中")
    } else if !routing_model.is_empty() && !ch.auto_pick_supports(routing_model) {
        Some("渠道不再声明该模型")
    } else if !routing_model.is_empty()
        && (store.is_model_isolated(&ch.id, routing_model)
            || store.is_transient_model_cooling(&ch.id, routing_model))
    {
        Some("该渠道的模型不可调度")
    } else if !ch.api_keys.is_empty() && ch.active_keys().is_empty() {
        Some("渠道没有可用的凭证")
    } else {
        None
    }
}

/// Recheck the exact winning target, never substitute a newly edited binding
/// into a candidate chosen before a network await.
fn website_binding_exclusion(
    rules: &crate::model::manage::ModelRules,
    requested: &str,
    target: &str,
    provider: &str,
    bindings: &[crate::api::openai::resolve::RoutingBinding],
) -> Option<&'static str> {
    if !requested.eq_ignore_ascii_case(target) && bindings.is_empty() {
        return Some("alias_binding_removed");
    }
    crate::api::openai::resolve::model_binding_exclusion(
        rules, requested, target, provider, bindings,
    )
}

fn chat_attempt_key(ch: &Channel, explicit_admin_channel: bool) -> Option<String> {
    if explicit_admin_channel {
        Some(crate::api::openai::first_usable_key(ch))
    } else if ch.api_keys.is_empty() {
        Some(ch.decode_api_key())
    } else {
        crate::api::openai::resolve::select_data_plane_key(ch)
    }
}

/// 渠道对话调试入口（原 admin.rs 逐字搬运 + 候选 failover）。
pub async fn handle_channel_chat_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut body): Json<ChannelChatTestRequest>,
) -> Response {
    // 权限对齐 new-api：Playground 是用户/管理员共用的调试沙盒。
    // 登录用户即可对话，但普通用户不得指定 channel_id（防止探测他人渠道），
    // 只能走「自动选择启用渠道」路径。
    let user = match verify_user(&state, &headers).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let request_start = std::time::Instant::now();
    let chat_surface = body
        .chat_surface
        .as_ref()
        .and_then(crate::log::ChatLogSurface::from_client_hint);
    let policy_surface = chat_test_policy_surface(chat_surface.as_ref());
    if !user.is_admin() && !body.channel_id.trim().is_empty() {
        return error_response(
            "Only administrators can target a specific channel",
            StatusCode::FORBIDDEN,
        )
        .into_response();
    }

    // Playground 不绑定渠道：按用户指定的 model 路由到**声明了该模型**的启用渠道
    //（优先级降序逐个尝试，失败切下一个直到成功）。不再「选优先级最高的渠道后
    // 透传任意模型」—— 那会把 A 渠道的模型名发给 B 渠道（B 上游可能静默用别的
    // 模型兜底，日志渠道/模型错位，且无从追溯真实上游模型）。
    // model 为空时保留旧行为：选优先级最高的启用渠道，再取其 models[0]。
    let requested_model = body.model.trim().to_string();

    // 分组模型白名单（与数据面 / Playground 同口径）：普通用户按次扣 2 配额
    // 打上游，若不校验白名单，受限分组用户能用低价在这里调用高价模型。
    if !user.is_admin()
        && !requested_model.is_empty()
        && !state
            .user_group_store
            .allows_model(&user.group, &requested_model)
    {
        return error_response(
            &format!("模型 '{requested_model}' 不在当前分组允许范围内"),
            StatusCode::FORBIDDEN,
        )
        .into_response();
    }

    // ── 候选渠道 ──
    // 指定 channel_id = 管理员明确点某个渠道调试：**不 failover**（只打这一个，
    // 否则「调试这个渠道」的语义就没了）。
    let explicit_channel = !body.channel_id.trim().is_empty();
    if chat_input_blocked(&crate::guardrail::snapshot(), &body, explicit_channel) {
        let log = blocked_chat_input_log(
            &user.id,
            &requested_model,
            &body,
            request_start.elapsed().as_millis() as u64,
        );
        let mut request_id = log.request_id.clone();
        if let Err(error) = state.log_store.requests.add(log) {
            request_id = None;
            tracing::warn!("chat input policy log write failed: {error}");
        }
        // This is a terminal local policy decision before selecting a channel,
        // reserving quota, starting an SSE stream or sending anything to upstream.
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "success": false,
                "code": "content_policy_blocked",
                "error": CHAT_INPUT_BLOCKED,
                "request_id": request_id,
            })),
        )
            .into_response();
    }
    let mut target_by_channel = std::collections::HashMap::<String, String>::new();
    let (mut candidates, filtered) = if explicit_channel {
        match state.channel_store.get(&body.channel_id) {
            Some(c) if matches!(c.channel_type, ChannelType::Account | ChannelType::Plugin) => {
                return error_response(
                    "账号型/插件型渠道已下线，不再支持调试",
                    StatusCode::BAD_REQUEST,
                )
                .into_response()
            }
            Some(c) => (vec![c], Vec::new()),
            None => {
                return error_response("Channel not found", StatusCode::NOT_FOUND).into_response()
            }
        }
    } else {
        use crate::api::openai::resolve::{chat_test_candidates, explicit_routing_bindings};
        let bindings = explicit_routing_bindings(&state.model_mapper, &requested_model);
        let targets = if bindings.is_empty() {
            vec![debug_routing_model(&state.model_mapper, &requested_model)]
        } else {
            let mut seen = std::collections::HashSet::new();
            bindings
                .iter()
                .map(|(target, _)| target)
                .filter(|target| seen.insert(target.to_ascii_lowercase()))
                .cloned()
                .collect()
        };
        let mut chain = Vec::new();
        let mut excluded = Vec::new();
        for target in targets {
            let (picks, filtered) = chat_test_candidates(&state, &target);
            excluded.extend(filtered);
            for pick in picks {
                if target_by_channel.contains_key(&pick.channel.id) {
                    continue;
                }
                let reason = automatic_chat_exclusion(&state.channel_store, &pick.channel, &target)
                    .or_else(|| {
                        website_binding_exclusion(
                            &state.model_rules,
                            &requested_model,
                            &target,
                            pick.channel.channel_type.as_str(),
                            &bindings,
                        )
                    })
                    .map(str::to_owned)
                    .or(pick.notice);
                if let Some(reason) = reason {
                    excluded.push(crate::log::FilteredChannel {
                        channel_id: pick.channel.id,
                        reason,
                    });
                } else {
                    target_by_channel.insert(pick.channel.id.clone(), target.clone());
                    chain.push(pick.channel);
                }
            }
        }
        // A channel accepted by a later binding was not excluded from the
        // request merely because it could not serve an earlier binding.
        excluded.retain(|entry| !target_by_channel.contains_key(&entry.channel_id));
        (chain, excluded)
    };

    if candidates.is_empty() {
        return error_response(
            &format!("No eligible channel is available for model '{requested_model}'"),
            StatusCode::SERVICE_UNAVAILABLE,
        )
        .into_response();
    }

    // 指定渠道调试：校验模型属于该渠道（models 非空 = 白名单；空 = 全部，
    // 以发现快照兜底），防止把别的渠道的模型名透传给本渠道上游。
    if explicit_channel && !requested_model.is_empty() {
        let ch = &candidates[0];
        let mapper = &state.model_mapper;
        let upstream = crate::api::openai::pinned_upstream_model(mapper, ch, &requested_model);
        let Some(upstream) = upstream else {
            return error_response(
                "No model binding matches the selected channel",
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        };
        let declared = ch.auto_pick_supports(&upstream);
        if !declared {
            return error_response(
                &format!(
                    "Model '{requested_model}' resolves to upstream '{upstream}', \
                     which is not declared by channel '{}' \
                     (check channel models or clear the selection)",
                    ch.name
                ),
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        }
        target_by_channel.insert(ch.id.clone(), upstream);
    }

    // 确定目标模型：渠道未配置模型时使用第一个启用渠道声明的模型，
    // 再无则透传空字符串（不再硬编码 glm-4.7-flash 兜底）。
    let model = if !requested_model.is_empty() {
        requested_model.clone()
    } else if let Some(m) = candidates[0].models.first() {
        m.clone()
    } else {
        state
            .channel_store
            .list()
            .into_iter()
            .filter(|c| c.is_enabled())
            .find_map(|c| c.models.into_iter().find(|m| !m.is_empty()))
            .unwrap_or_default()
    };

    // 模型是「推断」出来的（请求没带 model）时，候选必须都声明同一个模型：
    // 否则跨渠道换模型 = 悄悄用别的模型兜底。推断不出候选就只试首个（旧行为）。
    if requested_model.is_empty() {
        let narrowed: Vec<Channel> = candidates
            .iter()
            .filter(|c| c.auto_pick_supports(&model))
            .cloned()
            .collect();
        if narrowed.is_empty() {
            candidates.truncate(1);
        } else {
            candidates = narrowed;
        }
    }

    // B-03：空 model 绕过分组白名单的口子 —— 请求没带 model 时也要对**推断出的**
    // 模型做白名单校验（原实现只在 requested_model 非空时校验，`model:""` 可直接
    // 被路由到任意渠道的 models[0]）。管理员豁免（调试职责）。
    if !user.is_admin() {
        if let Err((status, msg)) = group_model_gate(&model, |m| {
            state.user_group_store.allows_model(&user.group, m)
        }) {
            return error_response(&msg, status).into_response();
        }
        // B-03：与数据面同口径 —— 未定价模型 403（model_not_priced）。
        // 管理员调试豁免（要能探活尚未定价的新模型）；普通用户按次扣 2 额度，
        // 未定价模型 cost=0 等于白嫖上游。
        if let Err((status, Json(err))) = crate::api::openai::ensure_model_priced(&state, &model) {
            return (status, Json(err)).into_response();
        }
    }

    // This gateway-owned ID is shared by the hold and the request log.
    let request_id = format!("req-{}", uuid::Uuid::new_v4());
    // Reserve before creating an upstream request, after all local policy and
    // permission decisions. This one allocation is shared by every retry.
    let quota = if user.is_admin() {
        None
    } else {
        let users = state.user_store.clone();
        let subscriptions = state.subscription_store.clone();
        let user_id = user.id.clone();
        let request_id = request_id.clone();
        match tokio::task::spawn_blocking(move || {
            ChatQuota::reserve(users, subscriptions, &user_id, false, Some(&request_id))
        })
        .await
        {
            Ok(Ok(quota)) => quota,
            Ok(Err(ChatQuotaError::Insufficient)) => {
                return error_response(
                    &format!(
                        "配额不足：本次对话需要 {CHAT_TEST_QUOTA_PER_REQUEST} 额度，请充值或开通订阅"
                    ),
                    StatusCode::PAYMENT_REQUIRED,
                )
                .into_response();
            }
            Ok(Err(ChatQuotaError::Storage(error))) => {
                tracing::error!(%error, "Could not reserve website chat quota");
                return error_response(
                    "无法预留本次对话额度，请稍后重试",
                    StatusCode::SERVICE_UNAVAILABLE,
                )
                .into_response();
            }
            Err(error) => {
                tracing::error!(%error, "Website chat quota reservation worker failed");
                return error_response(
                    "无法预留本次对话额度，请稍后重试",
                    StatusCode::SERVICE_UNAVAILABLE,
                )
                .into_response();
            }
        }
    };

    // 调度留痕在候选定型（含上面的模型收窄）后再建，`candidate_channels` 才是
    // 真正会按顺序尝试的那份名单。
    let mut trace = ChatTestTrace {
        quota,
        request_id: Some(request_id),
        fast_startup_allowed: body.stream,
        chat_surface,
        candidate_channels: candidates.iter().map(|c| c.id.clone()).collect(),
        filtered_channels: filtered,
        // 破甲控制台是否参与治理：网页聊天/心动梦境与数据面同口径，权限按用户。
        ..ChatTestTrace::default()
    };

    // B-10：非流式请求也要登记在途（流式在两条 stream 包装里各自登记）。
    // 生命周期 = 本 handler；drop 即注销。聊天页恒流式，此项主要让管理面
    // 「在途请求」能看见非流式调试请求。
    let _nonstream_inflight = if !body.stream {
        let source = if user.is_admin() {
            "admin_chat_test"
        } else {
            "user_chat"
        };
        let (_id, guard) = state.inflight.begin_with_source(
            model.clone(),
            false,
            Some(user.id.clone()),
            None,
            source,
        );
        Some(guard)
    } else {
        None
    };

    // 构建消息列表：history + 当前消息（多模态时 content 为块数组）。
    // 网页聊天 / 心动梦境与数据面同口径先过网关提示词 + 破甲控制台；
    // 权限按用户：管理员默认拥有，普通用户看所属分组。
    // 工具回路续跑（tool_results 非空）时末条是 tool 结果，不再拼用户消息。
    let mut messages: Vec<Value> = body.history.clone();
    match body.tool_results.as_deref() {
        Some(results) if !results.is_empty() => messages.extend_from_slice(results),
        _ => messages.push(serde_json::json!({ "role": "user", "content": body.message.clone() })),
    }
    if policy_surface {
        let purge_cfg = state.purge.snapshot_for_group(purge_permitted(
            user.is_admin(),
            state.user_group_store.purge_enabled(&user.group),
        ));
        let gateway_prompt = state.gateway_prompt.snapshot();
        let protocol = body.protocol.to_lowercase();
        let is_anthropic = protocol == "anthropic";
        let policy = apply_chat_test_policy(
            &body.history,
            &body.message,
            body.tool_results.as_deref(),
            body.system_prompt.as_deref(),
            &model,
            is_anthropic,
            &gateway_prompt,
            &purge_cfg,
        );
        if policy.messages.is_empty() {
            return error_response(
                "No valid messages after purge normalization",
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        }
        messages = policy.messages;
        body.system_prompt = policy.system_prompt;
        body.reasoning_effort =
            crate::purge::clamp_reasoning(body.reasoning_effort.clone(), &purge_cfg);
        crate::purge::record_response();
        if policy.applied.skill_hit {
            crate::purge::record_skill_hit();
        }
        trace.purge_evaluated = Some(true);
        trace.purge_applied =
            purge_cfg.enabled && (policy.applied.changed || policy.applied.skill_hit);
        if policy.applied.detail.auto_preset_applied {
            if !policy.applied.detail.auto_preset_id.is_empty() {
                trace.purge_preset_id = Some(policy.applied.detail.auto_preset_id.clone());
            }
            if !policy.applied.detail.auto_preset_match.is_empty() {
                trace.purge_match_kind = Some(policy.applied.detail.auto_preset_match.clone());
            }
        }
        if policy.applied.detail.structured_appended {
            trace.purge_structured_appended = Some(true);
        }
    }

    let (client, budget) = if explicit_channel {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        let client = CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .http1_only()
                    .connect_timeout(std::time::Duration::from_secs(10))
                    .timeout(std::time::Duration::from_secs(120))
                    .build()
                    .expect("explicit channel chat test http client")
            })
            .clone();
        (client, None)
    } else {
        let budget = if body.stream {
            (
                FailoverBudget::new(),
                crate::bridge::max_first_event_deadline(),
            )
        } else {
            FailoverBudget::for_nonstream()
        };
        (state.http_client.as_ref().clone(), Some(budget))
    };

    // 供应商标识反查（与请求日志 provider 列同一把刀）：先克隆一份给只读闭包，
    // 避免与下面 `move` 进尝试闭包的 `state` 冲突。
    let provider_state = state.clone();
    let candidates = candidates.into_iter().map(|ch| (ch, None)).collect();
    let planned_target = |ch: &Channel| {
        target_by_channel
            .get(&ch.id)
            .map(String::as_str)
            .filter(|target| !target.is_empty())
    };
    let failover = chat_test_failover(
        candidates,
        &model,
        |ch, m| {
            if let Some(target) = planned_target(ch).filter(|_| explicit_channel) {
                return target.to_owned();
            }
            crate::api::openai::resolve::resolve_upstream_model_for(
                m,
                Some(ch),
                &state.model_mapper,
                planned_target(ch).or((!explicit_channel).then_some(m)),
            )
        },
        trace,
        budget,
        |cid: &str| crate::api::openai::resolve::provider_of_channel_id(&provider_state, cid),
        |planned| {
            if explicit_channel {
                return Ok(planned);
            }
            // A previous network attempt may have outlived this candidate's
            // eligibility. Never dispatch it through the old snapshot.
            let current = state.channel_store.get(&planned.id).ok_or("渠道已移除")?;
            let target = planned_target(&current).unwrap_or(&model);
            let bindings =
                crate::api::openai::resolve::explicit_routing_bindings(&state.model_mapper, &model);
            if let Some(reason) = automatic_chat_exclusion(&state.channel_store, &current, target)
                .or_else(|| {
                    website_binding_exclusion(
                        &state.model_rules,
                        &model,
                        target,
                        current.channel_type.as_str(),
                        &bindings,
                    )
                })
            {
                return Err(reason);
            }
            Ok(current)
        },
        |channel| {
            if explicit_channel {
                Ok(None)
            } else {
                state.channel_store.claim_website_dispatch(&channel.id)
            }
        },
        {
            let state = state.clone();
            let user = user.clone();
            let body = body.clone();
            let messages = messages.clone();
            let client = client.clone();
            move |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                let state = state.clone();
                let user = user.clone();
                let body = body.clone();
                let messages = messages.clone();
                let client = client.clone();
                boxed_attempt(chat_test_attempt_once(
                    state,
                    user,
                    body,
                    messages,
                    client,
                    ch,
                    ctx,
                    request_start,
                ))
            }
        },
    )
    .await;

    let latency_ms = request_start.elapsed().as_millis() as u64;
    if let Some(success) = failover.success {
        // 成功轮：非流式的账在这里落（流式由守卫在流结束时落）；渠道/模型/供应商
        // 一律记**实际成功的那个**渠道，不是第一个尝试的。
        if let Some(log) = success.log {
            record_chat_test_usage(
                &state,
                &user,
                &log.channel_id,
                &log.channel_name,
                &log.model,
                &log.usage_json,
                log.accumulated_text.as_deref(),
                &log.request_body,
                &log.upstream_url,
                latency_ms,
                &failover.trace,
                200,
                log.billable,
                None,
            );
        }
        return success.response;
    }

    if failover.trace.attempt_details.is_empty() {
        return error_response(
            "No eligible channel is available",
            StatusCode::SERVICE_UNAVAILABLE,
        )
        .into_response();
    }
    // 全败：一条请求日志 + 聚合错误（逐渠道原因同时进 attempt_details）。
    let mut error = failover
        .error
        .unwrap_or_else(|| "所有候选渠道均失败".to_string());
    // 「试了几个、跳过几个、各是什么状态」必须说清楚。
    //
    // 自动选路可能在候选构造时或下一轮发起前过滤不满足条件的渠道。
    // 已跳过的渠道单独记入 filtered，不冒充上游调用。
    {
        let tried = failover.trace.attempt_details.len();
        let skipped = failover.trace.filtered_channels.len();
        let mut tail = format!(
            "（本次共尝试 {tried} 个渠道，候选链 {} 个",
            failover.trace.candidate_channels.len()
        );
        if skipped == 0 {
            tail.push_str("；没有任何渠道被排除在候选之外");
        } else {
            tail.push_str(&format!("；另有 {skipped} 个渠道未进候选："));
            for (i, f) in failover.trace.filtered_channels.iter().enumerate() {
                if i > 0 {
                    tail.push('；');
                }
                tail.push_str(&format!("{} — {}", f.channel_id, f.reason));
            }
        }
        tail.push('）');
        error.push_str(&tail);
    }
    let last = failover.trace.attempt_details.last();
    let (channel_id, channel_name) = last
        .map(|a| (a.channel_id.clone(), a.channel_name.clone()))
        .unwrap_or_default();
    record_chat_test_failure(
        &state,
        &user,
        &channel_id,
        &channel_name,
        &model,
        last.and_then(|a| a.status).unwrap_or(502),
        &error,
        latency_ms,
        &failover.trace,
    );
    if !user.is_admin() && !explicit_channel {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "success": false,
                "error": "Model temporarily unavailable. Please try again later.",
                "request_id": failover.trace.request_id,
            })),
        )
            .into_response();
    }
    // 结构化附带逐渠道明细（前端只读 `error` 字符串；`attempts` 供调试面展示链路）
    let filtered: Vec<Value> = failover
        .trace
        .filtered_channels
        .iter()
        .map(|f| {
            serde_json::json!({
                "channelId": f.channel_id,
                "reason": f.reason,
            })
        })
        .collect();
    let attempts: Vec<Value> = failover
        .trace
        .attempt_details
        .iter()
        .map(|a| {
            serde_json::json!({
                "channelId": a.channel_id,
                "channelName": a.channel_name,
                "status": a.status,
                "error": a.error,
                // 渠道状态标记（已禁用 / 冷却中 / 断路器打开），让「这条尝试打的是
                // 一个管理员关掉的渠道」在日志与响应里都看得出来
                "notice": a.notice,
            })
        })
        .collect();
    (
        StatusCode::BAD_GATEWAY,
        Json(serde_json::json!({
            "success": false,
            "error": error,
            "attempts": attempts,
            "filtered": filtered,
            "candidateCount": failover.trace.candidate_channels.len(),
            "triedCount": failover.trace.attempt_details.len(),
        })),
    )
        .into_response()
}

/// #21/B：bridge 归一化流尾部合成的 usage 收尾帧（`[DONE]` 前最后一帧）。
///
/// 抽成纯函数便于行为测试钉死形状：OpenAI `chat.completion.chunk` 口径、
/// `choices` 为空数组（不再带正文）、顶层 `usage` 带三个数字；
/// `estimated=true` 时额外挂同名标记供前端画「估算」角标，上游真值时不写该键。
/// 返回完整字节串（尾帧 + `[DONE]`），前端两条流式链路的解析入口一致。
fn usage_tail_frame(id: &str, model: &str, usage: &Value, estimated: bool) -> String {
    let mut frame = serde_json::json!({
        "id": id,
        "object": "chat.completion.chunk",
        "created": chrono::Utc::now().timestamp(),
        "model": model,
        "choices": [],
        "usage": usage,
    });
    if estimated {
        frame["estimated"] = serde_json::json!(true);
    }
    format!("data: {}\n\ndata: [DONE]\n\n", frame)
}

/// #21/B：流尾 usage 的取值规则 —— **上游真值优先，缺失才自报估算**。
///
/// bridge 归一化链路的 usage 只能由后端合成：bridge 若已从上游解析到真值
/// （`ChatChunk.usage`，OpenAI include_usage 终帧 / Anthropic message_delta），
/// 原样采用且不标记；否则按「提示估算 + 输出文本估算」自报并置
/// `estimated=true`，同一数字回写给记账守卫，保证展示与扣费是同一口径。
fn resolve_tail_usage(
    upstream_usage: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
) -> (Value, bool) {
    if let Some(u) = upstream_usage {
        return (u, false);
    }
    let completion = crate::token_estimate::count_text(model, output) as u64;
    (
        serde_json::json!({
            "prompt_tokens": prompt_tokens_est,
            "completion_tokens": completion,
            "total_tokens": prompt_tokens_est + completion,
        }),
        true,
    )
}

/// #38/P1：流尾「到底发哪些字节」的决策，从 `done` 闭包里抽成纯函数。
///
/// 抽函数的唯一目的是**让「错误帧后不补 usage 尾帧」这条不变量可测**：原先它
/// 是 `futures::stream::once(async move { … })` 闭包里的 inline 判断，闭包宿主
/// 还要构造吃 `AppState` 的守卫，按本仓「带测的先例全是纯函数」的路子没法直接测。
///
/// 返回 `(待发字节, 需要回写 usage_slot 的值)`。**语义与搬动前逐字节一致**，
/// 「是否发帧」这个可观测形状一个都没改（⇒ 前端桩与 e2e 零跟进）：
/// - `errored == true` ⇒ 恰为 `data: [DONE]\n\n`，**不含 usage 帧**，也不回写。
///   错误帧自己已经带 `[DONE]` 收尾；再挂一帧估算 usage，前端会在错误气泡后面
///   显示莫名数字（前端不在 `[DONE]` 停，也不替后端兜底）——这是**显示假数字**，
///   比数字失真严重，所以这条必须由单测钉住。
/// - 否则走 [`resolve_tail_usage`]：上游真值 → `estimated` 键不写、不回写
///   （slot 里已经是真值）；估算 → 尾帧带 `estimated: true`，并把**同一份数字**
///   作为第二返回值交回调用方写 slot，保证展示与扣费同口径。
fn usage_tail_bytes(
    errored: bool,
    upstream_usage: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
    frame_id: &str,
) -> (String, Option<Value>) {
    if errored {
        return ("data: [DONE]\n\n".to_string(), None);
    }
    let (usage, estimated) = resolve_tail_usage(upstream_usage, prompt_tokens_est, model, output);
    let frame = usage_tail_frame(frame_id, model, &usage, estimated);
    // 只有估算分支需要回写：真值本来就在 slot 里，重复写一次是多余的。
    (frame, if estimated { Some(usage) } else { None })
}

/// #38 遗留口子 2：把「记账守卫喂给 [`record_chat_test_usage`] 的那份 JSON」抽成纯函数。
///
/// 原先这段决策 inline 在 `BridgeStreamGuard::drop` 里，而 `drop` 要拿 `AppState`
/// 和各 store 才能记账，与本仓「带测的全是纯函数」的先例相悖
/// ⇒ P2(b) 落的那条「断线时不再传 `Value::Null`」**当时没有单测**，钉住的只是它调用的
/// [`resolve_tail_usage`]。抽出来之后守卫臂只剩一行胶水，**形状**可以被单测钉住。
///
/// 语义**逐字节照搬搬动前**（一个分支都不改）：slot 有值 ⇒ 原样采用（上游真值、或正常收尾时
/// `usage_tail_bytes` 回写的估算，都在 slot 里，估算入参不参与）；slot 空（客户端断连，
/// `done` 闭包根本没执行）⇒ 用调用方给的 `prompt_tokens_est` 合成同一份估算。
/// 两支都带 `choices[0].message.content = 正文`，所以日志 debug 快照的可排查性不降。
fn tail_bridge_usage_json(
    slot: Option<Value>,
    prompt_tokens_est: u64,
    model: &str,
    output: &str,
) -> Value {
    // `unwrap_or_else`（惰性）：slot 有值时连估算都不该跑。
    let usage =
        slot.unwrap_or_else(|| resolve_tail_usage(None, prompt_tokens_est, model, output).0);
    serde_json::json!({
        "usage": usage,
        "choices": [{ "message": { "content": output } }],
    })
}

/// B-08：上游流中途出错时合成的标准 SSE 错误帧（`event: error` + `[DONE]`）。
///
/// 两条流包装（bridge 归一化流、透传流）共用同一形状，前端解析后以错误气泡收尾。
fn sse_error_frame(e: &dyn std::fmt::Display) -> String {
    let safe_msg = crate::error_translate::sanitize_error_message(&e.to_string());
    let err_data = serde_json::json!({
        "error": { "message": safe_msg, "type": "upstream_error", "code": "upstream_error" }
    })
    .to_string();
    format!("event: error\ndata: {err_data}\n\ndata: [DONE]\n\n")
}

/// 原生协议 chat_test 流式包装：把 channel bridge 的归一化 `ChatChunk` 序列化为
/// OpenAI SSE 帧（与数据面 /v1/chat/completions 的 wire 形状一致，前端
/// `parseSseFrame` 按 choices[0].delta 解析），并在流结束/drop 时记账。
///
/// 与 `chat_test_logged_stream` 的区别：那边透传上游原始字节流，这边是
/// bridge 归一化块（各家原生协议已在 bridge 内转成 OpenAI 方言）。
#[allow(clippy::too_many_arguments)]
fn bridge_chat_test_stream(
    inner: crate::bridge::ChatChunkStream,
    state: AppState,
    user: crate::user::User,
    channel_id: String,
    channel_name: String,
    model: String,
    request_body: Value,
    upstream_url: String,
    request_start: std::time::Instant,
    // #21/B：调用方用 `count_chat_prompt`（与数据面 / 499 同款口径）算好的
    // 提示 token 估算值，仅在流尾没有上游真 usage 时兜底合成 usage 帧。
    prompt_tokens_est: u64,
    // 截至本轮（含本轮成功）的完整尝试链：流结束时随记账一并写进请求日志，
    // AI 运维的调试面因此能看到「试过哪些渠道、各自什么错」。
    trace: ChatTestTrace,
) -> impl Stream<Item = Result<bytes::Bytes, std::convert::Infallible>> {
    // P1：登记在途请求 —— 在参数被 move 进 `BridgeStreamGuard` 之前先登记。
    // 来源标记区分普通用户聊天（user_chat）与管理员渠道调试（admin_chat_test）。
    // guard 随流存活（移进 GuardedStream），流结束/断连即注销。
    let source = if user.is_admin() {
        "admin_chat_test"
    } else {
        "user_chat"
    };
    let (_inflight_id, inflight_guard) =
        state
            .inflight
            .begin_with_source(model.clone(), true, Some(user.id.clone()), None, source);
    inflight_guard.set_channel(
        &state.inflight,
        Some(channel_id.clone()),
        Some(channel_name.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    // 输出文本累积（估算 completion tokens；含 reasoning）
    let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    let acc_for_map = acc.clone();
    let produced = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let produced_for_map = produced.clone();
    // #21/B：bridge 归一化块的 usage 字段（OpenAI include_usage 终帧 /
    // Anthropic message_delta 已在 bridge 内解析成 UsageStats）。有真值时
    // 流尾直接用真值（estimated=false），没有才自报估算。
    let usage_slot = std::sync::Arc::new(parking_lot::Mutex::new(Option::<Value>::None));
    let usage_for_map = usage_slot.clone();
    let model_for_tail = model.clone();
    let acc_for_tail = acc.clone();
    let usage_for_tail = usage_slot.clone();
    // 出错帧自带 `[DONE]` 收尾，此时不再补 usage 尾帧（避免错误气泡后面挂估算数字）
    let errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let errored_for_map = errored.clone();
    let errored_for_tail = errored.clone();
    let errored_for_guard = errored;
    // B-04：流是否**正常走完**（尾帧闭包被执行）。客户端 abort → 整个流被 drop、
    // `done` 不执行 ⇒ completed=false，守卫据此区分「正常结束」与「中途断开」。
    let completed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let completed_for_done = completed.clone();
    let completed_for_guard = completed.clone();

    let mapped = inner.map(
        move |chunk_result| -> Result<bytes::Bytes, std::convert::Infallible> {
            match chunk_result {
                Ok(chunk) => {
                    if nonempty_output(chunk.delta.content.as_deref())
                        || nonempty_output(chunk.delta.reasoning.as_deref())
                        || chunk.delta.tool_calls.as_ref().is_some_and(|calls| {
                            calls.iter().any(|call| {
                                nonempty_output(call.function_name.as_deref())
                                    || nonempty_output(call.arguments.as_deref())
                            })
                        })
                    {
                        produced_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
                    }
                    // #21/B：上游真 usage 优先留存（bridge 已归一化为 UsageStats）
                    if let Some(stats) = &chunk.usage {
                        *usage_for_map.lock() = Some(serde_json::json!({
                            "prompt_tokens": stats.prompt_tokens,
                            "completion_tokens": stats.completion_tokens,
                            "total_tokens": stats.total_tokens,
                        }));
                    }
                    let mut delta = serde_json::json!({
                        "content": chunk.delta.content.clone().unwrap_or_default(),
                    });
                    if let Some(reasoning) = &chunk.delta.reasoning {
                        crate::token_estimate::push_capped(&mut acc_for_map.lock(), reasoning);
                        delta["reasoning_content"] = Value::String(reasoning.clone());
                    }
                    if let Some(text) = &chunk.delta.content {
                        crate::token_estimate::push_capped(&mut acc_for_map.lock(), text);
                    }
                    // 工具调用增量：原样透传（与数据面口径一致），前端会忽略
                    // tool_calls 帧（只渲染 content/reasoning），但保留可调试性。
                    if let Some(tool_calls) = &chunk.delta.tool_calls {
                        delta["tool_calls"] = Value::Array(
                            tool_calls
                                .iter()
                                .map(|tc| {
                                    serde_json::json!({
                                        "index": tc.index,
                                        "id": tc.id,
                                        "type": "function",
                                        "function": {
                                            "name": tc.function_name,
                                            "arguments": tc.arguments,
                                        },
                                    })
                                })
                                .collect(),
                        );
                    }
                    let finish = chunk.finish_reason.map(|fr| match fr {
                        crate::bridge::FinishReason::Stop => "stop",
                        crate::bridge::FinishReason::Length => "length",
                        crate::bridge::FinishReason::ContentFilter => "content_filter",
                        crate::bridge::FinishReason::ToolCalls => "tool_calls",
                    });
                    let sse_data = serde_json::json!({
                        "id": chunk.id,
                        "object": "chat.completion.chunk",
                        "created": chrono::Utc::now().timestamp(),
                        "model": chunk.model,
                        "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }],
                    })
                    .to_string();
                    Ok(bytes::Bytes::from(format!("data: {sse_data}\n\n")))
                }
                Err(e) => {
                    // 与数据面同款标准 SSE 错误帧：前端解析后以错误气泡收尾
                    tracing::warn!("bridge chat_test stream error: {e}");
                    errored_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
                    Ok(bytes::Bytes::from(sse_error_frame(&e)))
                }
            }
        },
    );

    // Drop 守卫：流消费完/客户端断连时兜底记账（与 ChatTestLogGuard 同款语义）
    struct BridgeStreamGuard {
        state: AppState,
        user: crate::user::User,
        channel_id: String,
        channel_name: String,
        model: String,
        request_body: Value,
        upstream_url: String,
        request_start: std::time::Instant,
        acc: std::sync::Arc<parking_lot::Mutex<String>>,
        usage_slot: std::sync::Arc<parking_lot::Mutex<Option<Value>>>,
        // #38/P2(b)：调用方用 count_chat_prompt 算好的 prompt 估算值。
        // 客户端断连时 done 闭包根本不执行、slot 留空，守卫必须还能给出
        // 与数据面同口径的 prompt 数字（原先这里只能传 Null → 记 0）。
        prompt_tokens_est: u64,
        trace: ChatTestTrace,
        fired: std::sync::atomic::AtomicBool,
        // B-04：正常走完 / 出错 / 客户端中途断开 的判据。
        completed: std::sync::Arc<std::sync::atomic::AtomicBool>,
        errored: std::sync::Arc<std::sync::atomic::AtomicBool>,
        produced: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    impl std::ops::Drop for BridgeStreamGuard {
        fn drop(&mut self) {
            if self.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let output = self.acc.lock().clone();
            // #21/B + #38/P2(b)：展示与扣费同源，取值/形状的规则全在
            // `tail_bridge_usage_json`（纯函数、有单测钉住「断线时不再传 Null」）。
            // 这里只剩「取共享状态 → 调它 → 记账」的胶水。
            let usage_json = tail_bridge_usage_json(
                self.usage_slot.lock().clone(),
                self.prompt_tokens_est,
                &self.model,
                &output,
            );
            // Without output (including normal empty EOF) release. A client
            // disconnect only bills output already seen; upstream errors do not bill.
            let completed = self.completed.load(std::sync::atomic::Ordering::SeqCst);
            let errored = self.errored.load(std::sync::atomic::Ordering::SeqCst);
            let produced = self.produced.load(std::sync::atomic::Ordering::SeqCst);
            let (status_code, charge, error_msg) =
                stream_guard_outcome(completed, errored, produced);
            record_chat_test_usage(
                &self.state,
                &self.user,
                &self.channel_id,
                &self.channel_name,
                &self.model,
                &usage_json,
                Some(&output),
                &self.request_body,
                &self.upstream_url,
                self.request_start.elapsed().as_millis() as u64,
                &self.trace,
                status_code,
                charge,
                error_msg,
            );
        }
    }
    let guard = BridgeStreamGuard {
        state,
        user,
        channel_id,
        channel_name,
        model,
        request_body,
        upstream_url,
        request_start,
        acc: acc.clone(),
        usage_slot: usage_slot.clone(),
        prompt_tokens_est,
        trace,
        fired: std::sync::atomic::AtomicBool::new(false),
        completed: completed_for_guard,
        errored: errored_for_guard,
        produced,
    };

    let done = futures::stream::once(async move {
        // B-04：尾帧闭包只在流被正常消费到末尾时执行（客户端 abort 时整个流被
        // drop，闭包永不运行）——这里就是「正常完成」的唯一信号。
        completed_for_done.store(true, std::sync::atomic::Ordering::SeqCst);
        // #38/P1：发不发尾帧、发什么内容的决策已抽进 usage_tail_bytes（纯函数、
        // 有单测钉形状），这里只剩「取共享状态 → 调它 → 回写」的胶水。
        // errored 分支同样会先 clone 一次 slot/acc 并生成 frame_id：两者都无
        // 副作用（只读取锁、uuid 不外泄），实际发出的字节与搬动前逐字节一致。
        let (tail, writeback) = usage_tail_bytes(
            errored_for_tail.load(std::sync::atomic::Ordering::Relaxed),
            usage_for_tail.lock().clone(),
            prompt_tokens_est,
            &model_for_tail,
            &acc_for_tail.lock().clone(),
            &format!("chatcmpl-{}", uuid::Uuid::new_v4()),
        );
        if let Some(usage) = writeback {
            // 估算分支回写，记账守卫吃同一口径（展示 = 扣费，不分裂）
            *usage_for_tail.lock() = Some(usage);
        }
        Ok::<_, std::convert::Infallible>(bytes::Bytes::from(tail))
    });
    // 先记成功：chat_test 记账以 drop 守卫为准，这里只做包装
    crate::api::openai::GuardedStream {
        inner: Box::pin(mapped.chain(done)),
        _guard: guard,
        // 管理员「终止在途请求」时立刻收尾下游流
        cancel: Some(cancel_signal),
        _inflight: Some(inflight_guard),
        // 管理面渠道测试不占用网关 Key 用量额度
        _usage_lease: None,
    }
}

/// chat_test 记账：落请求日志 + usage 统计 + Prometheus 指标。
///
/// 管理员测试自己的渠道是管理职责（不扣费），普通用户聊天按次扣费
/// （结算请求开始前的预留）。token 优先取上游 usage 块；
/// 缺失时按累积文本估算。两侧都落 RequestLog——`log_body` 开启时
/// 快照含请求正文与响应正文，日志详情可回放整次对话。
#[allow(clippy::too_many_arguments)]
fn record_chat_test_usage(
    state: &AppState,
    user: &crate::user::User,
    channel_id: &str,
    channel_name: &str,
    model: &str,
    usage_json: &Value,
    accumulated_text: Option<&str>,
    request_body: &Value,
    upstream_url: &str,
    latency_ms: u64,
    trace: &ChatTestTrace,
    // Bill only output that reached the response surface; no output releases
    // the allocation even when HTTP completed normally.
    status_code: u16,
    charge: bool,
    error_msg: Option<&str>,
) {
    let (p, c) = crate::api::admin::playground::extract_usage_tokens(usage_json);
    // usage 缺失（部分流式/小模型）：按估算文本兜底
    let output_text = accumulated_text.unwrap_or("");
    let c = if c == 0 && !output_text.is_empty() {
        crate::token_estimate::count_text(model, output_text) as u64
    } else {
        c
    };

    let confirmed_cost = trace.finish_quota(charge && !user.is_admin());
    // 两侧都落日志（可追溯）；log_body 开启时挂正文快照（流式 = 累积文本）
    let debug = crate::log::LogDebugSnapshot::new(
        Some(request_body.to_string()),
        Some(if usage_json.is_null() {
            output_text.to_string()
        } else {
            usage_json.to_string()
        }),
        Some(upstream_url.to_string()),
    );
    let log = crate::log::RequestLog {
        purge_applied: trace.purge_applied,
        purge_evaluated: trace.purge_evaluated,
        purge_preset_id: trace.purge_preset_id.clone(),
        purge_match_kind: trace.purge_match_kind.clone(),
        purge_structured_appended: trace.purge_structured_appended,
        purge_skill_hits: Vec::new(),
        chat_surface: trace.chat_surface,
        special_route: None,
        upstream_request_id: None,
        id: uuid::Uuid::new_v4().to_string(),
        user_id: Some(user.id.clone()),
        key_id: Some("chat_test".to_string()),
        channel_id: Some(channel_id.to_string()),
        channel_name: Some(channel_name.to_string()),
        // 供应商（与数据面同口径）：按 channel_id 反查；渠道已删 → None。
        provider: crate::api::openai::resolve::provider_of_channel_id(state, channel_id),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: p,
        output_tokens: c,
        cost: confirmed_cost.unwrap_or(0),
        station_charge_unconfirmed: confirmed_cost.is_none(),
        channel_cost: 0,
        channel_cost_known: false,
        latency_ms,
        status_code,
        error_msg: error_msg.map(str::to_string),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: trace.request_id.clone(),
        created_at: chrono::Utc::now().timestamp(),
        candidate_channels: trace.candidate_channels.clone(),
        cache_hit: false,
        conversation: None,
        filtered_channels: trace.filtered_channels.clone(),
        selected_channel: trace.selected_channel.clone(),
        debug,
        first_response_ms: None,
        attempts: trace.attempts(),
        sensitive_hits: Vec::new(),
        phase: String::new(),
        route_config: None,
        route_truncated: 0,
        attempt_details: trace.attempt_details.clone(),
        attempt_details_truncated: 0,
        account_skips: Vec::new(),
    };
    if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("chat_test request log write failed: {e}");
    }
    // 全局 usage 统计与 Prometheus 指标（管理员也累计——上游消耗真实发生）
    state.usage_tracker.accumulate(p, c, 0, 0, 0, 0.0);
    crate::metrics::global().record_request(model, channel_id, "ok", latency_ms);
    crate::metrics::global().record_tokens(model, "prompt", p);
    crate::metrics::global().record_tokens(model, "completion", c);
}

/// chat_test 失败也落日志（不计费、不进 usage 统计）——
/// 用量日志页需能看到渠道调试的失败请求与上游错误原因。
#[allow(clippy::too_many_arguments)]
fn record_chat_test_failure(
    state: &AppState,
    user: &crate::user::User,
    channel_id: &str,
    channel_name: &str,
    model: &str,
    status_code: u16,
    upstream_error: &str,
    latency_ms: u64,
    trace: &ChatTestTrace,
) {
    let log = crate::log::RequestLog {
        purge_applied: trace.purge_applied,
        purge_evaluated: trace.purge_evaluated,
        purge_preset_id: trace.purge_preset_id.clone(),
        purge_match_kind: trace.purge_match_kind.clone(),
        purge_structured_appended: trace.purge_structured_appended,
        purge_skill_hits: Vec::new(),
        chat_surface: trace.chat_surface,
        special_route: None,
        upstream_request_id: None,
        id: uuid::Uuid::new_v4().to_string(),
        user_id: Some(user.id.clone()),
        key_id: Some("chat_test".to_string()),
        channel_id: Some(channel_id.to_string()),
        channel_name: Some(channel_name.to_string()),
        // 供应商（与数据面同口径）：按 channel_id 反查；渠道已删 → None。
        provider: crate::api::openai::resolve::provider_of_channel_id(state, channel_id),
        model: model.to_string(),
        origin_model: Some(model.to_string()),
        input_tokens: 0,
        output_tokens: 0,
        cost: 0,
        station_charge_unconfirmed: false,
        channel_cost: 0,
        channel_cost_known: false,
        latency_ms,
        status_code,
        error_msg: Some(upstream_error.chars().take(500).collect()),
        ip: None,
        client_name: crate::api::client_id::SELF_CLIENT.to_string(),
        client_version: String::new(),
        request_id: trace.request_id.clone(),
        created_at: chrono::Utc::now().timestamp(),
        candidate_channels: trace.candidate_channels.clone(),
        cache_hit: false,
        conversation: None,
        filtered_channels: trace.filtered_channels.clone(),
        selected_channel: None,
        debug: None,
        first_response_ms: None,
        attempts: trace.attempts(),
        sensitive_hits: Vec::new(),
        phase: String::new(),
        route_config: None,
        route_truncated: 0,
        attempt_details: trace.attempt_details.clone(),
        attempt_details_truncated: 0,
        account_skips: Vec::new(),
    };
    if let Err(e) = state.log_store.requests.add(log) {
        tracing::warn!("chat_test failure log write failed: {e}");
    }
}

/// 从 SSE 帧里取 OpenAI 口径的 usage 终帧内容（顶层 `usage`）。
///
/// 只认 `prompt_tokens`/`completion_tokens` 命名 —— Anthropic `message_delta`
/// 的 usage 是 `input_tokens`/`output_tokens`，`extract_usage_tokens` 读不到，
/// 若当上游真值会把计费打成 0，故此处刻意不收（维持原按文本估算口径）。
fn openai_stream_usage(frame: &Value) -> Option<Value> {
    frame
        .get("usage")
        .filter(|u| u.get("prompt_tokens").is_some() || u.get("completion_tokens").is_some())
        .cloned()
}

/// B-06：把 Anthropic 原生 SSE 字节流归一化为 OpenAI `chat.completion.chunk` SSE。
///
/// 仅用于 chat_test 的**显式 `protocol:anthropic` 透传路径**（聊天页经 B-01 已走
/// bridge，不走这里）。此前该路径原样转发 Anthropic 原生字节，前端只认
/// `delta.text`，usage / thinking / tool_use 全丢。现在经
/// [`crate::bridge::anthropic::AnthropicSseNormalizer`]（与 AnthropicBridge 流式
/// 同一份解析逻辑）归一化，输出 OpenAI chunk；上游错误/结束都补标准帧。
///
/// 返回的流 Item 类型与输入一致（`Result<Bytes, E>`），可直接喂给
/// [`chat_test_logged_stream`]（其嗅探的是 OpenAI 形状，正好匹配归一化输出）。
fn anthropic_normalize_stream<S, E>(
    mut inner: S,
    id: String,
    model: String,
) -> impl Stream<Item = Result<bytes::Bytes, E>>
where
    S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    use futures::StreamExt;
    let mut decoder = crate::sse::SseDecoder::new();
    let mut normalizer = crate::bridge::anthropic::AnthropicSseNormalizer::new(&id, &model);
    let mut out_buf = std::collections::VecDeque::<bytes::Bytes>::new();
    let mut finished = false;

    futures::stream::poll_fn(move |cx| {
        loop {
            // 先吐已生成的归一化字节
            if let Some(b) = out_buf.pop_front() {
                return std::task::Poll::Ready(Some(Ok(b)));
            }
            if finished {
                return std::task::Poll::Ready(None);
            }
            match inner.poll_next_unpin(cx) {
                std::task::Poll::Ready(Some(Ok(chunk))) => {
                    let mut produced = String::new();
                    for ev in decoder.feed(chunk.as_ref()) {
                        match ev {
                            crate::sse::SseEvent::Data(payload) => {
                                produced.push_str(&normalizer.feed(&payload));
                            }
                            crate::sse::SseEvent::Done => {
                                produced.push_str(&normalizer.finish());
                            }
                            crate::sse::SseEvent::Error(msg) => {
                                produced.push_str(&sse_error_frame(&msg));
                            }
                        }
                    }
                    if !produced.is_empty() {
                        out_buf.push_back(bytes::Bytes::from(produced));
                    }
                    // 继续循环（可能有积压/也可能要拉下一块）
                }
                std::task::Poll::Ready(Some(Err(e))) => {
                    // 上游中途断流：与其它链路同款合成错误帧，然后结束。
                    let frame = sse_error_frame(&e);
                    finished = true;
                    out_buf.push_back(bytes::Bytes::from(frame));
                    return std::task::Poll::Ready(out_buf.pop_front().map(Ok));
                }
                std::task::Poll::Ready(None) => {
                    // 流结束：补解析尾帧 + 收尾 [DONE]。
                    let mut produced = String::new();
                    match decoder.finish() {
                        Some(crate::sse::SseEvent::Data(payload)) => {
                            produced.push_str(&normalizer.feed(&payload));
                        }
                        Some(crate::sse::SseEvent::Error(msg)) => {
                            produced.push_str(&sse_error_frame(&msg));
                        }
                        _ => {}
                    }
                    produced.push_str(&normalizer.finish());
                    finished = true;
                    if !produced.is_empty() {
                        out_buf.push_back(bytes::Bytes::from(produced));
                    }
                    // 回到循环顶部吐出，或 None
                }
                std::task::Poll::Pending => return std::task::Poll::Pending,
            }
        }
    })
}

/// chat_test 流式透传包装流：边转发边累积 SSE 增量，流结束（正常或断连
/// drop）时估算 token 并落日志。
///
/// 复用数据面 [`crate::api::openai::GuardedStream`] + Drop 守卫语义：
/// 客户端断连时 hyper 中途 drop 响应体流，守卫随流 drop 兜底记账，
/// 不漏记、不重记（原子标志互斥）。
#[allow(clippy::too_many_arguments)]
fn chat_test_logged_stream<S, E>(
    inner: S,
    state: AppState,
    user: crate::user::User,
    channel_id: String,
    channel_name: String,
    model: String,
    request_body: Value,
    upstream_url: String,
    request_start: std::time::Instant,
    // 截至本轮（含本轮成功）的完整尝试链：流结束时随记账一并写进请求日志
    trace: ChatTestTrace,
) -> impl Stream<Item = Result<bytes::Bytes, E>>
where
    S: Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    // B-08：透传中途上游断流时，把 Err 转成标准 SSE 错误帧（需要 Display）。
    E: std::fmt::Display,
{
    // P1：登记在途请求 —— 在参数被 move 进 `ChatTestLogGuard` 之前先登记。
    // 来源标记区分普通用户聊天（user_chat）与管理员渠道调试（admin_chat_test）。
    // guard 随流存活（移进 GuardedStream），流结束/断连即注销。
    let source = if user.is_admin() {
        "admin_chat_test"
    } else {
        "user_chat"
    };
    let (_inflight_id, inflight_guard) =
        state
            .inflight
            .begin_with_source(model.clone(), true, Some(user.id.clone()), None, source);
    inflight_guard.set_channel(
        &state.inflight,
        Some(channel_id.clone()),
        Some(channel_name.clone()),
    );
    let cancel_signal = inflight_guard.cancel_signal();

    // SSE 行缓冲：跨 chunk 拼接完整的 data: {...} 帧
    let buf = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    // 输出文本累积（估算 completion tokens 用）
    let acc = std::sync::Arc::new(parking_lot::Mutex::new(String::new()));
    let acc_for_map = acc.clone();
    let produced = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let produced_for_map = produced.clone();
    // #21/A★：嗅探透传流的 OpenAI usage 终帧（注入 stream_options 后上游
    // 才会发）。记账此前恒传 Null 只能文本估算；嗅到真值后喂计费，数字
    // 同时变准。仅收 prompt_tokens/completion_tokens 形状——Anthropic
    // message_delta 的 usage 是 input/output_tokens 命名，extract 不消费，
    // 维持原估算口径不动。
    let usage_slot = std::sync::Arc::new(parking_lot::Mutex::new(Option::<Value>::None));
    let usage_for_map = usage_slot.clone();
    // B-04：正常走完 / 中途出错 / 客户端 abort 的判据（同 bridge 守卫语义）。
    let completed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let completed_for_tail = completed.clone();
    let completed_for_guard = completed.clone();
    let errored = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let errored_for_map = errored.clone();
    let errored_for_guard = errored;

    let mapped = inner.map(move |item| match item {
        Ok(chunk) => {
            // 解析 SSE 帧：逐行提取 data: {...} 中的增量文本
            let text = String::from_utf8_lossy(&chunk);
            let mut b = buf.lock();
            b.push_str(&text);
            let rest = b.clone();
            b.clear();
            let mut leftover = String::new();
            for line in rest.split_inclusive('\n') {
                if line.ends_with('\n') {
                    let line = line.trim_end_matches(['\n', '\r']);
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if data == "[DONE]" || data.is_empty() {
                            continue;
                        }
                        if let Ok(v) = serde_json::from_str::<Value>(data) {
                            if v.get("error").is_some_and(|error| !error.is_null())
                                || v.get("type").and_then(Value::as_str) == Some("error")
                            {
                                errored_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
                            } else if passthrough_output(&v) {
                                produced_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
                            }
                            // OpenAI 增量：choices[0].delta.content
                            if let Some(t) = v
                                .pointer("/choices/0/delta/content")
                                .and_then(|c| c.as_str())
                            {
                                crate::token_estimate::push_capped(&mut acc_for_map.lock(), t);
                            }
                            // Anthropic 增量：delta.text
                            if let Some(t) = v.pointer("/delta/text").and_then(|c| c.as_str()) {
                                crate::token_estimate::push_capped(&mut acc_for_map.lock(), t);
                            }
                            // usage 终帧（顶层 usage，OpenAI include_usage 口径）
                            if let Some(u) = openai_stream_usage(&v) {
                                *usage_for_map.lock() = Some(u);
                            }
                        }
                    }
                } else {
                    // 半行（无换行符结尾）留存到下一轮拼接
                    leftover.push_str(line);
                }
            }
            *b = leftover;
            Ok(chunk)
        }
        Err(e) => {
            // B-08：透传链路此前把上游 bytes_stream 的 Err 直接透传，axum 连接
            // 中止、前端只看到无 [DONE] 的截断正文。这里与 bridge 链路同款，合成
            // 一条标准 SSE 错误帧 + [DONE]，前端以错误气泡收尾。
            tracing::warn!("chat_test passthrough stream error: {e}");
            errored_for_map.store(true, std::sync::atomic::Ordering::Relaxed);
            Ok(bytes::Bytes::from(sse_error_frame(&e)))
        }
    });
    // B-04：尾流只在正常消费到末尾时执行（客户端 abort → 整个流 drop，不执行）。
    // 用 poll_fn 包一层：内层返回 `Ready(None)` 时置 completed，再原样结束；
    // 不发任何额外字节，也不改变 Item 类型。
    let mapped = {
        let mut inner = Box::pin(mapped);
        let mut done = false;
        futures::stream::poll_fn(move |cx| match inner.as_mut().poll_next(cx) {
            std::task::Poll::Ready(Some(item)) => std::task::Poll::Ready(Some(item)),
            std::task::Poll::Ready(None) => {
                if !done {
                    done = true;
                    completed_for_tail.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                std::task::Poll::Ready(None)
            }
            std::task::Poll::Pending => std::task::Poll::Pending,
        })
    };

    // Drop 守卫：流被 drop（正常结束消费完 / 客户端断连）时兜底记账
    struct ChatTestLogGuard {
        state: AppState,
        user: crate::user::User,
        channel_id: String,
        channel_name: String,
        model: String,
        request_body: Value,
        upstream_url: String,
        request_start: std::time::Instant,
        acc: std::sync::Arc<parking_lot::Mutex<String>>,
        usage_slot: std::sync::Arc<parking_lot::Mutex<Option<Value>>>,
        trace: ChatTestTrace,
        fired: std::sync::atomic::AtomicBool,
        completed: std::sync::Arc<std::sync::atomic::AtomicBool>,
        errored: std::sync::Arc<std::sync::atomic::AtomicBool>,
        produced: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    impl std::ops::Drop for ChatTestLogGuard {
        fn drop(&mut self) {
            if self.fired.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let output = self.acc.lock().clone();
            // 嗅到真 usage → 包装成完整响应形状（extract 读 /usage；日志
            // 快照同时保留累积文本）；没嗅到则维持 Null → 文本估算兜底。
            //
            // #38/P2 裁决 **(b)**：透传链路**不做** prompt 估算兜底（与上面
            // BridgeStreamGuard 里补齐的 bridge 链路刻意不同）：
            // - 这条流透传的是上游**已经发出去的字节**，手上没有可直接复用的
            //   请求体口径；bridge 那边能算是因为调用方本来就给了
            //   `count_chat_prompt(model, chat_req)`。
            // - 两个调用方支路（OpenAI 协议透传与 Anthropic 协议透传，
            //   见各自 handler 里 `chat_test_logged_stream(` 的调用点，**都是流式透传**）
            //   里 Anthropic 支的 usage 命名是 `input_tokens`/`output_tokens`，
            //   `openai_stream_usage` 刻意不收（收了会把计费打成 0）；要给它估
            //   prompt 就得**复刻它自己的消息序列化** ⇒ #31 同型的「复刻与真实
            //   请求体漂移」假口径风险：**一个错数比一个诚实的 0 更有害**。
            // 因此**断线（或没嗅到终帧）时日志里的 token 数仅供参考**：
            // prompt 记 0、completion 由累积文本估算。扣费不受影响——chat_test
            // 按次收费（2 额度），不看 token；记账仍在本守卫里落日志，界面没数字
            // ≠ 没落账。真要补这一口径属新需求，先过 lead（另立任务）。
            let usage_json = match self.usage_slot.lock().clone() {
                Some(u) => serde_json::json!({
                    "usage": u,
                    "choices": [{ "message": { "content": output } }],
                }),
                None => Value::Null,
            };
            // Same terminal billing policy as the native bridge, including normal empty EOF.
            let completed = self.completed.load(std::sync::atomic::Ordering::SeqCst);
            let errored = self.errored.load(std::sync::atomic::Ordering::SeqCst);
            let produced = self.produced.load(std::sync::atomic::Ordering::SeqCst);
            let (status_code, charge, error_msg) =
                stream_guard_outcome(completed, errored, produced);
            record_chat_test_usage(
                &self.state,
                &self.user,
                &self.channel_id,
                &self.channel_name,
                &self.model,
                &usage_json,
                Some(&output),
                &self.request_body,
                &self.upstream_url,
                self.request_start.elapsed().as_millis() as u64,
                &self.trace,
                status_code,
                charge,
                error_msg,
            );
        }
    }
    let guard = ChatTestLogGuard {
        state,
        user,
        channel_id,
        channel_name,
        model,
        request_body,
        upstream_url,
        request_start,
        acc: acc.clone(),
        usage_slot,
        trace,
        fired: std::sync::atomic::AtomicBool::new(false),
        completed: completed_for_guard,
        errored: errored_for_guard,
        produced,
    };

    crate::api::openai::GuardedStream {
        inner: Box::pin(mapped),
        _guard: guard,
        // 管理员「终止在途请求」时立刻收尾下游流
        cancel: Some(cancel_signal),
        _inflight: Some(inflight_guard),
        // 管理面渠道测试/Playground 不占用网关 Key 用量额度
        _usage_lease: None,
    }
}

#[cfg(test)]
mod declared_reasoning_tests {
    use super::*;

    #[test]
    fn publishes_only_explicit_protocol_levels() {
        let levels = vec!["off".into(), "high".into(), "max".into(), "max".into()];
        let user = serde_json::json!({"reasoning_levels": "user"});
        let catalog = serde_json::json!({"reasoning_levels": "modelsdev"});
        assert_eq!(
            declared_chat_reasoning_levels(ASTRA_ID, &levels, &user),
            ["high", "max"]
        );
        assert_eq!(
            declared_chat_reasoning_levels("custom-alias", &levels, &user),
            ["high"]
        );
        assert!(declared_chat_reasoning_levels(ASTRA_ID, &levels, &catalog).is_empty());
    }

    #[test]
    fn direct_astra_requires_an_exact_target_and_declared_extended_level() {
        let raw = Some("max".into());
        let effort = openai_chat_reasoning_effort(&raw, ASTRA_ID, ASTRA_ID, &["max"]);
        assert_eq!(effort, Some("max"));
        let wire = build_openai_chat_test_payload(
            ASTRA_ID,
            vec![],
            true,
            None,
            None,
            None,
            None,
            None,
            effort,
            None,
        );
        assert_eq!(wire["reasoning_effort"], serde_json::json!("max"));
        for (requested, upstream, declared) in [
            (ASTRA_ID, ASTRA_ID, &["low"][..]),
            (ASTRA_ID, "another", &["max"][..]),
            ("alias", ASTRA_ID, &["max"][..]),
        ] {
            assert_eq!(
                openai_chat_reasoning_effort(&raw, requested, upstream, declared),
                None
            );
        }
        assert_eq!(
            openai_chat_reasoning_effort(&Some("off".into()), ASTRA_ID, ASTRA_ID, &[]),
            None
        );
        assert_eq!(
            openai_chat_reasoning_effort(&Some("high".into()), "other", "other", &[]),
            Some("high")
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_chat_input_policy_checks_text_without_relying_on_the_page_hint() {
        use crate::guardrail::settings::{GuardrailRuleSpec, GuardrailRuntime, GuardrailSettings};
        let settings = GuardrailSettings {
            enabled: true,
            input_rules: vec![GuardrailRuleSpec::keyword("fixture-marker")],
            ..Default::default()
        };
        let runtime = GuardrailRuntime::compile(settings.clone());
        let mut body: ChannelChatTestRequest = serde_json::from_value(serde_json::json!({
            "message": [
                { "type": "text", "text": "fixture-" },
                { "type": "image_url", "image_url": { "url": "not-scanned" } },
                { "type": "text", "text": "marker" }
            ],
            "chat_surface": "dreamland"
        }))
        .unwrap();
        assert!(chat_input_blocked(&runtime, &body, false));
        assert!(!chat_input_blocked(&runtime, &body, true));
        body.chat_surface = None;
        assert!(chat_input_blocked(&runtime, &body, false));
        let disabled = GuardrailRuntime::compile(GuardrailSettings {
            enabled: false,
            ..settings
        });
        assert!(!chat_input_blocked(&disabled, &body, false));

        body.message = serde_json::json!([
            { "type": "image_url", "image_url": { "url": "fixture-marker" } }
        ]);
        assert!(!chat_input_blocked(&runtime, &body, false));
        body.history =
            vec![serde_json::json!({ "role": "assistant", "content": "fixture-marker" })];
        assert!(chat_input_blocked(&runtime, &body, false));
        body.history.clear();
        body.system_prompt = Some("fixture-marker".to_string());
        assert!(chat_input_blocked(&runtime, &body, false));
    }

    #[test]
    fn local_input_refusal_is_logged_without_message_text_or_an_upstream_attempt() {
        let body: ChannelChatTestRequest = serde_json::from_value(serde_json::json!({
            "message": "private fixture message",
            "chat_surface": "dreamland"
        }))
        .unwrap();
        let log = blocked_chat_input_log("viewer", "fixture-model", &body, 2);
        assert_eq!(log.status_code, 403);
        assert_eq!(log.attempts, 0);
        assert_eq!(log.cost, 0);
        assert_eq!(log.request_id.as_deref(), Some(log.id.as_str()));
        assert!(log.channel_id.is_none());
        assert_eq!(
            log.chat_surface,
            Some(crate::log::ChatLogSurface::Dreamland)
        );
        assert!(!serde_json::to_string(&log)
            .unwrap()
            .contains("private fixture message"));
    }

    /// P0：`with_system_message` —— system_prompt 有值时插到 messages 头，
    /// 且排在 history 之前；None / 空白不注入（不产生空 system 消息）。
    #[test]
    fn chat_test_policy_surface_only_web_chat_and_dreamland() {
        use crate::log::ChatLogSurface;
        assert!(!chat_test_policy_surface(None));
        assert!(chat_test_policy_surface(Some(&ChatLogSurface::WebChat)));
        assert!(chat_test_policy_surface(Some(&ChatLogSurface::Dreamland)));
        assert!(!chat_test_policy_surface(Some(&ChatLogSurface::ChatDebug)));
    }

    #[test]
    fn purge_permission_admin_always_else_group() {
        assert!(purge_permitted(true, false));
        assert!(purge_permitted(true, true));
        assert!(!purge_permitted(false, false));
        assert!(purge_permitted(false, true));
    }

    fn policy_purge_cfg() -> crate::purge::PurgeSettings {
        crate::purge::PurgeSettings {
            enabled: true,
            system_normalize: false,
            dead_zone_rewrite: true,
            synonym_enabled: false,
            structured_prompt: false,
            skill_inject: false,
            auto_preset: false,
            rewrite_rules: vec![crate::purge::RewriteRule {
                from: "坏词".to_string(),
                to: "好词".to_string(),
                enabled: true,
            }],
            ..Default::default()
        }
    }

    #[test]
    fn chat_test_policy_rewrites_web_chat_messages_and_keeps_system() {
        let gateway = crate::prompt::GatewayPrompt::default();
        let cfg = policy_purge_cfg();
        let history = vec![serde_json::json!({ "role": "assistant", "content": "上一轮" })];
        let policy = apply_chat_test_policy(
            &history,
            &serde_json::json!("坏词测试"),
            None,
            Some("你是助手"),
            "m1",
            false,
            &gateway,
            &cfg,
        );
        assert!(policy.applied.changed);
        assert!(policy.system_prompt.is_none());
        assert_eq!(policy.messages.len(), 3);
        assert_eq!(policy.messages[0]["role"], "system");
        assert_eq!(policy.messages[0]["content"], "你是助手");
        assert_eq!(policy.messages[1]["content"], "上一轮");
        assert_eq!(policy.messages[2]["content"], "好词测试");
    }

    #[test]
    fn chat_test_policy_extracts_anthropic_system_from_messages() {
        let gateway = crate::prompt::GatewayPrompt::default();
        let cfg = policy_purge_cfg();
        let history = vec![serde_json::json!({ "role": "user", "content": "坏词历史" })];
        let policy = apply_chat_test_policy(
            &history,
            &serde_json::json!("坏词本轮"),
            None,
            Some("你是助手"),
            "m1",
            true,
            &gateway,
            &cfg,
        );
        assert_eq!(policy.system_prompt.as_deref(), Some("你是助手"));
        assert_eq!(policy.messages.len(), 2);
        assert!(policy.messages.iter().all(|m| m["role"] != "system"));
        assert_eq!(policy.messages[0]["content"], "好词历史");
        assert_eq!(policy.messages[1]["content"], "好词本轮");
    }

    #[test]
    fn chat_test_policy_applies_gateway_custom_prompt() {
        let gateway = crate::prompt::GatewayPrompt {
            mode: crate::prompt::PromptMode::Custom,
            text: "网关提示".to_string(),
            ..Default::default()
        };
        let cfg = crate::purge::PurgeSettings {
            enabled: false,
            ..Default::default()
        };
        let policy = apply_chat_test_policy(
            &[],
            &serde_json::json!("hi"),
            None,
            Some("你是助手"),
            "m1",
            false,
            &gateway,
            &cfg,
        );
        assert_eq!(policy.messages.len(), 2);
        assert_eq!(policy.messages[0]["role"], "system");
        assert_eq!(policy.messages[0]["content"], "网关提示");
        assert_eq!(policy.messages[1]["content"], "hi");
    }

    /// 工具回路续跑：tool_results 非空时末条是 role:tool 结果，不再拼用户消息。
    #[test]
    fn chat_test_policy_tool_results_replace_user_tail() {
        let gateway = crate::prompt::GatewayPrompt::default();
        let cfg = policy_purge_cfg();
        let history =
            vec![serde_json::json!({ "role": "assistant", "content": "上一轮", "tool_calls": [] })];
        let tool_results = vec![serde_json::json!({
            "role": "tool",
            "tool_call_id": "call_1",
            "content": "工具结果",
        })];
        let policy = apply_chat_test_policy(
            &history,
            &serde_json::json!("不该出现的用户消息"),
            Some(&tool_results),
            None,
            "m1",
            false,
            &gateway,
            &cfg,
        );
        assert_eq!(policy.messages.len(), 2);
        assert_eq!(policy.messages[1]["role"], "tool");
        assert_eq!(policy.messages[1]["tool_call_id"], "call_1");
    }

    #[test]
    fn with_system_message_prepends_only_non_empty() {
        let history = vec![
            serde_json::json!({ "role": "user", "content": "q1" }),
            serde_json::json!({ "role": "assistant", "content": "a1" }),
            serde_json::json!({ "role": "user", "content": "q2" }),
        ];
        let out = with_system_message(&history, Some("  你是网关助手 "));
        assert_eq!(out.len(), 4);
        assert_eq!(out[0]["role"], "system");
        assert_eq!(out[0]["content"], "你是网关助手");
        // 历史顺序不被打乱
        assert_eq!(out[1]["role"], "user");
        assert_eq!(out[3]["content"], "q2");

        // None / 空白 → 原样返回，长度不变
        assert_eq!(with_system_message(&history, None).len(), 3);
        assert_eq!(with_system_message(&history, Some("   ")).len(), 3);
        assert_eq!(with_system_message(&history, Some("")).len(), 3);
    }

    #[test]
    fn website_alias_never_revives_raw_or_stale_provider_binding() {
        let temp = tempfile::tempdir().unwrap();
        let rules = crate::model::manage::ModelRules::new(Arc::new(
            crate::storage::FileStore::new(temp.path().to_path_buf()),
        ));
        rules
            .set_enabled("openai_compatible", "Supplier-ID", false)
            .unwrap();
        let bound = [("supplier-id".into(), Some("openai_compatible".into()))];
        let exclusion =
            |requested, provider, bindings: &[crate::api::openai::resolve::RoutingBinding]| {
                website_binding_exclusion(&rules, requested, "Supplier-ID", provider, bindings)
            };
        assert_eq!(exclusion("sales-alias", "openai_compatible", &bound), None);
        assert_eq!(
            exclusion("supplier-id", "openai_compatible", &[]),
            Some("model_rules_disabled")
        );
        assert_eq!(
            exclusion("sales-alias", "anthropic", &bound),
            Some("alias_provider_not_mapped")
        );
        assert_eq!(
            exclusion("sales-alias", "openai_compatible", &[]),
            Some("alias_binding_removed")
        );
    }

    /// F3 同源：调试入口选路键与数据面同深度——多跳别名 A→B→C 追到链尾；
    /// 反向对照：自环视为无映射、真环停在当前名，不 panic。
    #[test]
    fn debug_routing_model_follows_multi_hop_aliases_and_cycles() {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "aigx-chat-test-routing-{}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mapper = crate::model::ModelMapper::new(std::sync::Arc::new(
            crate::storage::FileStore::new(dir),
        ));
        mapper.set_custom("hop-a".into(), "hop-b".into()).unwrap();
        mapper
            .set_custom("hop-b".into(), "real-model-c".into())
            .unwrap();
        assert_eq!(debug_routing_model(&mapper, "hop-a"), "real-model-c");
        assert_eq!(debug_routing_model(&mapper, "plain"), "plain");
        mapper
            .set_custom("self-loop".into(), "self-loop".into())
            .unwrap();
        assert_eq!(debug_routing_model(&mapper, "self-loop"), "self-loop");
        mapper.set_custom("ring-a".into(), "ring-b".into()).unwrap();
        mapper.set_custom("ring-b".into(), "ring-a".into()).unwrap();
        assert_eq!(debug_routing_model(&mapper, "ring-a"), "ring-b");
    }

    /// B-09：三路出站 payload 都要真含 system（此前只有纯函数单测）。
    #[test]
    fn system_prompt_reaches_all_three_outbound_payloads() {
        let history = vec![serde_json::json!({ "role": "user", "content": "q" })];

        // ① OpenAI 透传：system 在 messages 头
        let msgs = with_system_message(&history, Some("sys"));
        let openai = build_openai_chat_test_payload(
            "m",
            msgs.clone(),
            false,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert_eq!(openai["messages"][0]["role"], serde_json::json!("system"));
        assert_eq!(openai["messages"][0]["content"], serde_json::json!("sys"));

        // ② 原生 bridge：归一化后 parse 出首条 Role::System
        let bridged = bridge_messages_from_values(&msgs);
        let parsed = crate::api::openai::parse_messages(Some(&Value::Array(bridged)))
            .expect("messages 应可解析");
        assert!(
            matches!(
                parsed.first().map(|m| m.role),
                Some(crate::bridge::Role::System)
            ),
            "bridge 入参首条必须是 system"
        );

        // ③ Anthropic：顶层 system 字段（不是 messages 头）
        let anthropic = apply_anthropic_system(
            serde_json::json!({ "model": "m", "messages": history }),
            Some("sys"),
        );
        assert_eq!(anthropic["system"], serde_json::json!("sys"));
        // 空白不注入
        let blank = apply_anthropic_system(serde_json::json!({}), Some("   "));
        assert!(blank.get("system").is_none());
    }

    /// B-01：协议按渠道类型兜底 —— openai 协议 + 原生协议渠道必须走 bridge，
    /// 显式 anthropic 协议仍原样透传，普通 openai 兼容渠道直连。
    #[test]
    fn should_use_bridge_by_channel_type() {
        // 账号型渠道已下线：不再走 bridge（显式调试在入口直接拒绝）
        // 账号型渠道已下线（不进候选；显式调试在入口直接报错）
        assert!(!should_use_channel_bridge(ChannelType::Account, false));
        assert!(!should_use_channel_bridge(ChannelType::Account, true));
        // openai 协议 + 原生协议渠道 → 走 bridge（B-01 的核心）
        assert!(should_use_channel_bridge(ChannelType::Anthropic, false));
        assert!(should_use_channel_bridge(ChannelType::Gemini, false));
        assert!(should_use_channel_bridge(ChannelType::Zai, false));
        // 显式 anthropic 协议 → 原样透传（不走 bridge）
        assert!(!should_use_channel_bridge(ChannelType::Anthropic, true));
        // openai 兼容渠道 → 直连透传
        assert!(!should_use_channel_bridge(
            ChannelType::OpenaiCompatible,
            false
        ));
    }

    /// B-04：流式守卫终态裁决 —— 首帧前中止不扣费 + 499；有产出扣费；出错 502。
    #[test]
    fn passthrough_usage_role_and_finish_metadata_do_not_trigger_charging() {
        assert!(!passthrough_output(
            &serde_json::json!({"usage":{"completion_tokens":1}})
        ));
        assert!(!passthrough_output(&serde_json::json!({
            "choices":[{"delta":{"role":"assistant","content":" "},"finish_reason":"stop"}]
        })));
        assert!(!passthrough_output(&serde_json::json!({
            "choices":[{"delta":{"tool_calls":[{"id":"metadata-only"}]}}]
        })));
        assert!(passthrough_output(&serde_json::json!({
            "choices":[{"delta":{"content":"delivered text"}}]
        })));
        assert!(passthrough_output(&serde_json::json!({
            "choices":[{"delta":{"reasoning_content":"delivered reasoning"}}]
        })));
        assert!(passthrough_output(&serde_json::json!({
            "choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{}"}}]}}]
        })));
    }

    #[test]
    fn stream_guard_outcome_decides_charge_and_status() {
        // 首帧前中止（未完成、未出错、无产出）→ 499，不扣
        assert_eq!(
            stream_guard_outcome(false, false, false),
            (499, false, Some("client closed before first event"))
        );
        // 有产出但未正常收尾（客户端中途 abort）→ 已消费，扣费 200
        assert_eq!(stream_guard_outcome(false, false, true), (200, true, None));
        // 正常走完 → 200 扣费
        assert_eq!(stream_guard_outcome(true, false, false), (200, false, None));
        assert_eq!(stream_guard_outcome(true, false, true), (200, true, None));
        // 出错 → 502 不扣
        assert_eq!(
            stream_guard_outcome(false, true, true),
            (502, false, Some("upstream stream error"))
        );
    }

    /// B-08：透传/bridge 流中途出错时合成标准 SSE 错误帧（含 [DONE]）。
    #[test]
    fn sse_error_frame_has_event_and_done() {
        let frame = sse_error_frame(&"upstream boom");
        assert!(frame.starts_with("event: error\n"), "帧: {frame}");
        assert!(frame.contains("\"error\""), "帧: {frame}");
        assert!(frame.ends_with("data: [DONE]\n\n"), "帧: {frame}");
        // data 行是合法 JSON（取第一段 data: 后到空行前）
        let data_line = frame
            .lines()
            .find(|l| l.starts_with("data: {"))
            .and_then(|l| l.strip_prefix("data: "))
            .expect("应含 data JSON 行");
        let v: Value = serde_json::from_str(data_line).expect("错误帧 data 必须是合法 JSON");
        assert!(v.pointer("/error/message").is_some());
    }

    /// B-03：空 model 必须 400（不再绕过白名单）；不在白名单 403。
    #[test]
    fn group_model_gate_rejects_empty_and_disallowed() {
        // 空 model → 400
        let err = group_model_gate("", |_| true).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        // 不在白名单 → 403
        let err = group_model_gate("gpt-4o", |m| m == "allowed").unwrap_err();
        assert_eq!(err.0, StatusCode::FORBIDDEN);
        // 白名单内 → 放行
        assert!(group_model_gate("gpt-4o", |m| m == "gpt-4o").is_ok());
    }

    /// B-06（非流式）：Anthropic 响应归一化 —— text/thinking/tool_use/usage。
    #[test]
    fn normalize_anthropic_response_flattens_fields() {
        let json = serde_json::json!({
            "model": "claude-x",
            "content": [
                {"type":"thinking","thinking":"想"},
                {"type":"text","text":"你好"},
                {"type":"tool_use","id":"t1","name":"search","input":{"q":1}}
            ],
            "usage": {"input_tokens": 11, "output_tokens": 7}
        });
        let d = normalize_anthropic_response(&json);
        assert_eq!(d["content"], "你好");
        assert_eq!(d["reasoning"], "想");
        assert_eq!(d["tool_calls"][0]["function"]["name"], "search");
        assert_eq!(d["tool_calls"][0]["function"]["arguments"], "{\"q\":1}");
        assert_eq!(d["usage"]["prompt_tokens"], 11);
        assert_eq!(d["usage"]["completion_tokens"], 7);
        assert_eq!(d["usage"]["total_tokens"], 18);
        // 原始字段保留
        assert_eq!(d["usage"]["input_tokens"], 11);
    }

    /// B-02：配额预检口径与扣费一致 —— 订阅池先承接、余量走钱包；
    /// total==0 视为不限量池。
    /// 造一个最小 `Channel`（failover 单测用；id/优先级可按需区分）。
    fn failover_channel(id: &str, priority: i64) -> Channel {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "name": format!("渠道 {id}"),
            "channel_type": "openai_compatible",
            "base_url": "https://upstream.example.com",
            "api_key": "sk-test",
            "priority": priority,
            "status": "enabled",
            "models": ["deepseek-chat"],
        }))
        .expect("测试渠道构造")
    }

    #[test]
    fn automatic_website_chat_excludes_unavailable_channels_and_credentials() {
        use crate::channel::circuit_breaker::FailureType;
        let dir = tempfile::tempdir().unwrap();
        let store = crate::channel::ChannelStore::new(std::sync::Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        ));

        let mut ch = failover_channel("gate-disabled", 0);
        let model = "deepseek-chat";
        assert_eq!(automatic_chat_exclusion(&store, &ch, model), None);
        ch.status = "disabled".into();
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道已禁用")
        );

        ch = failover_channel("gate-cooldown", 0);
        store.mark_cooldown(&ch.id, String::new(), 60);
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道冷却中")
        );

        store.circuit_breaker().set_enabled(true);
        ch = failover_channel("gate-breaker", 0);
        store
            .circuit_breaker()
            .record_failure(&ch.id, FailureType::AuthFailed);
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道断路器打开")
        );
        // Hard auth cooldown remains in force when the breaker is switched off.
        store.circuit_breaker().set_enabled(false);
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道限速中")
        );
        store.circuit_breaker().set_enabled(true);

        ch = failover_channel("gate-aimd", 0);
        store.aimd_on_rate_limited(&ch.id, Some(60));
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道限速中")
        );

        ch = failover_channel("gate-keys", 0);
        ch.api_keys.push(
            serde_json::from_value(serde_json::json!({
                "id": "disabled-key",
                "secret": "fixture-disabled-key",
                "status": "disabled",
            }))
            .unwrap(),
        );
        assert_eq!(
            automatic_chat_exclusion(&store, &ch, model),
            Some("渠道没有可用的凭证")
        );
        assert_eq!(chat_attempt_key(&ch, false), None);
        assert_eq!(
            chat_attempt_key(&ch, true).as_deref(),
            Some("fixture-disabled-key")
        );
    }

    #[tokio::test]
    async fn website_does_not_claim_an_untried_backup_probe() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(crate::channel::ChannelStore::new(Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        )));
        store.mark_cooldown("backup", String::new(), 0);
        let result = chat_test_failover(
            vec![
                (failover_channel("primary", 2), None),
                (failover_channel("backup", 1), None),
            ],
            "deepseek-chat",
            |_, model| model.into(),
            ChatTestTrace::default(),
            None,
            |_| None,
            Ok,
            |channel| store.claim_website_dispatch(&channel.id),
            |channel, ctx| boxed_attempt(async move { Ok(failover_success(&ctx, &channel.id)) }),
        )
        .await;
        assert!(result.success.is_some());
        assert_eq!(result.trace.selected_channel.as_deref(), Some("primary"));
        assert!(matches!(
            store.claim_website_dispatch("backup"),
            Ok(Some(_))
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn website_cancel_releases_both_dispatch_probes_and_eventual_body_owns_them() {
        use crate::channel::circuit_breaker::FailureType;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(crate::channel::ChannelStore::new(Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        )));
        store.mark_cooldown("recovery", String::new(), 0);
        store.circuit_breaker().update_params(1, 0, 1);
        store
            .circuit_breaker()
            .record_failure("recovery", FailureType::ServerError);

        let pending = chat_test_failover(
            vec![(failover_channel("recovery", 1), None)],
            "deepseek-chat",
            |_, model| model.into(),
            ChatTestTrace::default(),
            None,
            |_| None,
            Ok,
            |channel| store.claim_website_dispatch(&channel.id),
            |channel, ctx| {
                let store = Arc::clone(&store);
                boxed_attempt(async move {
                    let _context = ctx;
                    assert!(store.claim_website_dispatch(&channel.id).is_err());
                    assert!(!store.circuit_breaker().allows_read_only(&channel.id));
                    std::future::pending().await
                })
            },
        );
        assert!(tokio::time::timeout(Duration::from_secs(1), pending)
            .await
            .is_err());

        let probe = store.claim_website_dispatch("recovery").unwrap();
        assert!(probe.is_some());
        let body = hold_website_probe(futures::stream::pending::<u8>(), probe);
        assert!(store.claim_website_dispatch("recovery").is_err());
        drop(body);
        assert!(store.circuit_breaker().allows_read_only("recovery"));
        assert!(matches!(
            store.claim_website_dispatch("recovery"),
            Ok(Some(_))
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn automatic_chat_deadline_drops_slow_attempts_and_truncates_chain() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Duration;

        struct AttemptDrop(Arc<AtomicUsize>);
        impl Drop for AttemptDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }

        let drops = Arc::new(AtomicUsize::new(0));
        let mut started = Vec::new();
        let before = tokio::time::Instant::now();
        let result = chat_test_failover(
            vec![
                (failover_channel("slow-1", 3), None),
                (failover_channel("slow-2", 2), None),
                (failover_channel("never", 1), None),
            ],
            "deepseek-chat",
            |_, model| model.into(),
            ChatTestTrace::default(),
            Some((
                FailoverBudget::with_limits(3, Duration::from_secs(3)),
                Duration::from_secs(2),
            )),
            |_| None,
            Ok,
            |_| Ok(None),
            |channel, _| {
                started.push(channel.id);
                let guard = AttemptDrop(Arc::clone(&drops));
                boxed_attempt(async move {
                    let _guard = guard;
                    std::future::pending().await
                })
            },
        )
        .await;

        assert!(result.success.is_none());
        assert_eq!(started, ["slow-1", "slow-2"]);
        assert_eq!(drops.load(Ordering::SeqCst), 2);
        assert_eq!(before.elapsed(), Duration::from_secs(3));
        assert_eq!(result.trace.attempt_details.len(), 2);
        assert!(result.error.unwrap().contains("failover budget exhausted"));
    }

    #[tokio::test(start_paused = true)]
    async fn automatic_chat_attempt_cap_counts_dispatches_not_filtered_channels() {
        use std::time::Duration;
        let mut tried = Vec::new();
        let result = chat_test_failover(
            vec![
                (failover_channel("filtered", 3), None),
                (failover_channel("tries", 2), None),
                (failover_channel("not-called", 1), None),
            ],
            "deepseek-chat",
            |_, model| model.into(),
            ChatTestTrace::default(),
            Some((
                FailoverBudget::with_limits(1, Duration::from_secs(40)),
                Duration::from_secs(10),
            )),
            |_| None,
            |channel| {
                if channel.id == "filtered" {
                    Err("渠道冷却中")
                } else {
                    Ok(channel)
                }
            },
            |_| Ok(None),
            |channel, _| {
                tried.push(channel.id);
                boxed_attempt(async {
                    Err(ChatTestAttemptError::from_http_status(502, "failed".into()))
                })
            },
        )
        .await;
        assert_eq!(tried, ["tries"]);
        assert_eq!(result.trace.filtered_channels.len(), 1);
        assert_eq!(result.trace.attempt_details.len(), 1);
        assert!(result.error.unwrap().contains("failover budget exhausted"));
    }

    #[tokio::test]
    async fn automatic_chat_preflight_keeps_raw_chunks_and_rejects_empty_sse() {
        let raw = [
            bytes::Bytes::from_static(b": ping\n\n"),
            bytes::Bytes::from_static(
                b"data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
            ),
            bytes::Bytes::from_static(b"data: {\"choices\":[{\"delta\":{\"content\":"),
            bytes::Bytes::from_static(b"\"hello\"}}]}\n\n"),
            bytes::Bytes::from_static(b"data: [DONE]\n\n"),
        ];
        let input =
            futures::stream::iter(raw.clone().into_iter().map(Ok::<_, std::io::Error>)).boxed();
        let stream = preflight_chat_sse(input).await.unwrap_or_else(|_| {
            panic!("valid content following role-only frames must pass preflight")
        });
        let actual = stream.map(Result::unwrap).collect::<Vec<_>>().await;
        assert_eq!(actual, raw);

        let empty = futures::stream::iter([Ok::<_, std::io::Error>(bytes::Bytes::from_static(
            b": ping\n\ndata: [DONE]\n\n",
        ))])
        .boxed();
        let error = preflight_chat_sse(empty).await.err().unwrap();
        assert!(error.retryable);
    }

    #[tokio::test(start_paused = true)]
    async fn website_explicit_single_retries_known_overload_without_switching() {
        use std::time::Duration;
        let mut tried = Vec::new();
        let mut selected = failover_channel("preferred", 10);
        selected.failure_policy = crate::channel::ChannelFailurePolicy::RequestOnly;
        let start = tokio::time::Instant::now();
        let result = chat_test_failover(
            vec![(selected, None), (failover_channel("backup", 5), None)],
            "model",
            |_, model| model.into(),
            ChatTestTrace::default(),
            Some((
                FailoverBudget::with_limits(3, Duration::from_secs(8)),
                Duration::from_secs(4),
            )),
            |_| None,
            Ok,
            |_| Ok(None),
            |ch, ctx| {
                tried.push(ch.id.clone());
                let first = tried.len() == 1;
                boxed_attempt(async move {
                    if first {
                        Err(ChatTestAttemptError::from_http_rejection(
                            503,
                            "upstream overloaded".into(),
                            Some(Duration::from_secs(1)),
                        ))
                    } else {
                        Ok(failover_success(&ctx, &ch.id))
                    }
                })
            },
        )
        .await;
        assert!(result.success.is_some());
        assert_eq!(tried, ["preferred", "preferred"]);
        assert_eq!(start.elapsed(), Duration::from_secs(1));
        assert_eq!(result.trace.attempt_details.len(), 2);
    }

    #[tokio::test]
    async fn automatic_website_chat_rechecks_eligibility_between_outbound_attempts() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::channel::ChannelStore::new(std::sync::Arc::new(
            crate::storage::FileStore::new(dir.path().to_path_buf()),
        ));
        let mut tried = Vec::new();
        let failover = chat_test_failover(
            vec![
                (failover_channel("initial", 30), None),
                (failover_channel("goes-cold", 20), None),
                (failover_channel("ready", 10), None),
            ],
            "deepseek-chat",
            |_ch, model| model.into(),
            ChatTestTrace::default(),
            None,
            |_| None,
            |ch| match automatic_chat_exclusion(&store, &ch, "deepseek-chat") {
                Some(reason) => Err(reason),
                None => Ok(ch),
            },
            |_| Ok(None),
            |ch, ctx| {
                tried.push(ch.id.clone());
                if ch.id == "initial" {
                    store.mark_cooldown("goes-cold", String::new(), 60);
                }
                boxed_attempt(async move {
                    if ch.id == "initial" {
                        Err(ChatTestAttemptError::from_http_status(502, "failed".into()))
                    } else {
                        Ok(failover_success(&ctx, &ch.id))
                    }
                })
            },
        )
        .await;
        assert_eq!(tried, ["initial", "ready"]);
        assert_eq!(failover.trace.attempt_details.len(), 2);
        assert_eq!(failover.trace.attempt_details[1].index, 2);
        assert_eq!(failover.trace.filtered_channels[0].channel_id, "goes-cold");
        assert_eq!(failover.trace.selected_channel.as_deref(), Some("ready"));
    }

    /// 造一次「上游已受理」的成功尝试（响应体在单测里无需真发）。
    fn failover_success(ctx: &ChatTestAttemptContext, channel_id: &str) -> ChatTestSuccess {
        ChatTestSuccess {
            response: StatusCode::OK.into_response(),
            detail: ctx.detail(
                &failover_channel(channel_id, 0),
                Some(200),
                None,
                Some(ctx.started_at),
            ),
            log: None,
        }
    }

    /// ★本单主修：**第一个渠道失败、第二个成功** —— 断言最终成功，且
    /// `attempt_details` 恰好两条（失败轮 + 成功轮）。
    ///
    /// 改造前 chat_test 只挑一个渠道（`max_by_key`），第一个失败就整条请求失败
    /// （`success=None`、attempt_details 也只有一条）—— 所以这三条断言都能区分新旧。
    #[tokio::test]
    async fn chat_test_failover_switches_to_next_channel_until_success() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let mut tried: Vec<String> = Vec::new();
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            |ch: &Channel, m: &str| {
                ch.resolve_channel_mapping(m)
                    .unwrap_or_else(|| m.to_string())
            },
            ChatTestTrace::default(),
            None,
            |_id: &str| None::<String>,
            Ok,
            |_| Ok(None),
            |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried.push(ch.id.clone());
                boxed_attempt(async move {
                    if ch.id == "ch-a" {
                        // 502 = 上游可恢复错误 → 必须切下一个
                        Err(ChatTestAttemptError::from_http_status(
                            502,
                            "Upstream HTTP 502: bad gateway".to_string(),
                        ))
                    } else {
                        Ok(failover_success(&ctx, &ch.id))
                    }
                })
            },
        )
        .await;

        assert!(failover.success.is_some(), "第二个渠道成功 → 整体必须成功");
        assert_eq!(tried, vec!["ch-a", "ch-b"], "必须按 priority 降序逐个尝试");
        assert_eq!(
            failover.trace.attempt_details.len(),
            2,
            "失败轮 + 成功轮各一条明细"
        );
        assert_eq!(failover.trace.attempt_details[0].channel_id, "ch-a");
        assert_eq!(failover.trace.attempt_details[0].status, Some(502));
        assert!(failover.trace.attempt_details[0].error.is_some());
        assert_eq!(failover.trace.attempt_details[1].channel_id, "ch-b");
        assert!(failover.trace.attempt_details[1].error.is_none());
        assert_eq!(
            failover.trace.selected_channel.as_deref(),
            Some("ch-b"),
            "日志/回显渠道必须是实际成功的那个，不是第一个尝试的"
        );
        assert_eq!(failover.trace.attempts(), 2);
    }

    #[tokio::test]
    async fn automatic_request_only_does_not_replay_shared_429_on_another_channel() {
        let mut first = failover_channel("ch-a", 30);
        first.failure_policy = crate::channel::ChannelFailurePolicy::RequestOnly;
        let mut tried = Vec::new();
        let failover = chat_test_failover(
            vec![(first, None), (failover_channel("ch-b", 10), None)],
            "deepseek-chat",
            |_, model| model.to_owned(),
            ChatTestTrace::default(),
            Some(FailoverBudget::for_nonstream()),
            |_| None,
            Ok,
            |_| Ok(None),
            |ch, ctx| {
                tried.push(ch.id.clone());
                boxed_attempt(async move {
                    if ch.id == "ch-a" {
                        let err = ChatTestAttemptError::from_http_status(429, "shared 429".into());
                        Err(err)
                    } else {
                        Ok(failover_success(&ctx, &ch.id))
                    }
                })
            },
        )
        .await;
        assert_eq!(tried, ["ch-a"]);
        assert!(failover.success.is_none());
        assert_eq!(failover.trace.attempt_details[0].status, Some(429));
    }

    /// 4xx 客户端错误**不换渠道**（判据与数据面同一把刀）：
    /// 上游回 400 时立即收手，只留一条明细。
    #[tokio::test]
    async fn chat_test_failover_stops_on_client_error() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let mut tried = 0usize;
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            |ch: &Channel, m: &str| {
                ch.resolve_channel_mapping(m)
                    .unwrap_or_else(|| m.to_string())
            },
            ChatTestTrace::default(),
            None,
            |_id: &str| None::<String>,
            Ok,
            |_| Ok(None),
            |_ch: Channel, _ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried += 1;
                boxed_attempt(async move {
                    Err(ChatTestAttemptError::from_http_status(
                        400,
                        "Upstream HTTP 400: invalid request".to_string(),
                    ))
                })
            },
        )
        .await;

        assert!(failover.success.is_none());
        assert_eq!(tried, 1, "400 属客户端错误，不得继续换渠道");
        assert_eq!(failover.trace.attempt_details.len(), 1);
    }

    /// 全败时的聚合错误必须**列出试过的每个渠道与各自原因**（单渠道时保持旧文案）。
    #[tokio::test]
    async fn chat_test_failover_aggregates_every_attempt() {
        let candidates = vec![
            (failover_channel("ch-a", 30), None),
            (failover_channel("ch-b", 10), None),
        ];
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            |ch: &Channel, m: &str| {
                ch.resolve_channel_mapping(m)
                    .unwrap_or_else(|| m.to_string())
            },
            ChatTestTrace::default(),
            None,
            |_id: &str| None::<String>,
            Ok,
            |_| Ok(None),
            |ch: Channel, _ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                boxed_attempt(async move {
                    Err(ChatTestAttemptError::from_http_status(
                        503,
                        format!("Upstream HTTP 503: {}", ch.id),
                    ))
                })
            },
        )
        .await;

        assert!(failover.success.is_none());
        assert_eq!(failover.trace.attempt_details.len(), 2);
        let error = failover.error.expect("全败必须有错误文案");
        assert!(error.contains("所有 2 个候选渠道均失败"), "{error}");
        assert!(error.contains("ch-a") && error.contains("ch-b"), "{error}");
        assert!(error.contains("503"), "各自原因必须逐条列出: {error}");
    }

    /// ★本次口径：**disabled 渠道也要试**（调试入口不继承生产健康门槛）。
    ///
    /// 用户在 AI 运维点「发送」，要的是「这个模型到底能不能用」；某渠道 disabled
    /// 可能只是管理员临时关的。旧实现的 `is_enabled()` 过滤会把 39 个渠道砍到 4 个，
    /// `glm-4.7-flash` 更是只剩 1 个候选 —— 用户看到 `attempts=1` 就以为
    /// failover 没生效。这条断言钉住「禁用的渠道真的会被尝试」且 notice 如实标注。
    #[tokio::test]
    async fn chat_test_failover_tries_disabled_channel_with_notice() {
        let mut disabled = failover_channel("ch-off", 99);
        disabled.status = "disabled".to_string();
        let candidates = vec![
            (failover_channel("ch-enabled", 10), None),
            (
                disabled,
                Some(
                    "渠道已禁用（管理员已关闭）；调试入口仍按最后手段尝试，不改其状态".to_string(),
                ),
            ),
        ];
        let mut tried: Vec<String> = Vec::new();
        let failover = chat_test_failover(
            candidates,
            "deepseek-chat",
            |ch: &Channel, m: &str| {
                ch.resolve_channel_mapping(m)
                    .unwrap_or_else(|| m.to_string())
            },
            ChatTestTrace::default(),
            None,
            |_id: &str| None::<String>,
            Ok,
            |_| Ok(None),
            |ch: Channel, ctx: ChatTestAttemptContext| -> ChatTestAttemptFut {
                tried.push(ch.id.clone());
                let notice = ctx.notice.clone();
                boxed_attempt(async move {
                    if ch.id == "ch-off" {
                        // disabled 渠道也会被真实上游拒绝 —— 失败必须带 notice 留痕
                        assert!(
                            notice.as_deref().is_some_and(|n| n.contains("已禁用")),
                            "disabled 渠道的尝试必须带「已禁用」notice：{notice:?}"
                        );
                        Ok(failover_success(&ctx, &ch.id))
                    } else {
                        Err(ChatTestAttemptError::from_http_status(
                            502,
                            "Upstream HTTP 502: bad gateway".to_string(),
                        ))
                    }
                })
            },
        )
        .await;

        assert_eq!(
            tried,
            vec!["ch-enabled", "ch-off"],
            "健康渠道先试，disabled 的排后面但**必须真的被试过**"
        );
        assert!(failover.success.is_some(), "disabled 渠道也能救活这次请求");
        assert_eq!(failover.trace.attempt_details.len(), 2);
        assert!(
            failover.trace.attempt_details[1]
                .notice
                .as_deref()
                .is_some_and(|n| n.contains("已禁用")),
            "落库的 AttemptDetail 必须带「已禁用」标注"
        );
    }

    fn one_message() -> Vec<Value> {
        vec![serde_json::json!({ "role": "user", "content": "你好" })]
    }

    fn frame_of(bytes_str: &str) -> Value {
        let first = bytes_str
            .split("\n\n")
            .next()
            .and_then(|l| l.strip_prefix("data: "))
            .unwrap_or_else(|| panic!("非法 SSE 帧: {bytes_str:?}"));
        serde_json::from_str(first).unwrap_or_else(|e| panic!("帧不是合法 JSON: {e}"))
    }

    /// #21/A：流式必须注入 stream_options.include_usage，非流式不带（否则上游 400）
    #[test]
    fn stream_payload_injects_include_usage_only_when_streaming() {
        let streaming = build_openai_chat_test_payload(
            "gpt-4o",
            one_message(),
            true,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert_eq!(
            streaming["stream_options"]["include_usage"],
            serde_json::json!(true)
        );
        assert_eq!(streaming["model"], serde_json::json!("gpt-4o"));
        assert_eq!(streaming["stream"], serde_json::json!(true));

        let non_streaming = build_openai_chat_test_payload(
            "gpt-4o",
            one_message(),
            false,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        assert!(
            non_streaming.get("stream_options").is_none(),
            "非流式带 stream_options 会被上游拒绝"
        );
    }

    /// 采样参数/推理档位：有值才落字段，无值不得出现 null（上游会当非法参数）
    #[test]
    fn payload_keeps_absent_sampling_params_out_of_body() {
        let full = build_openai_chat_test_payload(
            "m",
            one_message(),
            false,
            Some(0.7),
            Some(0.9),
            Some(128),
            Some(-1.0),
            Some(0.5),
            Some("high"),
            None,
        );
        assert_eq!(full["temperature"], serde_json::json!(0.7));
        assert_eq!(full["top_p"], serde_json::json!(0.9));
        assert_eq!(full["max_tokens"], serde_json::json!(128));
        assert_eq!(full["frequency_penalty"], serde_json::json!(-1.0));
        assert_eq!(full["presence_penalty"], serde_json::json!(0.5));
        assert_eq!(full["reasoning_effort"], serde_json::json!("high"));

        let bare = build_openai_chat_test_payload(
            "m",
            one_message(),
            true,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        );
        for key in [
            "temperature",
            "top_p",
            "max_tokens",
            "frequency_penalty",
            "presence_penalty",
            "reasoning_effort",
        ] {
            assert!(bare.get(key).is_none(), "{key} 无值时不应出现在请求体");
        }
    }

    /// #21/B：bridge 归一化链路尾帧形状 —— 上游真值不带 estimated，自报估算必须带
    #[test]
    fn usage_tail_frame_shape_and_estimated_marker() {
        let usage = serde_json::json!({
            "prompt_tokens": 10,
            "completion_tokens": 5,
            "total_tokens": 15,
        });

        let estimated = usage_tail_frame("chatcmpl-test", "deepseek-chat", &usage, true);
        let mut parts = estimated.split("\n\n");
        let first = parts.next().unwrap();
        assert!(first.starts_with("data: {"), "首段应为 usage 尾帧: {first}");
        assert_eq!(
            parts.next().unwrap(),
            "data: [DONE]",
            "尾帧必须在 [DONE] 之前"
        );
        let frame = frame_of(&estimated);
        assert_eq!(frame["id"], serde_json::json!("chatcmpl-test"));
        assert_eq!(frame["object"], serde_json::json!("chat.completion.chunk"));
        assert_eq!(frame["model"], serde_json::json!("deepseek-chat"));
        assert!(frame["created"].is_number());
        // 收尾帧不再带正文增量
        assert_eq!(frame["choices"].as_array().unwrap().len(), 0);
        assert_eq!(frame["usage"]["prompt_tokens"], serde_json::json!(10));
        assert_eq!(frame["usage"]["total_tokens"], serde_json::json!(15));
        assert_eq!(frame["estimated"], serde_json::json!(true));

        let real = usage_tail_frame("chatcmpl-test", "deepseek-chat", &usage, false);
        assert!(
            frame_of(&real).get("estimated").is_none(),
            "上游真值不得标 estimated"
        );
    }

    /// 透传链路的 usage 嗅探口径：只收 OpenAI 命名（prompt/completion_tokens），
    /// Anthropic 的 input/output_tokens 维持原估算兜底，不误当上游真值
    #[test]
    fn passthrough_usage_sniff_accepts_only_openai_named_usage() {
        let openai = serde_json::json!({
            "choices": [],
            "usage": { "prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7 },
        });
        assert_eq!(
            openai_stream_usage(&openai),
            Some(serde_json::json!({
                "prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7
            }))
        );

        let anthropic = serde_json::json!({
            "type": "message_delta",
            "usage": { "input_tokens": 3, "output_tokens": 4 },
        });
        assert_eq!(openai_stream_usage(&anthropic), None);

        // 增量帧没有 usage，也不能误取
        let plain = serde_json::json!({
            "choices": [{ "index": 0, "delta": { "content": "你好" } }],
        });
        assert_eq!(openai_stream_usage(&plain), None);
    }

    /// #21/B：尾帧取值优先级 —— 上游真值覆盖估算；估算分支的口径必须是
    /// 「调用方给的 prompt 估算 + count_text(输出文本)」，且 estimated=true
    #[test]
    fn tail_usage_prefers_upstream_and_estimates_otherwise() {
        let real = serde_json::json!({
            "prompt_tokens": 999, "completion_tokens": 111, "total_tokens": 1110
        });
        let (usage, estimated) = resolve_tail_usage(Some(real.clone()), 1, "gpt-4o", "任意输出");
        assert_eq!(usage, real);
        assert!(!estimated, "上游真值不得标 estimated");

        let output = "这是一段模型输出文本，用来验证估算口径。";
        let (usage, estimated) = resolve_tail_usage(None, 120, "gpt-4o", output);
        assert!(estimated);
        let expect_completion = crate::token_estimate::count_text("gpt-4o", output) as u64;
        assert_ne!(expect_completion, 0);
        assert_eq!(usage["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            usage["completion_tokens"],
            serde_json::json!(expect_completion)
        );
        assert_eq!(
            usage["total_tokens"],
            serde_json::json!(120 + expect_completion)
        );

        // 空输出（尚未收到增量即收尾）：估算 0，但字段齐备，前端不会拿到 null
        let (usage, _) = resolve_tail_usage(None, 5, "gpt-4o", "");
        assert_eq!(usage["completion_tokens"], serde_json::json!(0));
    }

    /// #38/P1：`done` 闭包的字节级决策（抽成 `usage_tail_bytes` 后才可测）。
    /// 一支测试同时钉三件事：①错误后**只**发 `[DONE]`（不发 usage 帧、不回写）
    /// ②上游真值不带 `estimated` 且不重复回写 ③估算支带回写的必须与前端看到的同一份。
    #[test]
    fn tail_bytes_errored_emits_done_only() {
        // ① 错误帧之后：恰为 `data: [DONE]\n\n`，一字节都不能多。
        //    前端不在 `[DONE]` 处停、也不替后端兜底，多挂一帧 usage 就是让界面
        //    在错误气泡后面显示**假数字** —— 这条不变量此前前后端双裸。
        let (tail, writeback) = usage_tail_bytes(
            true,
            Some(serde_json::json!({
                "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2
            })),
            120,
            "gpt-4o",
            "半截输出",
            "chatcmpl-err",
        );
        assert_eq!(tail, "data: [DONE]\n\n");
        assert!(!tail.contains("usage"), "错误收尾不得带 usage 帧: {tail}");
        assert!(writeback.is_none(), "错误分支不得回写 slot");

        // ② 上游真值：帧内不标 estimated，且不回写（slot 里本来就是真值）
        let real = serde_json::json!({
            "prompt_tokens": 9, "completion_tokens": 4, "total_tokens": 13
        });
        let (tail, writeback) = usage_tail_bytes(
            false,
            Some(real.clone()),
            120,
            "gpt-4o",
            "输出",
            "chatcmpl-real",
        );
        let frame = frame_of(&tail);
        assert_eq!(frame["usage"], real);
        assert!(
            frame.get("estimated").is_none(),
            "上游真值不得标 estimated: {frame}"
        );
        assert_eq!(writeback, None, "真值分支不该重复回写");

        // ③ 估算支：标 estimated，且回写值必须与发出去的那帧完全同一份
        //    （展示 = 扣费，两处不能各有算法）
        let output = "这是一段用于验证估算口径的输出文本";
        let (tail, writeback) =
            usage_tail_bytes(false, None, 120, "gpt-4o", output, "chatcmpl-est");
        let frame = frame_of(&tail);
        assert_eq!(frame["estimated"], serde_json::json!(true));
        let completion = crate::token_estimate::count_text("gpt-4o", output) as u64;
        assert_ne!(completion, 0);
        assert_eq!(frame["usage"]["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            frame["usage"]["completion_tokens"],
            serde_json::json!(completion)
        );
        let written = writeback.expect("估算分支必须回写 slot");
        assert_eq!(
            written, frame["usage"],
            "回写值必须与前端看到的那份一致（不分裂口径）"
        );
    }

    /// #38 遗留口子 2：记账守卫那条臂**不再传 `Value::Null`**，并且与前端看到的
    /// 尾帧是同一份数字。`BridgeStreamGuard::drop` 本身要吃 `AppState` 没法单测，
    /// 钉它调用的纯函数 `tail_bridge_usage_json` 是唯一可行姿势（lead 2026-11-09 批准）。
    #[test]
    fn bridge_usage_json_synthesizes_prompt_when_slot_empty() {
        let model = "gpt-4o";
        let output = "这是一段用于验证守卫臂的输出文本";
        let completion = crate::token_estimate::count_text(model, output) as u64;
        assert_ne!(
            completion, 0,
            "夹具文本必须能估出非零 completion，否则下面断言是空的"
        );

        // ① 断线臂（slot 空）：prompt 用调用方估算、completion 用文本估算，
        //    且**与前端会看到的那帧 usage 同一份数字** —— 展示 = 扣费，不许两处各有算法。
        //    （P2(b) 之前这里退化成 Null ⇒ extract_usage_tokens 给 (0, 估算)，
        //      报表里 prompt 消耗被系统性低估；这条断言就是那个修复的钉子。）
        let from_guard = tail_bridge_usage_json(None, 120, model, output);
        let (tail, writeback) = usage_tail_bytes(false, None, 120, model, output, "chatcmpl-arm");
        let frame = frame_of(&tail);
        assert_eq!(
            from_guard["usage"], frame["usage"],
            "守卫合成值必须与尾帧一致：{from_guard} vs {frame}"
        );
        let written = writeback.expect("估算分支必须回写 slot");
        assert_eq!(
            from_guard["usage"], written,
            "回写值与守卫合成值必须同一份（正常收尾与断线两条路都汇到同一口径）"
        );
        assert_eq!(from_guard["usage"]["prompt_tokens"], serde_json::json!(120));
        assert_eq!(
            from_guard["usage"]["completion_tokens"],
            serde_json::json!(completion)
        );
        assert_eq!(
            from_guard["usage"]["total_tokens"],
            serde_json::json!(120 + completion)
        );

        // ② 正文仍在快照里：`record_chat_test_usage` 的 `usage_json.is_null()` 分支
        //    从此不再走，这是**有意的形状变化**（数据面 499 与 bridge 正常收尾早就是这个形状），
        //    但可排查性不许因此下降。
        assert_eq!(
            from_guard["choices"][0]["message"]["content"],
            serde_json::json!(output)
        );

        // ③ slot 有值（上游真值 / 正常收尾回写）⇒ 原样采用，估算入参完全不起作用。
        let real = serde_json::json!({
            "prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10
        });
        let kept = tail_bridge_usage_json(Some(real.clone()), 999, model, output);
        assert_eq!(kept["usage"], real, "slot 有值时估算入参不得掺进去");
        assert_eq!(
            kept["choices"][0]["message"]["content"],
            serde_json::json!(output)
        );
    }
}
