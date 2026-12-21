//! Admin-only scheduled task plugin instances, manual/scheduled/action runs,
//! stop and run history.
//!
//! Mirrors Agent2API v3.7.4 `/api/task-plugins` + `/api/task-jobs` paths and
//! payload shapes. Every handler verifies the administrator principal before
//! reading input and requires transactional plugin metadata storage (SQLite or
//! PostgreSQL) with plugin artifacts. This surface is separate from customer
//! wallet check-in (`/api/checkin`).

use axum::{
    extract::{Path, Query, Request, State},
    http::{HeaderMap, HeaderName, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::admin::common::verify_admin_principal;
use crate::api::openai::AppState;

type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

fn available(state: &AppState, _config: &crate::config::AppConfig) -> bool {
    #[cfg(feature = "sqlite-kv")]
    {
        state.alert_store.supports_plugin_metadata()
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        false
    }
}

fn unavailable() -> (StatusCode, Json<Value>) {
    error_response(
        "Plugin task scheduler requires local SQLite transactional storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

fn error_response(message: &str, status: StatusCode) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"success": false, "error": message})))
}

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, Json<Value>)> {
    let (config, actor, _, _) = verify_admin_principal(state, headers).await?;
    if !available(state, &config) {
        return Err(unavailable());
    }
    Ok(actor)
}

