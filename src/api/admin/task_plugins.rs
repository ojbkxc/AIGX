// Ported from Agent2API v3.6.0 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//!
//! 定时任务类插件管理接口：`/api/task-plugins*`。
//!
//! 对齐上游 `api/task_plugins.rs`：插件列表（含官方商店快照与可更新项）、
//! 新建/编辑/删除、导入（ZIP 或单文件脚本）、商店安装、单文件解析、编辑器
//! 试跑、导出干净单文件、启停与通知授权。全部走 `verify_admin`。
//!
//! ## 接线状态
//! `router()` 由主控在 `main.rs` 统一接线（本分支不改路由注册）。接线前 handler
//! 尚未被调用，暂以 `#![allow(dead_code)]` 抑制未接线告警；接线后应移除该行。
#![allow(dead_code)]

use std::collections::BTreeMap;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use base64::Engine;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::task_plugins::{scheduler, store, store_remote, types};

/// 插件输入上限（脚本 256 KB + 声明，留余量）。
const MAX_PLUGIN_BYTES: usize = 512 * 1024;

/// 管理面路由（全部挂鉴权）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route("/api/task-plugins", axum::routing::get(list).post(create))
        .route(
            "/api/task-plugins/import",
            axum::routing::post(import_plugin),
        )
        .route(
            "/api/task-plugins/install-store",
            axum::routing::post(install_store),
        )
        .route("/api/task-plugins/parse", axum::routing::post(parse_script))
        .route("/api/task-plugins/preview", axum::routing::post(preview))
        .route(
            "/api/task-plugins/:id",
            axum::routing::put(update)
                .patch(patch)
                .post(patch)
                .delete(remove),
        )
        .route(
            "/api/task-plugins/:id/export",
            axum::routing::get(export_single),
        )
        .route(
            "/api/task-plugins/:id/permissions",
            axum::routing::post(patch),
        )
}

/// GET /api/task-plugins —— 已装插件 + 商店条目 + 可更新项。
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let plugins =
        store::list_plugins().map_err(|e| error_response(&e, StatusCode::INTERNAL_SERVER_ERROR))?;
    let catalog = store_remote::fetch_store_catalog(&state).await;
    let (store_items, updates) = store_remote::store_snapshot_with_catalog(&plugins, &catalog);
    Ok(Json(json!({
        "success": true,
        "data": {
            "plugins": plugins,
            "store": store_items,
            "updates": updates,
        }
    })))
}

