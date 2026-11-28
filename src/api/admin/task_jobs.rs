// Ported from Agent2API v3.6.0 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//!
//! 定时任务实例管理、立即执行/停止、自定义按钮动作与运行记录接口：`/api/task-jobs*`。
//!
//! 对齐上游 `api/task_jobs.rs`：任务实例的增删改查、内联启停/换代理、立即执行/
//! 停止、复制、自定义按钮动作、运行记录读写与 Cron 校验/预览。全部走 `verify_admin`。
//!
//! ## 接线状态
//! `router()` 由主控在 `main.rs` 统一接线（本分支不改路由注册）。接线前 handler
//! 尚未被调用，暂以 `#![allow(dead_code)]` 抑制未接线告警；接线后应移除该行。
#![allow(dead_code)]

use std::collections::BTreeMap;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::task_plugins::{cron_schedule, scheduler, store};

const MAX_JOB_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
pub struct RunsQuery {
    #[serde(default = "default_limit")]
    limit: i64,
}
fn default_limit() -> i64 {
    30
}

/// 管理面路由（全部挂鉴权）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route("/api/task-jobs", axum::routing::get(list).post(create))
        .route(
            "/api/task-jobs/validate-cron",
            axum::routing::post(validate_cron),
        )
        .route(
            "/api/task-jobs/cron-preview",
            axum::routing::post(cron_preview),
        )
        .route(
            "/api/task-jobs/:id",
            axum::routing::put(update)
                .patch(patch)
                .post(patch)
                .delete(remove),
        )
        .route("/api/task-jobs/:id/run", axum::routing::post(run_now))
        .route("/api/task-jobs/:id/stop", axum::routing::post(stop_now))
        .route(
            "/api/task-jobs/:id/duplicate",
            axum::routing::post(duplicate),
        )
        .route(
            "/api/task-jobs/:id/action",
            axum::routing::post(trigger_action),
        )
        .route(
            "/api/task-jobs/:id/runs",
            axum::routing::get(list_runs).delete(clear_runs),
        )
}

/// GET /api/task-jobs —— 任务实例列表 + 可用代理清单。
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let mut jobs =
        store::list_jobs().map_err(|e| error_response(&e, StatusCode::INTERNAL_SERVER_ERROR))?;
    for job in &mut jobs {
        if scheduler::is_job_running(&job.id) {
            job.last_status = Some("running".to_string());
        }
    }
    let proxies: Vec<Value> = crate::proxy_pool::list_public()
        .into_iter()
        .filter(|item| item.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .map(|item| {
            json!({
                "id": item["id"],
                "name": item["name"],
                "protocol": item["protocol"],
                "host": item["host"],
                "port": item["port"],
            })
        })
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": { "jobs": jobs, "proxies": proxies }
    })))
}

