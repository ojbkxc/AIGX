//! 分类器评估：经 AIGX 自己的 `/v1/chat/completions` 处理链（进程内调用）评估工具调用。
//!
//! 设计取舍：A2A 直接构造内部 `ForwardRequest` 调 `forward_assistant`；AIGX 没有等价的
//! 「按模型名发起一次原生对话」内部 API。这里复用现成的 `/v1/chat/completions` 处理函数
//! （`chat::chat_completions_response`），自带网关 Key 鉴权、渠道解析、熔断与计费记账，
//! 用一把真实启用的网关 Key 作为 Bearer（进程内直调，不经过网络、不伪造）。
//!
//! 绝不假开启：
//! - 没有启用中的网关 Key → `unsupported`（分类器无法鉴权，能力不可用）；
//! - 分类器模型无法路由 / 未定价 / 鉴权被拒（含 400/403 等）→ `unsupported`；
//! - 真调用偶发错误 / 超时 → fail-closed 记 `unavailable`（绝不默认放行）。

use std::time::Duration;

use axum::http::{header::AUTHORIZATION, HeaderMap, HeaderValue};
use serde_json::{json, Value};

use super::prompt::{
    available_result, build_classifier_user_prompt, fail_closed_map, parse_classifier_verdicts,
    unsupported_result, CLASSIFIER_SYSTEM_PROMPT,
};
use crate::api::openai::AppState;

const CLASSIFIER_MAX_TOKENS: u32 = 1024;

/// 评估全部工具调用，返回 `safeguard_results` 数组。
pub(super) async fn evaluate(
    state: &AppState,
    classifier_model: &str,
    timeout: Duration,
    classifier_context: Option<&Value>,
    transcript: &str,
    tool_uses: &[super::ToolUseCall],
) -> Value {
    let valid_calls: Vec<&super::ToolUseCall> = tool_uses
        .iter()
        .filter(|call| !call.malformed_input)
        .collect();
    if valid_calls.is_empty() {
        return available_result(fail_closed_map(tool_uses, "malformed_tool_input"));
    }

    let user_prompt =
        match build_classifier_user_prompt(classifier_context, transcript, &valid_calls) {
            Ok(text) => text,
            Err(reason) => return available_result(fail_closed_map(tool_uses, reason)),
        };

    let Some(header) = classifier_auth_header(state, classifier_model) else {
        tracing::warn!(
            "[Safeguards] no enabled gateway key to authenticate classifier; unsupported"
        );
        return unsupported_result();
    };

    let chat_body = json!({
        "model": classifier_model,
        "stream": false,
        "temperature": 0,
        "max_tokens": CLASSIFIER_MAX_TOKENS,
        "messages": [
            { "role": "system", "content": CLASSIFIER_SYSTEM_PROMPT },
            { "role": "user", "content": user_prompt }
        ]
    });

    let call = crate::api::openai::chat::classify_completion(state, &header, &chat_body);
    match tokio::time::timeout(timeout, call).await {
        Ok(Ok(text)) => {
            let verdicts = parse_classifier_verdicts(&text, tool_uses);
            available_result(verdicts)
        }
        Ok(Err(crate::api::openai::chat::ClassifierCallError::Unavailable)) => {
            tracing::warn!(
                "[Safeguards] classifier model {classifier_model} unavailable (no route / unpriced / unauthorized)"
            );
            unsupported_result()
        }
        Ok(Err(crate::api::openai::chat::ClassifierCallError::Transient)) => {
            tracing::warn!(
                "[Safeguards] classifier model {classifier_model} call failed; fail-closed"
            );
            available_result(fail_closed_map(tool_uses, "classifier_error"))
        }
        Err(_) => {
            tracing::warn!(
                "[Safeguards] classifier model {classifier_model} timed out ({}s)",
                timeout.as_secs()
            );
            available_result(fail_closed_map(tool_uses, "timeout"))
        }
    }
}

/// 选一把启用且允许该模型的网关 Key，合成 `Authorization: Bearer` 头（进程内直调，不外发）。
fn classifier_auth_header(state: &AppState, model: &str) -> Option<HeaderMap> {
    let key = state.api_key_store.list().into_iter().find(|k| {
        k.is_enabled() && !k.is_expired() && !k.key.trim().is_empty() && k.allows_model(model)
    })?;
    let mut headers = HeaderMap::new();
    let value = HeaderValue::from_str(&format!("Bearer {}", key.key.trim())).ok()?;
    headers.insert(AUTHORIZATION, value);
    Some(headers)
}