/// POST /api/task-plugins —— 新建插件（整份协议对象或 rawScript）。
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let plugin = decode_plugin_payload(&payload, "local")?;
    match store::upsert_plugin(plugin, false) {
        Ok(saved) => Ok(Json(
            json!({ "success": true, "data": { "plugin": saved } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// PUT /api/task-plugins/{id} —— 整体更新（保留 id 与签名态）。
pub async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let existing = match store::get_plugin(&id) {
        Ok(Some(p)) => p,
        Ok(None) => return Err(error_response("定时任务插件不存在", StatusCode::NOT_FOUND)),
        Err(error) => return Err(error_response(&error, StatusCode::INTERNAL_SERVER_ERROR)),
    };
    let mut plugin = decode_plugin_payload(&payload, &existing.source)?;
    plugin.id = existing.id;
    plugin.signed = existing.signed && existing.script_body == plugin.script_body;
    match store::upsert_plugin(plugin, false) {
        Ok(saved) => Ok(Json(
            json!({ "success": true, "data": { "plugin": saved } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// PATCH/POST /api/task-plugins/{id} 与 /permissions —— 启停与通知授权。
pub async fn patch(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let enabled = payload.get("enabled").and_then(Value::as_bool);
    let notify_allowed = payload.get("notifyAllowed").and_then(Value::as_bool);
    if enabled.is_none() && notify_allowed.is_none() {
        return Err(error_response(
            "没有需要更新的字段",
            StatusCode::BAD_REQUEST,
        ));
    }
    match store::patch_plugin(&id, enabled, notify_allowed) {
        Ok(saved) => Ok(Json(
            json!({ "success": true, "data": { "plugin": saved } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// DELETE /api/task-plugins/{id} —— 卸载插件。
pub async fn remove(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match store::delete_plugin(&id) {
        Ok(()) => Ok(Json(json!({ "success": true, "data": { "deleted": id } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// GET /api/task-plugins/{id}/export —— 导出干净单文件（不含任何实例数据）。
pub async fn export_single(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match store::get_plugin(&id) {
        Ok(Some(plugin)) => Ok(Json(json!({
            "success": true,
            "data": {
                "filename": format!("{}-{}.task-plugin.js", plugin.id, plugin.version),
                "content": types::serialize_single_file(&plugin),
            }
        }))),
        Ok(None) => Err(error_response("定时任务插件不存在", StatusCode::NOT_FOUND)),
        Err(error) => Err(error_response(&error, StatusCode::INTERNAL_SERVER_ERROR)),
    }
}

/// POST /api/task-plugins/import —— 导入 ZIP（zipBase64）或单文件（rawScript）。
pub async fn import_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let parsed = if let Some(b64) = payload.get("zipBase64").and_then(Value::as_str) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| error_response("ZIP 文件编码无效", StatusCode::BAD_REQUEST))?;
        store_remote::import_zip_bytes(&bytes, false)
    } else if let Some(raw) = payload.get("rawScript").and_then(Value::as_str) {
        types::parse_single_file(raw, "third-party")
    } else {
        return Err(error_response(
            "请提供单文件脚本内容或 ZIP 插件包",
            StatusCode::BAD_REQUEST,
        ));
    };
    let plugin = parsed.map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))?;
    match store::upsert_plugin(plugin, true) {
        Ok(saved) => Ok(Json(
            json!({ "success": true, "data": { "plugin": saved } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-plugins/install-store —— 从官方商店安装/更新。
pub async fn install_store(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let id = payload["id"].as_str().unwrap_or("").trim().to_string();
    if id.is_empty() {
        return Err(error_response("缺少插件标识", StatusCode::BAD_REQUEST));
    }
    match store_remote::install_from_store(&state, &id).await {
        Ok(saved) => Ok(Json(
            json!({ "success": true, "data": { "plugin": saved } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-plugins/parse —— 解析单文件脚本，回规范化后的插件与序列化文本。
pub async fn parse_script(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let raw = payload["rawScript"].as_str().unwrap_or("");
    match types::parse_single_file(raw, "local") {
        Ok(plugin) => Ok(Json(json!({
            "success": true,
            "data": {
                "plugin": plugin,
                "rawScript": types::serialize_single_file(&plugin),
            }
        }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-plugins/preview —— 编辑器试跑（沙箱内真实执行，不外发通知）。
pub async fn preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let plugin_val = payload.get("plugin").cloned().unwrap_or(Value::Null);
    let plugin = decode_plugin_payload(&plugin_val, "local")?;
    let action_id = payload
        .get("actionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let form_values: BTreeMap<String, Value> = payload
        .get("values")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let proxy_id = payload["proxyId"].as_str().unwrap_or("").to_string();
    let storage: BTreeMap<String, String> = payload
        .get("storage")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();

    match scheduler::preview_plugin(plugin, action_id, form_values, proxy_id, storage).await {
        Ok(outcome) => {
            let storage_out = outcome.new_storage.clone();
            Ok(Json(json!({
                "success": true,
                "data": {
                    "outcome": outcome,
                    "storage": storage_out,
                }
            })))
        }
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

fn parse_body(body: &[u8]) -> Result<Value, (StatusCode, Json<Value>)> {
    if body.len() > MAX_PLUGIN_BYTES {
        return Err(error_response(
            "插件输入过大",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    if body.is_empty() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    serde_json::from_slice(body).map_err(|error| {
        error_response(
            &format!("请求体不是合法 JSON：{error}"),
            StatusCode::BAD_REQUEST,
        )
    })
}

fn decode_plugin_payload(
    payload: &Value,
    fallback_source: &str,
) -> Result<types::TaskPlugin, (StatusCode, Json<Value>)> {
    if let Some(raw) = payload.get("rawScript").and_then(Value::as_str) {
        return types::parse_single_file(raw, fallback_source)
            .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST));
    }
    let mut plugin: types::TaskPlugin =
        serde_json::from_value(payload.clone()).map_err(|error| {
            error_response(
                &format!("定时任务插件数据格式无效：{error}"),
                StatusCode::BAD_REQUEST,
            )
        })?;
    if plugin.source.is_empty() {
        plugin.source = fallback_source.to_string();
    }
    types::validate_and_normalize_plugin(plugin)
        .map_err(|e| error_response(&e, StatusCode::BAD_REQUEST))
}