/// POST /api/task-jobs —— 新建任务实例。
pub async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let input = parse_job_input(None, &payload)?;
    match store::save_job(input) {
        Ok(job) => Ok(Json(json!({ "success": true, "data": { "job": job } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// PUT /api/task-jobs/{id} —— 整体更新（内联字段走 patch）。
pub async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let has_plugin_id = payload
        .get("pluginId")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|v| !v.is_empty());
    if !has_plugin_id {
        let enabled = payload.get("enabled").and_then(Value::as_bool);
        let proxy_id = payload
            .get("proxyId")
            .and_then(Value::as_str)
            .map(str::to_string);
        if enabled.is_some() || proxy_id.is_some() {
            return match store::patch_job_inline(&id, enabled, proxy_id) {
                Ok(job) => Ok(Json(json!({ "success": true, "data": { "job": job } }))),
                Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
            };
        }
    }
    let input = parse_job_input(Some(id), &payload)?;
    match store::save_job(input) {
        Ok(job) => Ok(Json(json!({ "success": true, "data": { "job": job } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// PATCH/POST /api/task-jobs/{id} —— 内联启停/换代理。
pub async fn patch(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let enabled = payload.get("enabled").and_then(Value::as_bool);
    let proxy_id = payload
        .get("proxyId")
        .and_then(Value::as_str)
        .map(str::to_string);
    if enabled.is_none() && proxy_id.is_none() {
        return Err(error_response(
            "没有需要更新的字段",
            StatusCode::BAD_REQUEST,
        ));
    }
    match store::patch_job_inline(&id, enabled, proxy_id) {
        Ok(job) => Ok(Json(json!({ "success": true, "data": { "job": job } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// DELETE /api/task-jobs/{id} —— 删除任务实例（先停运行）。
pub async fn remove(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let _ = scheduler::stop_job(&id);
    match store::delete_job(&id) {
        Ok(()) => Ok(Json(json!({ "success": true, "data": { "deleted": id } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/{id}/duplicate —— 复制任务实例。
pub async fn duplicate(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match store::duplicate_job(&id) {
        Ok(job) => Ok(Json(json!({ "success": true, "data": { "job": job } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/{id}/run —— 立即执行。
pub async fn run_now(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match scheduler::execute_job(&id, "manual").await {
        Ok(outcome) => {
            let job = store::get_job_record(&id).ok().flatten().map(|r| r.view);
            Ok(Json(json!({
                "success": true,
                "data": { "outcome": outcome, "job": job }
            })))
        }
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/{id}/stop —— 停止正在执行的任务。
pub async fn stop_now(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match scheduler::stop_job(&id) {
        Ok(()) => Ok(Json(
            json!({ "success": true, "data": { "stopped": true } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/{id}/action —— 触发自定义按钮动作。
pub async fn trigger_action(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let action_id = payload["actionId"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if action_id.is_empty() {
        return Err(error_response("缺少按钮动作标识", StatusCode::BAD_REQUEST));
    }
    let draft_values: Option<BTreeMap<String, Value>> = payload
        .get("values")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let draft_proxy_id = payload
        .get("proxyId")
        .and_then(Value::as_str)
        .map(str::to_string);

    match scheduler::execute_action(&id, &action_id, draft_values, draft_proxy_id).await {
        Ok(outcome) => {
            let job = store::get_job_record(&id).ok().flatten().map(|r| r.view);
            Ok(Json(json!({
                "success": true,
                "data": { "outcome": outcome, "job": job }
            })))
        }
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// GET /api/task-jobs/{id}/runs —— 运行记录。
pub async fn list_runs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(query): Query<RunsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match store::list_runs(&id, query.limit) {
        Ok(runs) => Ok(Json(json!({ "success": true, "data": { "runs": runs } }))),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// DELETE /api/task-jobs/{id}/runs —— 清空运行记录。
pub async fn clear_runs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match store::clear_runs(&id) {
        Ok(()) => Ok(Json(
            json!({ "success": true, "data": { "cleared": true } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/validate-cron —— 校验并返回接下来 3 次执行时间。
pub async fn validate_cron(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let expr = payload["cronExpression"].as_str().unwrap_or("");
    let tz = payload["timezone"].as_str().unwrap_or("");
    match cron_schedule::preview_next_runs(expr, tz, 3) {
        Ok(next_runs) => Ok(Json(
            json!({ "success": true, "data": { "nextRuns": next_runs } }),
        )),
        Err(error) => Err(error_response(&error, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/task-jobs/cron-preview —— 宽松预览（无效时返回 valid:false 而非 4xx）。
pub async fn cron_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let payload = parse_body(&body)?;
    let expr = payload["cronExpression"].as_str().unwrap_or("");
    let tz = payload["timezone"].as_str().unwrap_or("");
    match cron_schedule::preview_next_runs(expr, tz, 3) {
        Ok(next_runs) => Ok(Json(json!({
            "success": true,
            "data": {
                "valid": true,
                "nextRunAt": next_runs.first().copied(),
                "nextRuns": next_runs,
            }
        }))),
        Err(error) => Ok(Json(json!({
            "success": true,
            "data": { "valid": false, "error": error }
        }))),
    }
}

fn parse_body(body: &[u8]) -> Result<Value, (StatusCode, Json<Value>)> {
    if body.len() > MAX_JOB_BYTES {
        return Err(error_response(
            "任务输入过大",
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

fn parse_job_input(
    id: Option<String>,
    payload: &Value,
) -> Result<store::JobUpsertInput, (StatusCode, Json<Value>)> {
    let plugin_id = payload["pluginId"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if plugin_id.is_empty() {
        return Err(error_response(
            "请选择定时任务插件",
            StatusCode::BAD_REQUEST,
        ));
    }
    let name = payload["name"].as_str().unwrap_or("").to_string();
    let cron_expression = payload["cronExpression"].as_str().unwrap_or("").to_string();
    let timezone = payload["timezone"]
        .as_str()
        .unwrap_or("Asia/Shanghai")
        .to_string();
    let timeout_seconds = payload["timeoutSeconds"].as_i64().unwrap_or(30);
    let proxy_id = payload["proxyId"].as_str().unwrap_or("").to_string();
    let enabled = payload
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let values: BTreeMap<String, Value> = payload
        .get("values")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let clear_secrets: Vec<String> = payload
        .get("clearSecrets")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    Ok(store::JobUpsertInput {
        id,
        plugin_id,
        name,
        cron_expression,
        timezone,
        timeout_seconds,
        proxy_id,
        enabled,
        values,
        clear_secrets,
    })
}