async fn read_json<T: serde::de::DeserializeOwned>(
    request: Request,
    limit: usize,
) -> Result<T, (StatusCode, Json<Value>)> {
    let is_json = request
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if !is_json {
        return Err(error_response(
            "Expected JSON",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    let body = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        axum::body::to_bytes(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Request body timed out", StatusCode::REQUEST_TIMEOUT))?
    .map_err(|_| error_response("Invalid or oversized request body", StatusCode::BAD_REQUEST))?;
    serde_json::from_slice(&body)
        .map_err(|_| error_response("Invalid plugin task input", StatusCode::BAD_REQUEST))
}

#[derive(Deserialize)]
pub(crate) struct RunsQuery {
    limit: Option<i64>,
}

pub(crate) async fn list_plugins(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::list_plugins(&state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn parse_script(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::parse_script(request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn list_jobs(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::list_jobs(&state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn create_job(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::create_job(state, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
        Err(unavailable())
    }
}

pub(crate) async fn update_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::update_job(state, id, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn patch_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::patch_job(state, id, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn delete_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::delete_job(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn run_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::run_job(state, id).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn stop_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::stop_job(id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn duplicate_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::duplicate_job(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn trigger_action(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::trigger_action(state, id, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn list_runs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<RunsQuery>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::list_runs(state, id, query.limit)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.limit);
        Err(unavailable())
    }
}

pub(crate) async fn clear_runs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::clear_runs(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn validate_cron(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::validate_cron(request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
        Err(unavailable())
    }
}

pub(crate) async fn cron_preview(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::cron_preview(request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
mod enabled {
    use super::*;
    use crate::plugin_package::task_plugins::driver::{RuntimeTaskExecutor, TaskExecutor};
    use crate::plugin_package::task_plugins::resolve::{
        list_enabled_task_plugins, resolve_enabled_plugin,
    };
    use crate::plugin_package::task_plugins::scheduler;
    use crate::plugin_package::task_plugins::store::{JobUpsertInput, TaskStore};
    use crate::plugin_package::task_plugins::types::{
        preview_next_runs, ResolvedTaskPlugin, TaskPluginView, TaskRefusal,
    };
    use std::collections::BTreeMap;
    use std::sync::Arc;

    const MAX_JOB_BODY: usize = 256 * 1024;
    const MAX_SCRIPT_BODY: usize = 384 * 1024;
    const MAX_INLINE_BODY: usize = 4 * 1024;
    const DEFAULT_RUN_LIMIT: i64 = 30;
    const NO_STORE: &str = "no-store";

    fn no_store(value: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
        (
            [(axum::http::header::CACHE_CONTROL, NO_STORE)],
            Json(json!({"success": true, "data": value})),
        )
    }

    fn tasks(state: &AppState) -> TaskStore {
        TaskStore::new(state.alert_store.clone(), state.data_dir.clone())
    }

    fn executor() -> Arc<dyn TaskExecutor> {
        Arc::new(RuntimeTaskExecutor::new())
    }

    fn map_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
        let Some(refusal) = error.downcast_ref::<TaskRefusal>() else {
            return error_response(
                "Could not complete plugin task operation",
                StatusCode::INTERNAL_SERVER_ERROR,
            );
        };
        match refusal {
            TaskRefusal::Input(message) => error_response(message, StatusCode::BAD_REQUEST),
            TaskRefusal::NotFound(message) => error_response(message, StatusCode::NOT_FOUND),
            TaskRefusal::Conflict(message) => error_response(message, StatusCode::CONFLICT),
            TaskRefusal::Storage => error_response(
                "Plugin task storage is unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            TaskRefusal::Corrupt => error_response(
                "Plugin task state is corrupt",
                StatusCode::INTERNAL_SERVER_ERROR,
            ),
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct RawScriptBody {
        raw_script: String,
    }

    const PROXY_UNSUPPORTED: &str = "AIGX 不支持任务网络代理（proxyId 必须为空）";

    /// A2A v3.7.4 job/action payloads carry `proxyId`; AIGX has no task proxy
    /// pool, so only the empty value (system/no proxy) is accepted.
    pub(super) fn check_proxy_id(proxy_id: Option<&str>) -> Result<(), String> {
        match proxy_id {
            None => Ok(()),
            Some(value) if value.trim().is_empty() => Ok(()),
            Some(_) => Err(PROXY_UNSUPPORTED.to_string()),
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct InlinePatchBody {
        #[serde(default)]
        enabled: Option<bool>,
        #[serde(default)]
        proxy_id: Option<String>,
    }

    impl InlinePatchBody {
        /// Accept `{enabled}` and/or `{proxyId: ""}` like A2A PATCH; reject
        /// empty payloads and non-empty proxy selections.
        pub(super) fn validate(&self) -> Result<Option<bool>, String> {
            check_proxy_id(self.proxy_id.as_deref())?;
            if self.enabled.is_none() && self.proxy_id.is_none() {
                return Err("没有需要更新的字段".to_string());
            }
            Ok(self.enabled)
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct JobBody {
        plugin_id: String,
        name: String,
        cron_expression: String,
        #[serde(default)]
        timezone: String,
        #[serde(default)]
        timeout_seconds: Option<i64>,
        #[serde(default)]
        proxy_id: Option<String>,
        #[serde(default = "default_true")]
        enabled: bool,
        #[serde(default)]
        values: BTreeMap<String, Value>,
        #[serde(default)]
        clear_secrets: Vec<String>,
    }

    fn default_true() -> bool {
        true
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ActionBody {
        action_id: String,
        #[serde(default)]
        values: Option<BTreeMap<String, Value>>,
        #[serde(default)]
        proxy_id: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct CronPreviewBody {
        cron_expression: String,
        #[serde(default)]
        timezone: String,
        #[serde(default)]
        count: Option<u8>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ValidateCronBody {
        cron_expression: String,
        #[serde(default)]
        timezone: String,
    }

    pub(super) fn list_plugins(state: &AppState) -> Reply {
        let store = tasks(state);
        let plugins = list_enabled_task_plugins(&store).map_err(|error| map_error(&error))?;
        let entries: Vec<Value> = plugins
            .iter()
            .map(|plugin| {
                let mut entry = serde_json::to_value(&plugin.view).unwrap_or(Value::Null);
                if let Some(object) = entry.as_object_mut() {
                    object.insert(
                        "archiveSha256".to_string(),
                        Value::String(plugin.archive_sha256.clone()),
                    );
                    object.insert(
                        "moduleSha256".to_string(),
                        Value::String(plugin.module_sha256.clone()),
                    );
                    object.insert(
                        "runtimeReady".to_string(),
                        Value::Bool(plugin.runtime_ready),
                    );
                    object.insert(
                        "notifyChannel".to_string(),
                        Value::String("not_configured".to_string()),
                    );
                    object.insert(
                        "captchaChannel".to_string(),
                        Value::String("not_configured".to_string()),
                    );
                    // A2A v3.7.4 plugin rows carry these flags; AIGX only lists
                    // enabled approved task plugins and has no notification
                    // channel, so notify/captcha permissions stay false.
                    object.insert("enabled".to_string(), Value::Bool(true));
                    object.insert("notifyAllowed".to_string(), Value::Bool(false));
                    object.insert("captchaAllowed".to_string(), Value::Bool(false));
                }
                entry
            })
            .collect();
        Ok(no_store(json!({
            "mode": "scheduled_task_plugins",
            "customer_checkin_separate": true,
            "proxy_supported": false,
            "notify_supported": false,
            "captcha_supported": false,
            "plugins": entries,
            // AIGX has no remote task-plugin store or updater; keep the A2A
            // payload shape with honest empty lists instead of omitting keys.
            "store": [],
            "updates": [],
        })))
    }

    pub(super) async fn parse_script(request: Request) -> Reply {
        let body: RawScriptBody = read_json(request, MAX_SCRIPT_BODY).await?;
        let view = TaskPluginView::parse_script(&body.raw_script)
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
        let normalized = serde_json::to_value(&view).map_err(|_| {
            error_response(
                "Could not encode plugin metadata",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
        Ok(no_store(json!({
            "plugin": normalized,
            "rawScript": view.serialize_single_file(),
        })))
    }

    pub(super) fn list_jobs(state: &AppState) -> Reply {
        let store = tasks(state);
        let mut jobs = store.list_jobs().map_err(|error| map_error(&error))?;
        for job in &mut jobs {
            if scheduler::is_job_running(&job.id) {
                job.last_status = Some("running".to_string());
            }
        }
        Ok(no_store(json!({
            "jobs": jobs,
            "proxies": [],
            "proxy_supported": false,
        })))
    }

    fn build_job_input(
        store: &TaskStore,
        body: JobBody,
        id: Option<String>,
    ) -> Result<(ResolvedTaskPlugin, JobUpsertInput), (StatusCode, Json<Value>)> {
        let plugin_id = body.plugin_id.trim().to_string();
        if plugin_id.is_empty() {
            return Err(error_response(
                "请选择定时任务插件",
                StatusCode::BAD_REQUEST,
            ));
        }
        if let Err(message) = check_proxy_id(body.proxy_id.as_deref()) {
            return Err(error_response(&message, StatusCode::BAD_REQUEST));
        }
        let resolved =
            resolve_enabled_plugin(store, &plugin_id).map_err(|error| map_error(&error))?;
        let existing_timeout = match &id {
            Some(job_id) => {
                let record = store
                    .get_job_record(job_id)
                    .map_err(|error| map_error(&error))?
                    .ok_or_else(|| error_response("定时任务不存在", StatusCode::NOT_FOUND))?;
                Some(record.view.timeout_seconds)
            }
            None => None,
        };
        let default_timeout = existing_timeout.unwrap_or(resolved.view.default_timeout);
        let timeout_seconds = body.timeout_seconds.unwrap_or(default_timeout);
        let input = JobUpsertInput {
            id,
            name: body.name,
            cron_expression: body.cron_expression,
            timezone: body.timezone,
            timeout_seconds,
            enabled: body.enabled,
            values: body.values,
            clear_secrets: body.clear_secrets,
        };
        Ok((resolved, input))
    }

    pub(super) async fn create_job(state: AppState, request: Request) -> Reply {
        let body: JobBody = read_json(request, MAX_JOB_BODY).await?;
        let store = tasks(&state);
        let (resolved, input) = build_job_input(&store, body, None)?;
        let job = store
            .save_job(&resolved, input)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"job": job})))
    }

    pub(super) async fn update_job(state: AppState, id: String, request: Request) -> Reply {
        let payload: Value = read_json(request, MAX_JOB_BODY).await?;
        let store = tasks(&state);
        let has_plugin_id = payload
            .get("pluginId")
            .and_then(Value::as_str)
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
        if !has_plugin_id {
            let inline: InlinePatchBody = serde_json::from_value(payload).map_err(|_| {
                error_response("Invalid plugin task input", StatusCode::BAD_REQUEST)
            })?;
            let enabled = inline
                .validate()
                .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
            let job = store
                .patch_job_inline(&id, enabled)
                .map_err(|error| map_error(&error))?;
            return Ok(no_store(json!({"job": job})));
        }
        let body: JobBody = serde_json::from_value(payload)
            .map_err(|_| error_response("Invalid plugin task input", StatusCode::BAD_REQUEST))?;
        let (resolved, input) = build_job_input(&store, body, Some(id))?;
        let job = store
            .save_job(&resolved, input)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"job": job})))
    }

    pub(super) async fn patch_job(state: AppState, id: String, request: Request) -> Reply {
        let body: InlinePatchBody = read_json(request, MAX_INLINE_BODY).await?;
        let enabled = body
            .validate()
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
        let store = tasks(&state);
        let job = store
            .patch_job_inline(&id, enabled)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"job": job})))
    }

    pub(super) fn delete_job(state: AppState, id: String) -> Reply {
        let _ = scheduler::stop_job(&id);
        let store = tasks(&state);
        store.delete_job(&id).map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"deleted": id})))
    }

    pub(super) async fn run_job(state: AppState, id: String) -> Reply {
        let store = tasks(&state);
        let outcome = scheduler::execute_job(&store, executor(), &id, "manual")
            .await
            .map_err(|error| map_error(&error))?;
        let job = store
            .get_job_record(&id)
            .map_err(|error| map_error(&error))?
            .map(|record| record.view);
        Ok(no_store(json!({"outcome": outcome, "job": job})))
    }

    pub(super) fn stop_job(id: String) -> Reply {
        scheduler::stop_job(&id).map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"stopped": true})))
    }

    pub(super) fn duplicate_job(state: AppState, id: String) -> Reply {
        let store = tasks(&state);
        let job = store
            .duplicate_job(&id)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"job": job})))
    }

    pub(super) async fn trigger_action(state: AppState, id: String, request: Request) -> Reply {
        let body: ActionBody = read_json(request, MAX_JOB_BODY).await?;
        let action_id = body.action_id.trim().to_string();
        if action_id.is_empty() {
            return Err(error_response("缺少按钮动作标识", StatusCode::BAD_REQUEST));
        }
        if let Err(message) = check_proxy_id(body.proxy_id.as_deref()) {
            return Err(error_response(&message, StatusCode::BAD_REQUEST));
        }
        let store = tasks(&state);
        let outcome = scheduler::execute_action(&store, executor(), &id, &action_id, body.values)
            .await
            .map_err(|error| map_error(&error))?;
        let job = store
            .get_job_record(&id)
            .map_err(|error| map_error(&error))?
            .map(|record| record.view);
        Ok(no_store(json!({"outcome": outcome, "job": job})))
    }

    pub(super) fn list_runs(state: AppState, id: String, limit: Option<i64>) -> Reply {
        let store = tasks(&state);
        let runs = store
            .list_runs(&id, limit.unwrap_or(DEFAULT_RUN_LIMIT))
            .map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"runs": runs})))
    }

    pub(super) fn clear_runs(state: AppState, id: String) -> Reply {
        let store = tasks(&state);
        store.clear_runs(&id).map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"cleared": true})))
    }

    pub(super) fn cron_preview_payload(
        cron_expression: &str,
        timezone: &str,
        after_ms: i64,
        count: u8,
    ) -> Value {
        match preview_next_runs(cron_expression, timezone, after_ms, count) {
            Ok(runs) => json!({
                "valid": true,
                "nextRunAt": runs.first().copied(),
                "nextRuns": runs,
            }),
            Err(TaskRefusal::Input(message)) => json!({
                "valid": false,
                "error": message,
            }),
            Err(other) => json!({
                "valid": false,
                "error": other.to_string(),
            }),
        }
    }

    pub(super) fn validate_cron_payload(
        cron_expression: &str,
        timezone: &str,
        after_ms: i64,
    ) -> Result<Value, anyhow::Error> {
        let runs = preview_next_runs(cron_expression, timezone, after_ms, 3)
            .map_err(anyhow::Error::from)?;
        Ok(json!({ "nextRuns": runs }))
    }

    pub(super) async fn validate_cron(request: Request) -> Reply {
        let body: ValidateCronBody = read_json(request, MAX_INLINE_BODY).await?;
        let after_ms = crate::clock::now_ms();
        let payload = validate_cron_payload(&body.cron_expression, &body.timezone, after_ms)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(payload))
    }

    pub(super) async fn cron_preview(request: Request) -> Reply {
        let body: CronPreviewBody = read_json(request, MAX_INLINE_BODY).await?;
        let after_ms = crate::clock::now_ms();
        let payload = cron_preview_payload(
            &body.cron_expression,
            &body.timezone,
            after_ms,
            body.count.unwrap_or(3),
        );
        Ok(no_store(payload))
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::enabled::{
        check_proxy_id, cron_preview_payload, validate_cron_payload, InlinePatchBody,
    };
    use serde_json::json;

    #[test]
    fn cron_preview_reports_valid_and_invalid_payloads() {
        let ok = cron_preview_payload("0 8 * * *", "UTC", 1_700_000_000_000, 3);
        assert_eq!(ok["valid"], json!(true));
        assert_eq!(ok["nextRuns"].as_array().unwrap().len(), 3);
        assert!(ok["nextRunAt"].as_i64().is_some());
        let bad = cron_preview_payload("0 0 * * * *", "UTC", 1_700_000_000_000, 3);
        assert_eq!(bad["valid"], json!(false));
        assert!(bad["error"]
            .as_str()
            .is_some_and(|message| !message.is_empty()));
    }

    #[test]
    fn validate_cron_payload_returns_three_runs_and_rejects_invalid() {
        let ok = validate_cron_payload("0 8 * * *", "UTC", 1_700_000_000_000).unwrap();
        assert_eq!(ok["nextRuns"].as_array().unwrap().len(), 3);
        assert!(validate_cron_payload("not a cron", "UTC", 1_700_000_000_000).is_err());
    }

    #[test]
    fn proxy_id_is_accepted_only_empty() {
        assert!(check_proxy_id(None).is_ok());
        assert!(check_proxy_id(Some("")).is_ok());
        assert!(check_proxy_id(Some("  ")).is_ok());
        let error = check_proxy_id(Some("px_1")).unwrap_err();
        assert!(error.contains("不支持任务网络代理"), "{error}");
    }

    #[test]
    fn inline_patch_accepts_enabled_or_empty_proxy_without_unknown_fields() {
        let enabled: InlinePatchBody = serde_json::from_value(json!({"enabled": true})).unwrap();
        assert_eq!(enabled.validate().unwrap(), Some(true));
        let proxy_only: InlinePatchBody = serde_json::from_value(json!({"proxyId": ""})).unwrap();
        assert_eq!(proxy_only.validate().unwrap(), None);
        let both: InlinePatchBody =
            serde_json::from_value(json!({"enabled": false, "proxyId": ""})).unwrap();
        assert_eq!(both.validate().unwrap(), Some(false));
        let empty: InlinePatchBody = serde_json::from_value(json!({})).unwrap();
        assert!(empty.validate().is_err());
        let bad_proxy: InlinePatchBody =
            serde_json::from_value(json!({"proxyId": "px_1"})).unwrap();
        assert!(bad_proxy.validate().is_err());
        assert!(
            serde_json::from_value::<InlinePatchBody>(json!({"enabled": true, "extra": 1}))
                .is_err()
        );
    }
}
