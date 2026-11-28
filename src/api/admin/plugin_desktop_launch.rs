// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 本机客户端启动/凭证切换（`/api/plugins/desktop-launch/*`）。
//!
//! 对齐上游 `api/plugin_desktop_launch.rs`：九个端点，请求体形状逐字段一致
//! （含 3.6.1 的 `Configure.path: Option` 与 `args`）。
//!
//! ── 平台边界（如实声明）───────────────────────────────────────────
//! 上游这套端点要求**桌面壳**（Tauri）+ 本机回环来源 + `x-panel-token` 管理
//! 会话；AIGX 是无界面网关服务，不具备这些条件。因此：
//! - 端点**真实注册**（不是 404），能力也列入 `SERVED_CAPABILITIES`；
//! - 被调用时统一返回 409 + 明确文案「AIGX 网关不是桌面宿主，本机客户端启动
//!   仅在桌面端可用」，而不是假装成功或静默不服务。
//!
//! ── 硬约束 ──────────────────────────────────────────────────────
//! release 是 `panic=abort`：本文件零 unwrap/expect/panic。
//!
//! ── 接线 ────────────────────────────────────────────────────────
//! 本文件的 `router()` 由主控在 `main.rs` 合并（路由清单见交付汇报）。注册前
//! 所有入口对本 crate 均无引用，故整文件放行未使用告警（与 `src/desktop_launch.rs`
//! 同口径）；主控接线后可删除本行。
#![allow(dead_code)]

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::plugin_host::wasm::desktop_launch::operations;

/// 请求体上限（与上游 8192 一致）。
const MAX_BODY_BYTES: usize = 8192;
/// 管理面路由（全部挂鉴权）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route(
            "/api/plugins/desktop-launch/pending",
            axum::routing::get(pending),
        )
        .route(
            "/api/plugins/desktop-launch/recovery-prepare",
            axum::routing::post(recovery_prepare),
        )
        .route(
            "/api/plugins/desktop-launch/prepare",
            axum::routing::post(prepare),
        )
        .route(
            "/api/plugins/desktop-launch/confirm",
            axum::routing::post(confirm),
        )
        .route(
            "/api/plugins/desktop-launch/status",
            axum::routing::get(status),
        )
        .route(
            "/api/plugins/desktop-launch/cancel",
            axum::routing::post(cancel),
        )
        .route(
            "/api/plugins/desktop-launch/retry-start",
            axum::routing::post(retry_start),
        )
        .route(
            "/api/plugins/desktop-launch/restore",
            axum::routing::post(restore),
        )
        .route(
            "/api/plugins/desktop-launch/settings",
            axum::routing::post(settings).patch(configure),
        )
}

/// `status`/`cancel` 的请求参数；因出现在 `pub` handler 签名里，须为 `pub`。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Intent {
    intent: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RetryStart {
    intent: String,
    #[serde(default)]
    restart_confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Confirm {
    intent: String,
    confirmed: bool,
    #[serde(default)]
    restart_confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    backup: String,
}

/// 解析受限 JSON 请求体（空体/超限/格式错都转成 400 文案）。
fn parse<T: for<'de> Deserialize<'de>>(body: &Bytes) -> Result<T, (StatusCode, Json<Value>)> {
    if body.is_empty() || body.len() > MAX_BODY_BYTES {
        return Err(error_response(
            "本机启动请求过大或为空",
            StatusCode::BAD_REQUEST,
        ));
    }
    serde_json::from_slice(body).map_err(|_| {
        error_response(
            "本机启动请求字段无效或存在重复字段",
            StatusCode::BAD_REQUEST,
        )
    })
}

/// 统一出口：成功 → 200 `{success,data}`；失败 → 409 + 文案。
///
/// AIGX 上所有操作都返回 `PLATFORM_UNSUPPORTED`（见模块头），因此这里就是
/// 409 出口；保留 `Ok` 分支是为了主控在桌面宿主上接通真实实现后零改动。
fn response(result: Result<Value, String>) -> (StatusCode, Json<Value>) {
    match result {
        Ok(value) => (
            StatusCode::OK,
            Json(json!({ "success": true, "data": value })),
        ),
        Err(message) => error_response(&message, StatusCode::CONFLICT),
    }
}

pub async fn pending(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(response(operations::pending()))
}

pub async fn recovery_prepare(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: Recovery = parse(&body)?;
    Ok(response(operations::recovery_prepare(input.backup)))
}

pub async fn prepare(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let selection: operations::PrepareSelection = parse(&body)?;
    Ok(response(operations::prepare(selection)))
}

pub async fn confirm(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: Confirm = parse(&body)?;
    if !input.confirmed {
        return Err(error_response(
            "请确认本次切换凭证并启动客户端",
            StatusCode::BAD_REQUEST,
        ));
    }
    Ok(response(operations::confirm(
        input.intent,
        input.restart_confirmed,
    )))
}

pub async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(input): Query<Intent>,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(response(operations::status(&input.intent)))
}

pub async fn cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: Intent = parse(&body)?;
    Ok(response(operations::cancel(&input.intent)))
}

pub async fn retry_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: RetryStart = parse(&body)?;
    Ok(response(operations::retry_start(
        input.intent,
        input.restart_confirmed,
    )))
}

pub async fn restore(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: Confirm = parse(&body)?;
    Ok(response(operations::restore(input.intent, input.confirmed)))
}

pub async fn settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let selection: operations::Selection = parse(&body)?;
    Ok(response(operations::settings(selection)))
}

pub async fn configure(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let input: operations::Configure = parse(&body)?;
    Ok(response(operations::configure(
        input.selection,
        input.path,
        input.args,
        &input.revision,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_limit_is_8k() {
        assert_eq!(MAX_BODY_BYTES, 8192);
    }

    /// `Configure` 接受 3.6.1 形状：`path` 可缺省（Option）、`args` 可给出。
    #[test]
    fn configure_accepts_optional_path_and_args() {
        let body = Bytes::from(
            json!({
                "selection": {"provider": "p", "account": "a", "client": "c"},
                "args": "--remote-debugging-port=0",
                "revision": "r1"
            })
            .to_string(),
        );
        let parsed: operations::Configure = parse(&body).expect("parse");
        assert!(parsed.path.is_none());
        assert_eq!(parsed.args.as_deref(), Some("--remote-debugging-port=0"));
    }

    /// 空体/超限 → 400。
    #[test]
    fn empty_or_oversize_body_rejected() {
        let empty = Bytes::new();
        assert!(parse::<Intent>(&empty).is_err());
        let big = Bytes::from(vec![b'a'; MAX_BODY_BYTES + 1]);
        assert!(parse::<Intent>(&big).is_err());
    }

    /// 所有操作在 AIGX 上都是 409 + 平台不支持文案。
    #[test]
    fn operations_return_conflict_on_gateway() {
        let (status, Json(value)) = response(operations::status("i"));
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(value["success"], false);
        assert!(value["error"]
            .as_str()
            .is_some_and(|text| text.contains("桌面宿主")));
    }
}
