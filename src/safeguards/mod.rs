//! Claude Code Auto mode 服务器端安全检查（`safeguards` / `safeguard_results`，A2A v3.7.5 移植）。
//!
//! 轻量实现原则（与 A2A `core/safeguards` 同口径）：
//! - 默认关闭：`settings().enabled == false` 时热路径零开销（不评估、不注入、不动请求）；
//! - 仅对携带 `safeguards: [{ type: "dangerous_tool_use", ... }]` 的 Anthropic
//!   `/v1/messages` 请求生效；
//! - 上游转发前剥离请求体顶层 `safeguards` 以及 `anthropic-beta` 中的
//!   `dangerous-tool-use-2026-09-03`（保留其它 beta 标记），避免上游 400；
//! - 响应返回前调用配置的 `classifierModel`（经 AIGX 自己的 `/v1/chat/completions`
//!   渠道路由、网关 Key + 模型定价鉴权）评估所有 `tool_use`，遵循 fail-closed：
//!   任何超时、上游异常、畸形 JSON 或参数超限都不会默认放行（`not_flagged`）。
//!
//! 绝不假开启：未配置 `classifierModel` 时返回 `unsupported`；分类器模型无法路由/
//! 未定价/被拒（含 400）时返回 `unsupported`（能力不可用），其余真调用错误
//! fail-closed 记 `unavailable`。不可用时前端可据此判定「开关未真正生效」。

mod classifier;
mod prompt;
mod sse;

#[cfg(test)]
mod tests;

use std::time::Duration;

use axum::http::header::{HeaderName, HeaderValue};
use axum::http::HeaderMap;
use serde_json::{json, Map, Value};

use crate::api::openai::AppState;

pub use prompt::build_bounded_transcript;

/// 上游 `anthropic-beta` 中由网关接管的安全检查 beta 标记。
pub(crate) const BETA_FLAG: &str = "dangerous-tool-use-2026-09-03";
/// 安全检查结果类型。
pub(crate) const SAFEGUARD_TYPE: &str = "dangerous_tool_use";

/// KV 键：与 A2A `claudeAutoModeSafeguards` 同键，便于运维对照。
const KV_SAFEGUARDS: &str = "claudeAutoModeSafeguards";
const DEFAULT_TIMEOUT_SECS: u64 = 20;
const MIN_TIMEOUT_SECS: u64 = 5;
const MAX_TIMEOUT_SECS: u64 = 120;
const MAX_MODEL_LEN: usize = 256;

// ── 配置（KV 持久化，缺省默认 + 环境变量兜底） ──────────────────────────

fn env_bool(name: &str) -> Option<bool> {
    let raw = std::env::var(name).ok()?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn env_classifier_model() -> Option<String> {
    let raw = std::env::var("AIGX_SAFEGUARDS_CLASSIFIER_MODEL").ok()?;
    validate_classifier_model(&raw)
        .ok()
        .filter(|s| !s.is_empty())
}

fn env_timeout_secs() -> Option<u64> {
    let raw = std::env::var("AIGX_SAFEGUARDS_TIMEOUT_SECS").ok()?;
    validate_timeout_secs(raw.trim().parse::<u64>().ok()?).ok()
}

fn env_fallback() -> Value {
    json!({
        "enabled": env_bool("AIGX_SAFEGUARDS_ENABLED").unwrap_or(false),
        "classifierModel": env_classifier_model().unwrap_or_default(),
        "timeoutSecs": env_timeout_secs().unwrap_or(DEFAULT_TIMEOUT_SECS),
    })
}

/// 规范化单个配置对象（缺字段回落 `fallback`，非法字段忽略回落）。
fn normalize(raw: Option<&Value>, fallback: &Value) -> Value {
    let obj = raw.and_then(Value::as_object);
    let enabled = obj
        .and_then(|o| o.get("enabled"))
        .and_then(Value::as_bool)
        .or_else(|| fallback.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false);
    let classifier_model = obj
        .and_then(|o| o.get("classifierModel"))
        .and_then(Value::as_str)
        .and_then(|s| validate_classifier_model(s).ok())
        .or_else(|| {
            fallback
                .get("classifierModel")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let timeout_secs = obj
        .and_then(|o| o.get("timeoutSecs"))
        .and_then(int_in_range)
        .or_else(|| fallback.get("timeoutSecs").and_then(int_in_range))
        .unwrap_or(DEFAULT_TIMEOUT_SECS);
    json!({
        "enabled": enabled,
        "classifierModel": classifier_model,
        "timeoutSecs": timeout_secs,
    })
}

fn int_in_range(value: &Value) -> Option<u64> {
    let n = value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|f| f.fract() == 0.0)
            .map(|f| f as u64)
    })?;
    (MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS)
        .contains(&n)
        .then_some(n)
}

