//! IP 黑名单与防爆破管理 API（对齐 Agent2API v3.7.5 `/api/panel/ip-blacklist*`）。
//!
//! 数据与规则真源在 [`crate::ip::ban::IpBanStore`]（持久化到 FileStore KV）：
//! - `enabled` / `maxFailures` / `banMinutes` 与「安全策略」（`config.security` 的
//!   `lockout_enabled` / `fail_threshold` / `lock_minutes`）同源落配置，两个面板不分裂；
//! - 封禁条目（含精确过期时间、来源 manual/auto、递增次数）持久化保存，重启不丢；
//! - 手动解封 / 全部解封同时清理旧的进程内 `login_failures` 计数。

use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde_json::{json, Value};
use std::net::SocketAddr;

use super::common::{error_response, update_admin_config, verify_admin};
use crate::api::openai::AppState;
use crate::ip::ban::{MAX_BAN_MINUTES, MAX_MAX_FAILURES, MIN_BAN_MINUTES, MIN_MAX_FAILURES};

fn request_client_ip(
    headers: &HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
) -> Option<String> {
    crate::api::common::extract_client_ip(headers)
        .or_else(|| connect.map(|c| c.0.ip().to_string()))
        .filter(|s| !s.trim().is_empty())
}

fn persist_or_bad_request(message: String) -> (StatusCode, Json<Value>) {
    if message.starts_with("保存 IP 黑名单失败") {
        error_response(&message, StatusCode::INTERNAL_SERVER_ERROR)
    } else {
        error_response(&message, StatusCode::BAD_REQUEST)
    }
}

/// GET /api/panel/ip-blacklist
pub async fn handle_get_ip_blacklist(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let client_ip = request_client_ip(&headers, connect);
    let config = state.config_manager.get().await;
    Ok(Json(json!({
        "success": true,
        "data": state.ip_ban_store.snapshot(client_ip, &config.security),
    })))
}

/// PUT /api/panel/ip-blacklist/settings
pub async fn handle_update_ip_blacklist_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if !body.is_object() {
        return Err(error_response(
            "请求体必须是 JSON 对象",
            StatusCode::BAD_REQUEST,
        ));
    }
    if let Some(max_failures) = body.get("maxFailures").and_then(Value::as_u64) {
        if !(u64::from(MIN_MAX_FAILURES)..=u64::from(MAX_MAX_FAILURES)).contains(&max_failures) {
            return Err(error_response(
                &format!("连续失败次数必须在 {MIN_MAX_FAILURES}–{MAX_MAX_FAILURES} 之间"),
                StatusCode::BAD_REQUEST,
            ));
        }
    }
    if let Some(ban_minutes) = body.get("banMinutes").and_then(Value::as_u64) {
        if !(MIN_BAN_MINUTES..=MAX_BAN_MINUTES).contains(&ban_minutes) {
            return Err(error_response(
                &format!("基础封禁时长必须在 {MIN_BAN_MINUTES}–{MAX_BAN_MINUTES} 分钟之间"),
                StatusCode::BAD_REQUEST,
            ));
        }
    }

    // 先更新本模块扩展项（内部同样先校验 scope 再落盘），再同步安全策略三字段。
    state
        .ip_ban_store
        .update_extras(&body)
        .map_err(persist_or_bad_request)?;

    let enabled = body.get("enabled").and_then(Value::as_bool);
    let max_failures = body
        .get("maxFailures")
        .and_then(Value::as_u64)
        .map(|v| v as u32);
    let ban_minutes = body.get("banMinutes").and_then(Value::as_u64);
    let config = update_admin_config(&state, &headers, move |cfg| {
        if let Some(v) = enabled {
            cfg.security.lockout_enabled = v;
        }
        if let Some(v) = max_failures {
            cfg.security.fail_threshold = v;
        }
        if let Some(v) = ban_minutes {
            cfg.security.lock_minutes = v;
        }
        cfg.security = cfg.security.normalized();
        Ok(())
    })
    .await?;
    crate::config::set_security_policy(
        config.security.lockout_enabled,
        config.security.fail_threshold,
        config.security.rate_limit_per_minute,
    );

    let client_ip = request_client_ip(&headers, connect);
    Ok(Json(json!({
        "success": true,
        "data": state.ip_ban_store.snapshot(client_ip, &config.security),
    })))
}

/// POST /api/panel/ip-blacklist/ban
pub async fn handle_ban_ip(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let ip = body.get("ip").and_then(Value::as_str).unwrap_or("");
    let duration_minutes = body.get("durationMinutes").and_then(Value::as_u64);
    let reason = body.get("reason").and_then(Value::as_str);
    let requester_ip = request_client_ip(&headers, connect);
    state
        .ip_ban_store
        .ban_ip(ip, duration_minutes, reason, requester_ip.as_deref())
        .map_err(persist_or_bad_request)?;

    let config = state.config_manager.get().await;
    Ok(Json(json!({
        "success": true,
        "data": state.ip_ban_store.snapshot(requester_ip, &config.security),
    })))
}

/// POST /api/panel/ip-blacklist/unban
pub async fn handle_unban_ip(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let ip = body.get("ip").and_then(Value::as_str).unwrap_or("");
    let normalized = crate::ip::ban::normalize_ip_str(ip);
    state
        .ip_ban_store
        .unban_ip(ip)
        .map_err(persist_or_bad_request)?;
    if let Some(key) = normalized {
        state.login_failures.remove(&key).await;
    }

    let client_ip = request_client_ip(&headers, connect);
    let config = state.config_manager.get().await;
    Ok(Json(json!({
        "success": true,
        "data": state.ip_ban_store.snapshot(client_ip, &config.security),
    })))
}

/// POST /api/panel/ip-blacklist/clear
pub async fn handle_clear_ip_blacklist(
    State(state): State<AppState>,
    headers: HeaderMap,
    connect: Option<ConnectInfo<SocketAddr>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    state
        .ip_ban_store
        .clear_all()
        .map_err(persist_or_bad_request)?;
    state.login_failures.invalidate_all();

    let client_ip = request_client_ip(&headers, connect);
    let config = state.config_manager.get().await;
    Ok(Json(json!({
        "success": true,
        "data": state.ip_ban_store.snapshot(client_ip, &config.security),
    })))
}
