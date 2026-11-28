// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 插件 provider 设置（`/api/provider-settings` 与 `/api/plugins/provider-settings`）。
//!
//! ── 分工 ────────────────────────────────────────────────────
//! 本文件只是 HTTP 壳：参数形状校验（白名单键）、体积上限、错误形状整形。
//! **schema 校验与合并逻辑全部在 `plugin_host::provider_settings`**（T1 交付）：
//! - `snapshot()` 出全部 provider 的设置项 + 当前值 + 修订号；
//! - `configure(provider, revision, values)` 按 schema 校验并合并（CAS：
//!   revision 不符 → 409）。
//!
//! A2A 把这两个路径都指向同一个 handler（`/api/provider-settings` 是旧名，
//! `/api/plugins/provider-settings` 是插件页入口），AIGX 保持同口径。
//!
//! 另含 `POST /api/plugins/provider-settings/upstream-sync`（对齐 A2A
//! `api/plugin_provider_settings.rs:28` `sync_upstream`，body `{sourceId}`）。
//! AIGX 的提供商设置当前不声明 `upstream_version` 源，故该端点校验形状后
//! 如实返回 404（与 A2A「没有已启用插件使用该源」时同款文案）。
//!
//! ── 硬约束 ──────────────────────────────────────────────────
//! release 是 `panic=abort`：本文件零 unwrap/expect/panic。

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::plugin_host::provider_settings;

/// 设置输入上限（A2A 128 KiB）：schema 驱动的表单不会接近这个量级。
const MAX_SETTINGS_BYTES: usize = 128 * 1024;

/// 上游版本同步输入上限（A2A 16 KiB）。
const MAX_UPSTREAM_BYTES: usize = 16 * 1024;

/// 管理面路由：旧名 + 插件页入口，两个路径同一批 handler。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route(
            "/api/provider-settings",
            axum::routing::get(list).patch(configure),
        )
        .route(
            "/api/plugins/provider-settings",
            axum::routing::get(list).patch(configure),
        )
        // 上游版本号手动同步（对齐 A2A `api/plugin_provider_settings.rs:28`
        // `sync_upstream`，body `{sourceId}`）。旧名与插件页入口两个路径同款。
        .route(
            "/api/provider-settings/upstream-sync",
            axum::routing::post(sync_upstream),
        )
        .route(
            "/api/plugins/provider-settings/upstream-sync",
            axum::routing::post(sync_upstream),
        )
}

/// GET —— 全部 provider 的设置快照。
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let snapshot = provider_settings::snapshot();
    Ok(Json(json!({ "success": true, "data": snapshot })))
}

/// PATCH —— 保存某家 provider 的设置（CAS：revision 不符 → 409）。
pub async fn configure(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if body.len() > MAX_SETTINGS_BYTES {
        return Err(error_response(
            "插件设置输入过大",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    let value: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return Err(error_response(
                "请求体不是合法 JSON",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    // 只收 provider / revision / values 三个键（A2A 同口径白名单）
    if value.as_object().is_none_or(|object| {
        object
            .keys()
            .any(|key| !matches!(key.as_str(), "provider" | "revision" | "values"))
    }) {
        return Err(error_response(
            "插件设置请求格式无效",
            StatusCode::BAD_REQUEST,
        ));
    }
    match provider_settings::configure(
        value["provider"].as_str().unwrap_or(""),
        value["revision"].as_str().unwrap_or(""),
        value.get("values").unwrap_or(&Value::Null),
    )
    .await
    {
        Ok(saved) => Ok(Json(json!({ "success": true, "data": saved }))),
        Err(error) => Err(error_response(
            &error.message,
            StatusCode::from_u16(error.status_code).unwrap_or(StatusCode::BAD_REQUEST),
        )),
    }
}

/// `sourceId` 合法性（对齐 A2A `upstream_versions::valid_source_id`）。
fn valid_source_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && !matches!(raw, "__proto__" | "prototype" | "constructor")
}

/// POST `/api/plugins/provider-settings/upstream-sync` —— 手动同步某个上游
/// 客户端版本号（对齐 A2A `api/plugin_provider_settings.rs:28` `sync_upstream`）。
///
/// ── AIGX 现状（如实声明）──────────────────────────────────────────
/// A2A 的「上游版本号」是插件 `settings_schema` 里一种 `kind="upstream_version"`
/// 字段（声明 `sourceId`），宿主据官网版本清单同步。AIGX 的提供商设置
/// (`plugin_host::provider_settings`) 目前**不支持**该字段类型，因而任何 provider
/// 都不会声明上游版本源 —— 与 A2A 在「没有已启用插件使用该源」时的行为一致：
/// 校验请求形状后返回 404 + 同款文案，而不是假装同步成功。
///
/// 端点形状（路径、body `{sourceId}`、体积上限、键白名单、状态码）逐条对齐
/// 上游；主控未来给 provider_settings 接入 `upstream_version` 时，只需把本
/// handler 的 404 分支换成真实的 `sync_manual` 调用。
// `unnecessary_wraps`：当前恒走 404 分支，但保留 `Result` 以便接入真实
// `sync_manual` 后返回 `Ok` 而不改签名。
#[allow(clippy::unnecessary_wraps)]
pub async fn sync_upstream(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if body.len() > MAX_UPSTREAM_BYTES {
        return Err(error_response(
            "请求输入过大",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    let value: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return Err(error_response(
                "请求体不是合法 JSON",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    // 只收 `sourceId` 一个键（A2A 同口径白名单）。
    if value
        .as_object()
        .is_none_or(|object| object.keys().any(|key| key != "sourceId"))
    {
        return Err(error_response(
            "上游版本同步请求格式无效",
            StatusCode::BAD_REQUEST,
        ));
    }
    let source_id = value["sourceId"].as_str().unwrap_or("").trim();
    if !valid_source_id(source_id) {
        return Err(error_response(
            "上游版本同步请求格式无效",
            StatusCode::BAD_REQUEST,
        ));
    }
    // AIGX 的 provider 设置不声明 `upstream_version` 源：如实返回 404。
    Err(error_response(
        "当前没有已启用的插件使用该上游版本源",
        StatusCode::NOT_FOUND,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_limit_is_128k() {
        assert_eq!(MAX_SETTINGS_BYTES, 131_072);
    }

    /// 白名单键：多余的键一律 400（与 handler 内判定同口径）。
    fn keys_ok(value: &Value) -> bool {
        value.as_object().is_some_and(|object| {
            object
                .keys()
                .all(|key| matches!(key.as_str(), "provider" | "revision" | "values"))
        })
    }

    #[test]
    fn unknown_keys_are_rejected() {
        assert!(keys_ok(
            &json!({ "provider": "kiro", "revision": "1", "values": {} })
        ));
        assert!(!keys_ok(&json!({ "provider": "kiro", "secret": "x" })));
        assert!(!keys_ok(&json!([1, 2, 3])));
    }

    #[test]
    fn upstream_body_limit_is_16k() {
        assert_eq!(MAX_UPSTREAM_BYTES, 16 * 1024);
    }

    /// `sourceId` 字符集与保留键校验（与 A2A `valid_source_id` 同口径）。
    #[test]
    fn upstream_source_id_validation() {
        assert!(valid_source_id("antigravity-cli"));
        assert!(valid_source_id("kiro_v2"));
        assert!(!valid_source_id(""));
        assert!(!valid_source_id("a/b"));
        assert!(!valid_source_id("__proto__"));
        assert!(!valid_source_id(&"a".repeat(129)));
    }
}