/// 校验分类器模型：trim 后不超过 256 字符、不含控制字符。
fn validate_classifier_model(model: &str) -> Result<String, String> {
    let trimmed = model.trim();
    if trimmed.chars().count() > MAX_MODEL_LEN || trimmed.chars().any(char::is_control) {
        return Err(format!(
            "classifierModel 不能超过 {MAX_MODEL_LEN} 个字符或包含控制字符"
        ));
    }
    Ok(trimmed.to_string())
}

/// 校验超时秒数：5~120 的整数。
fn validate_timeout_secs(secs: u64) -> Result<u64, String> {
    if !(MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS).contains(&secs) {
        return Err(format!(
            "timeoutSecs 必须是 {MIN_TIMEOUT_SECS}~{MAX_TIMEOUT_SECS} 的整数"
        ));
    }
    Ok(secs)
}

fn store(state: &AppState) -> &crate::storage::FileStore {
    &state.scheduled_task_store
}

/// 读取当前生效配置（KV > 环境变量兜底 > 默认关闭）。
pub fn read_settings(state: &AppState) -> Value {
    let raw = store(state).get::<Value>(KV_SAFEGUARDS).ok().flatten();
    normalize(raw.as_ref(), &env_fallback())
}

/// 部分更新：`enabled` / `classifierModel` / `timeoutSecs`（缺省保持原值）。
///
/// 返回更新后的完整配置；校验失败返回人读错误（由调用方转 400）。
pub fn apply_patch(state: &AppState, patch: &Value) -> Result<Value, String> {
    let current = read_settings(state);
    let Some(obj) = patch.as_object() else {
        return Err("请求体必须是 JSON 对象".to_string());
    };
    let mut next = current.clone();
    let next_obj = next
        .as_object_mut()
        .ok_or_else(|| "安全检查配置形状异常".to_string())?;
    if let Some(value) = obj.get("enabled") {
        let enabled = value
            .as_bool()
            .ok_or_else(|| "enabled 必须是 true 或 false".to_string())?;
        next_obj.insert("enabled".to_string(), json!(enabled));
    }
    if let Some(value) = obj.get("classifierModel") {
        let raw = value
            .as_str()
            .ok_or_else(|| "classifierModel 必须是字符串".to_string())?;
        next_obj.insert(
            "classifierModel".to_string(),
            json!(validate_classifier_model(raw)?),
        );
    }
    if let Some(value) = obj.get("timeoutSecs") {
        let secs = int_in_range(value).ok_or_else(|| {
            format!("timeoutSecs 必须是 {MIN_TIMEOUT_SECS}~{MAX_TIMEOUT_SECS} 的整数")
        })?;
        next_obj.insert("timeoutSecs".to_string(), json!(secs));
    }
    store(state)
        .put(KV_SAFEGUARDS, &next)
        .map_err(|e| format!("保存安全检查配置失败：{e}"))?;
    Ok(next)
}

/// 热路径便捷读取：返回 `(enabled, classifier_model, timeout_secs)`。
pub fn snapshot(state: &AppState) -> (bool, String, u64) {
    let s = read_settings(state);
    let enabled = s.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let model = s
        .get("classifierModel")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let secs = s
        .get("timeoutSecs")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_TIMEOUT_SECS);
    (enabled, model, secs)
}

// ── 请求准备（剥离 + 计划） ────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq)]
pub struct ToolUseCall {
    pub id: String,
    pub name: String,
    pub input: Value,
    pub malformed_input: bool,
}

/// 一次请求的安全检查计划：携带分类器模型、超时与有界对话摘录，响应返回前评估。
#[derive(Clone)]
pub struct SafeguardPlan {
    state: AppState,
    classifier_model: String,
    timeout_secs: u64,
    transcript: String,
    classifier_context: Option<Value>,
}

/// 若开关开启且请求携带 `dangerous_tool_use` safeguard：
/// 1. 在原地剥离 `body["safeguards"]`（上游不认该字段，保留会触发 400）；
/// 2. 返回本次请求的 [`SafeguardPlan`]，供响应返回前评估并注入 `safeguard_results`。
///
/// 关于 `anthropic-beta`：`dangerous-tool-use-2026-09-03` 在 AIGX 里从不被转发——
/// `handle_messages` 的 `headers` 只用于鉴权/来源识别，bridge 构造的上游请求不带
/// 客户端 `anthropic-beta`。故这里**不**对 header 做无条件改写（无实际作用却动头，
/// 属误导）；[`strip_safeguard_beta_header`] 作为 A2A 同口径纯函数保留并单测，供未来
/// 真正转发 `anthropic-beta` 的端点复用。`headers` 参数保留以对齐 A2A 调用形态。
pub fn prepare_request(
    state: &AppState,
    body: &mut Value,
    headers: &mut HeaderMap,
) -> Option<SafeguardPlan> {
    let (enabled, classifier_model, timeout_secs) = snapshot(state);
    if !enabled {
        return None;
    }
    let classifier_context = extract_dangerous_tool_use_context(body)?;
    let transcript = build_bounded_transcript(body.get("messages"));
    if let Some(obj) = body.as_object_mut() {
        obj.remove("safeguards");
    }
    strip_safeguard_beta_header(headers);
    Some(SafeguardPlan {
        state: state.clone(),
        classifier_model,
        timeout_secs,
        transcript,
        classifier_context,
    })
}

