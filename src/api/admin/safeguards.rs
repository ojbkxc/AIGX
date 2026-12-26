//! Claude Code Auto mode 安全检查配置端点：`GET/PUT /api/safeguards`（对照 A2A v3.7.5 `api/safeguards.rs`）。
//!
//! 默认关闭；开启并指定 `classifierModel` 后，网关会对携带 `safeguards` 的 Anthropic
//! `/v1/messages` 请求执行服务器端危险工具调用评估，并把 `safeguard_results` 注入响应
//! （非流式顶层 / 流式 `message_delta.delta`），见 `crate::safeguards`。
//!
//! 诚实语义：开关打开但 `classifierModel` 为空或该模型在网关不可路由/未定价时，响应里的
//! `safeguard_results` 为 `unsupported`（能力不可用）而非「已评估未标记」——前端据此如实
//! 提示「安全检查未真正生效」，绝不假开启。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;

/// GET /api/safeguards —— 读取当前 Claude Code Auto mode 安全检查配置
pub async fn handle_get_safeguards(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(json!({
        "success": true,
        "data": crate::safeguards::read_settings(&state),
    })))
}

/// PUT /api/safeguards —— 部分更新 `{enabled?: bool, classifierModel?: string, timeoutSecs?: 5~120}`
pub async fn handle_update_safeguards(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let updated = crate::safeguards::apply_patch(&state, &body)
        .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
    Ok(Json(json!({
        "success": true,
        "data": updated,
    })))
}