fn extract_dangerous_tool_use_context(body: &Value) -> Option<Option<Value>> {
    let items = body.get("safeguards")?.as_array()?;
    let matched = items.iter().find(|item| {
        item.get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind == SAFEGUARD_TYPE)
    })?;
    Some(matched.get("classifier_context").cloned())
}

/// 仅从 `anthropic-beta` 头中剥离 beta 标记，保留其余 beta（逗号分隔）。
pub fn strip_safeguard_beta_header(headers: &mut HeaderMap) {
    let beta_name = HeaderName::from_static("anthropic-beta");
    let mut kept_tokens: Vec<String> = Vec::new();
    let mut saw_header = false;
    for value in headers.get_all(&beta_name) {
        saw_header = true;
        if let Ok(text) = value.to_str() {
            for token in text.split(',') {
                let trimmed = token.trim();
                if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case(BETA_FLAG) {
                    kept_tokens.push(trimmed.to_string());
                }
            }
        }
    }
    if !saw_header {
        return;
    }
    headers.remove(&beta_name);
    if !kept_tokens.is_empty() {
        if let Ok(joined) = HeaderValue::from_str(&kept_tokens.join(",")) {
            headers.insert(beta_name, joined);
        }
    }
}

/// 从 Anthropic Message 的 `content` 中提取所有 `tool_use` 块。
pub fn extract_tool_uses_from_message(message: &Value) -> Vec<ToolUseCall> {
    let Some(blocks) = message.get("content").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut calls = Vec::new();
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_use") {
            continue;
        }
        let id = block
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }
        let name = block
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
        calls.push(ToolUseCall {
            id,
            name,
            input,
            malformed_input: false,
        });
    }
    calls
}

impl SafeguardPlan {
    /// 评估全部 `tool_use`，返回 `safeguard_results` 数组（fail-closed）。
    pub async fn evaluate(&self, tool_uses: &[ToolUseCall]) -> Value {
        let model = self.classifier_model.trim();
        if model.is_empty() {
            return prompt::unsupported_result();
        }
        if tool_uses.is_empty() {
            return prompt::available_result(Map::new());
        }
        classifier::evaluate(
            &self.state,
            model,
            Duration::from_secs(self.timeout_secs),
            self.classifier_context.as_ref(),
            &self.transcript,
            tool_uses,
        )
        .await
    }

    /// 非流式 Anthropic Message JSON：评估 `content` 中的所有 `tool_use` 并注入顶层 `safeguard_results`。
    pub async fn inject_non_streaming(&self, response: &mut Value) {
        let tool_uses = extract_tool_uses_from_message(response);
        let results = self.evaluate(&tool_uses).await;
        if let Some(obj) = response.as_object_mut() {
            obj.insert("safeguard_results".to_string(), results);
        }
    }

    /// 未拿到上游响应（上游错误 / 预算耗尽等终态错误）：在错误体顶层注入
    /// `safeguard_results`（无可用 tool_use → 空 `available`），对齐 A2A 在错误出口
    /// 也注入的状态语义。沿用与 [`Self::evaluate`] 相同的「分类器未配置 → `unsupported`」规则：
    /// 配置了分类器但本次没有工具调用可评估时，直接返回 `available` 空表，不触发上游调用。
    pub async fn inject_error_results(&self, error_body: &mut Value) {
        let results = if self.classifier_model.trim().is_empty() {
            prompt::unsupported_result()
        } else {
            prompt::available_result(Map::new())
        };
        if let Some(obj) = error_body.as_object_mut() {
            obj.insert("safeguard_results".to_string(), results);
        }
    }
}

/// 用安全检查计划包装 Anthropic SSE `Response`：保持原有状态码与响应头（Content-Type、
/// Cache-Control 等），替换 body 为注入 `safeguard_results` 后的字节流（基于 `Bytes` 帧，
/// 不依赖 axum `Event` 私有字段；上游 `GuardedStream` 仍由该字节流持有并在丢弃时释放）。
pub fn wrap_sse_response(
    plan: SafeguardPlan,
    response: axum::response::Response,
) -> axum::response::Response {
    let (parts, body) = response.into_parts();
    let stream = body.into_data_stream();
    let wrapped = sse::wrap_anthropic_sse_bytes(plan, stream);
    let mut out =
        axum::response::Response::from_parts(parts, axum::body::Body::from_stream(wrapped));
    out.headers_mut().remove(axum::http::header::CONTENT_LENGTH);
    out
}
