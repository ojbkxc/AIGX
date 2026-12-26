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

pub(crate) async fn import_task_plugin(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::import_task_plugin(state, actor, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, actor, request);
        Err(unavailable())
    }
}

pub(crate) async fn update_task_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::update_task_plugin(state, actor, id, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn delete_task_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::delete_task_plugin(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn get_task_plugin_draft(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::get_task_plugin_draft(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

#[derive(Deserialize)]
pub(crate) struct ExportQuery {
    #[serde(default)]
    version: Option<String>,
}

pub(crate) async fn export_task_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<ExportQuery>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::export_task_plugin(state, id, query.version)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.version);
        Err(unavailable())
    }
}

/// Export a task plugin as a re-importable ZIP package (`pack.json` + `script.js`
/// + optional icon), mirroring A2A v3.7.5 `/api/task-plugins/{id}/export-zip`.
///
/// Never includes job values, encrypted secrets or run history.
pub(crate) async fn export_task_plugin_zip(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<ExportQuery>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::export_task_plugin_zip(state, id, query.version)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.version);
        Err(unavailable())
    }
}

pub(crate) async fn activate_task_plugin_version(
    State(state): State<AppState>,
    Path((id, version)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::activate_task_plugin_version(state, actor, id, version)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, actor, id, version);
        Err(unavailable())
    }
}

pub(crate) async fn delete_task_plugin_version(
    State(state): State<AppState>,
    Path((id, version)): Path<(String, String)>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::delete_task_plugin_version(state, actor, id, version)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, actor, id, version);
        Err(unavailable())
    }
}

pub(crate) async fn export_job_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::export_job_template(state, id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn validate_job_template(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::validate_job_template(state, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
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
        enabled::validate_cron_endpoint(request).await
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
    use crate::plugin_package::center::{Category, PluginState, Registry};
    use crate::plugin_package::task_plugins::drafts::{
        sha256_hex, DraftError, DraftRecord, TaskDraftStore,
    };
    use crate::plugin_package::task_plugins::driver::{
        RuntimeTaskExecutor, TaskExecutionOutcome, TaskExecutor, TaskPersistence,
    };
    use crate::plugin_package::task_plugins::resolve::{
        list_enabled_task_plugins, resolve_enabled_plugin,
    };
    use crate::plugin_package::task_plugins::scheduler;
    use crate::plugin_package::task_plugins::store::{JobUpsertInput, TaskStore};
    use crate::plugin_package::task_plugins::types::{
        preview_next_runs, valid_slug, validate_cron, validate_timezone, ResolvedTaskPlugin,
        TaskPluginView, TaskRefusal,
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
        // Disabled drafts (imported/edited single-file scripts): listed for
        // editing/export only. They are never part of `plugins` and can never
        // resolve as executable installs.
        let draft_store = TaskDraftStore::new(state.alert_store.clone());
        let draft_records = draft_store
            .list()
            .map_err(|error| map_draft_error(&error))?;
        let mut draft_entries = Vec::with_capacity(draft_records.len());
        for record in &draft_records {
            draft_entries
                .push(draft_to_json(record, false).map_err(|error| map_draft_error(&error))?);
        }
        let installs = install_states(&store).map_err(|error| map_error(&error))?;
        Ok(no_store(json!({
            "mode": "scheduled_task_plugins",
            "customer_checkin_separate": true,
            "proxy_supported": false,
            "notify_supported": false,
            "captcha_supported": false,
            // AIGX never executes unapproved task scripts, so the editor's
            // sandbox trial-run is disabled with an explicit reason.
            "preview_supported": false,
            "preview_reason": "AIGX 不试跑未审批脚本；请保存为停用草稿并经插件中心审批启用后再运行任务。",
            "plugins": entries,
            // Disabled draft versions (never approved, never runnable).
            "drafts": draft_entries,
            // Scheduled-task install records regardless of enabled state, so
            // job rows can tell 未安装 / 已停用 / 运行器未就绪 apart.
            "installs": installs,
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

    pub(super) fn report_unpersisted(
        outcome: &TaskExecutionOutcome,
    ) -> Result<(), (StatusCode, Json<Value>)> {
        if outcome.persistence == TaskPersistence::Failed {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({
                    "success": false,
                    "error": "任务结果未完整保存；请核对执行记录，不要重复执行。",
                    "outcome": outcome,
                    "retryable": false
                })),
            ));
        }
        Ok(())
    }

    pub(super) async fn run_job(state: AppState, id: String) -> Reply {
        let store = tasks(&state);
        let outcome = scheduler::execute_job(&store, executor(), &id, "manual")
            .await
            .map_err(|error| map_error(&error))?;
        report_unpersisted(&outcome)?;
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
        report_unpersisted(&outcome)?;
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
        // In-flight `running` runs are preserved by the store; only finished
        // history is removed and counted here.
        let cleared = store.clear_runs(&id).map_err(|error| map_error(&error))?;
        Ok(no_store(json!({"cleared": true, "removed": cleared})))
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

    pub(super) async fn validate_cron_endpoint(request: Request) -> Reply {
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

    // ---------------------------------------------------------------------
    // Task plugin drafts: import / edit / export / version management
    // ---------------------------------------------------------------------

    const MAX_TEMPLATE_BODY: usize = 16 * 1024;
    const TEMPLATE_SCHEMA: i64 = 1;
    const TEMPLATE_KIND: &str = "aigx-schedule-template";

    fn drafts(state: &AppState) -> TaskDraftStore {
        TaskDraftStore::new(state.alert_store.clone())
    }

    fn map_draft_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
        match error.downcast_ref::<DraftError>() {
            Some(DraftError::Input(message)) => error_response(message, StatusCode::BAD_REQUEST),
            Some(DraftError::NotFound(message)) => error_response(message, StatusCode::NOT_FOUND),
            Some(DraftError::Conflict(message)) => error_response(message, StatusCode::CONFLICT),
            Some(DraftError::Storage) => error_response(
                "Plugin task draft storage is unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            Some(DraftError::Corrupt) => error_response(
                "Plugin task draft state is corrupt",
                StatusCode::INTERNAL_SERVER_ERROR,
            ),
            None => error_response(
                "Could not complete plugin task draft operation",
                StatusCode::INTERNAL_SERVER_ERROR,
            ),
        }
    }

    /// A2A-shaped draft plugin row with honest draft flags. Includes the raw
    /// script only for the single-draft detail endpoint (never in list rows).
    fn draft_to_json(record: &DraftRecord, include_script: bool) -> anyhow::Result<Value> {
        let view = record.active_view()?;
        let mut object = match serde_json::to_value(&view) {
            Ok(Value::Object(map)) => map,
            _ => return Err(anyhow::Error::from(DraftError::Corrupt)),
        };
        object.insert("enabled".to_string(), Value::Bool(false));
        object.insert("notifyAllowed".to_string(), Value::Bool(false));
        object.insert("captchaAllowed".to_string(), Value::Bool(false));
        object.insert("source".to_string(), Value::String("draft".to_string()));
        object.insert("draft".to_string(), Value::Bool(true));
        object.insert("approved".to_string(), Value::Bool(false));
        object.insert("runnable".to_string(), Value::Bool(false));
        object.insert("approvalRequired".to_string(), Value::Bool(true));
        object.insert("revision".to_string(), Value::from(record.revision));
        object.insert(
            "activeVersion".to_string(),
            Value::String(record.active_version.clone()),
        );
        let versions: Vec<Value> = record
            .versions
            .values()
            .map(|entry| {
                json!({
                    "version": entry.version,
                    "revision": entry.revision,
                    "active": entry.version == record.active_version,
                    "sha256": entry.sha256,
                    "createdAt": entry.created_at,
                    "updatedAt": entry.updated_at,
                    "updatedBy": entry.updated_by,
                })
            })
            .collect();
        object.insert("versions".to_string(), Value::Array(versions));
        object.insert("createdAt".to_string(), Value::from(record.created_at));
        object.insert("updatedAt".to_string(), Value::from(record.updated_at));
        object.insert(
            "updatedBy".to_string(),
            Value::String(record.updated_by.clone()),
        );
        if include_script {
            if let Some(entry) = record.active_version_entry() {
                object.insert(
                    "rawScript".to_string(),
                    Value::String(entry.raw_script.clone()),
                );
            }
        }
        Ok(Value::Object(object))
    }

    /// Read `{rawScript}` for import/edit. Only the single-file script is
    /// accepted: job values, secrets, results and request params are rejected
    /// so a script import can never carry or echo credentials.
    async fn read_raw_script(
        request: Request,
        allow_expected_revision: bool,
    ) -> Result<(String, Option<u64>), (StatusCode, Json<Value>)> {
        let payload: Value = read_json(request, MAX_SCRIPT_BODY).await?;
        let Some(object) = payload.as_object() else {
            return Err(error_response(
                "请求体必须是 JSON 对象",
                StatusCode::BAD_REQUEST,
            ));
        };
        if object.contains_key("zipBase64") {
            return Err(error_response(
                "AIGX 不支持 ZIP 任务插件包导入；请提供单文件脚本 rawScript",
                StatusCode::BAD_REQUEST,
            ));
        }
        for key in object.keys() {
            let allowed =
                key == "rawScript" || (allow_expected_revision && key == "expectedRevision");
            if !allowed {
                return Err(error_response(
                    "导入/编辑只接受单文件脚本 rawScript，不接受任务参数、密钥或其它字段",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        let raw = object
            .get("rawScript")
            .and_then(Value::as_str)
            .unwrap_or("");
        if raw.trim().is_empty() {
            return Err(error_response(
                "请提供单文件脚本内容 rawScript",
                StatusCode::BAD_REQUEST,
            ));
        }
        let expected_revision = match object.get("expectedRevision") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_u64().ok_or_else(|| {
                error_response("expectedRevision 必须是整数", StatusCode::BAD_REQUEST)
            })?),
        };
        Ok((raw.to_string(), expected_revision))
    }

    pub(super) async fn import_task_plugin(
        state: AppState,
        actor: String,
        request: Request,
    ) -> Reply {
        let (raw, _) = read_raw_script(request, false).await?;
        let store = drafts(&state);
        let record = store
            .save_script(&actor, &raw, None, None)
            .map_err(|error| map_draft_error(&error))?;
        let plugin = draft_to_json(&record, false).map_err(|error| map_draft_error(&error))?;
        Ok(no_store(json!({
            "plugin": plugin,
            "draft": true,
            "approvalRequired": true,
            "runnable": false,
            "message": "已保存为停用草稿；草稿未经插件中心审批，不会运行",
        })))
    }

    pub(super) async fn update_task_plugin(
        state: AppState,
        actor: String,
        id: String,
        request: Request,
    ) -> Reply {
        let (raw, expected_revision) = read_raw_script(request, true).await?;
        let store = drafts(&state);
        if store
            .get(&id)
            .map_err(|error| map_draft_error(&error))?
            .is_none()
        {
            let enabled_plugins =
                list_enabled_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
            if enabled_plugins.iter().any(|plugin| plugin.view.id == id) {
                return Err(error_response(
                    "已审批启用的任务插件不可直接编辑；请导入为新版本草稿，经插件中心审批后生效",
                    StatusCode::CONFLICT,
                ));
            }
            return Err(error_response("草稿不存在", StatusCode::NOT_FOUND));
        }
        let record = store
            .save_script(&actor, &raw, Some(&id), expected_revision)
            .map_err(|error| map_draft_error(&error))?;
        let plugin = draft_to_json(&record, false).map_err(|error| map_draft_error(&error))?;
        Ok(no_store(json!({
            "plugin": plugin,
            "draft": true,
            "approvalRequired": true,
            "runnable": false,
            "message": "草稿已保存；未经插件中心审批不会运行",
        })))
    }

    pub(super) fn delete_task_plugin(state: AppState, id: String) -> Reply {
        let store = drafts(&state);
        if store.delete(&id).map_err(|error| map_draft_error(&error))? {
            return Ok(no_store(json!({"deleted": id, "draft": true})));
        }
        let enabled_plugins =
            list_enabled_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
        if enabled_plugins.iter().any(|plugin| plugin.view.id == id) {
            return Err(error_response(
                "已启用的任务插件请通过插件中心停用或卸载；此处只能删除草稿",
                StatusCode::CONFLICT,
            ));
        }
        Err(error_response("草稿不存在", StatusCode::NOT_FOUND))
    }

    pub(super) fn get_task_plugin_draft(state: AppState, id: String) -> Reply {
        let store = drafts(&state);
        let record = store
            .get(&id)
            .map_err(|error| map_draft_error(&error))?
            .ok_or_else(|| error_response("草稿不存在", StatusCode::NOT_FOUND))?;
        let draft = draft_to_json(&record, true).map_err(|error| map_draft_error(&error))?;
        Ok(no_store(json!({"draft": draft})))
    }

    /// Export an A2A single-file task script: header + script body only.
    /// Task job values, encrypted secrets, storage snapshots and run history
    /// live in `TaskStore` and are never read or included here.
    pub(super) fn export_task_plugin(
        state: AppState,
        id: String,
        version: Option<String>,
    ) -> Reply {
        let store = drafts(&state);
        if let Some(record) = store.get(&id).map_err(|error| map_draft_error(&error))? {
            let requested = version.unwrap_or_else(|| record.active_version.clone());
            let Some(entry) = record.versions.get(&requested) else {
                return Err(error_response(
                    &format!("草稿版本「{requested}」不存在"),
                    StatusCode::NOT_FOUND,
                ));
            };
            return Ok(no_store(json!({
                "filename": format!("{}-{}.task-plugin.js", record.id, entry.version),
                "content": entry.raw_script.clone(),
                "sha256": entry.sha256.clone(),
                "version": entry.version.clone(),
                "draft": true,
                "approvalRequired": true,
                "runnable": false,
            })));
        }
        let enabled_plugins =
            list_enabled_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
        let Some(plugin) = enabled_plugins.iter().find(|item| item.view.id == id) else {
            return Err(error_response(
                "未找到草稿或已启用任务插件",
                StatusCode::NOT_FOUND,
            ));
        };
        if let Some(requested) = version {
            if requested != plugin.version {
                return Err(error_response(
                    &format!("版本「{requested}」不是已启用的任务插件版本"),
                    StatusCode::NOT_FOUND,
                ));
            }
        }
        let content = plugin.view.serialize_single_file();
        let sha256 = sha256_hex(&content);
        Ok(no_store(json!({
            "filename": format!("{}-{}.task-plugin.js", plugin.view.id, plugin.version),
            "content": content,
            "sha256": sha256,
            "version": plugin.version,
            "draft": false,
            "approvalRequired": false,
            "runnable": true,
        })))
    }

    const MAX_TASK_EXPORT_ZIP_BYTES: usize = 2 * 1024 * 1024;

    fn safe_export_zip_filename(id: &str, version: &str) -> String {
        let clean = |raw: &str, fallback: &str| -> String {
            let mut out = String::with_capacity(raw.len());
            for ch in raw.chars() {
                if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                    out.push(ch);
                } else {
                    out.push('-');
                }
            }
            let trimmed = out.trim_matches(['.', '-']);
            if trimmed.is_empty() {
                fallback.to_string()
            } else {
                trimmed.to_string()
            }
        };
        format!("{}-{}.zip", clean(id, "plugin"), clean(version, "0.0.0"))
    }

    /// Build a re-importable ZIP containing `pack.json`, `script.js` and optional
    /// `icon.<ext>`. Matches both AIGX `scheduled_task.rs` package inspection and
    /// A2A's task ZIP layout. Icon bytes are written once as a file (and cleared
    /// from the script header) so scripts stay well under the script byte cap.
    pub(super) fn build_task_export_zip(
        view: &TaskPluginView,
    ) -> Result<(String, Vec<u8>), String> {
        use base64::Engine as _;
        use std::io::Write as _;

        let icon_raw = view.icon.trim();
        let icon_entry: Option<(&'static str, Vec<u8>)> =
            icon_raw.split_once(";base64,").and_then(|(prefix, b64)| {
                let filename = match prefix {
                    "data:image/png" => "icon.png",
                    "data:image/webp" => "icon.webp",
                    "data:image/svg+xml" => "icon.svg",
                    _ => return None,
                };
                base64::engine::general_purpose::STANDARD
                    .decode(b64.trim())
                    .ok()
                    .filter(|bytes| !bytes.is_empty() && bytes.len() <= 256 * 1024)
                    .map(|bytes| (filename, bytes))
            });

        let mut script_view = view.clone();
        if icon_entry.is_some() {
            script_view.icon.clear();
        }
        let script = script_view.serialize_single_file();
        let manifest = serde_json::to_vec_pretty(&json!({
            "id": view.id,
            "name": view.name,
            "version": view.version,
            "description": view.description,
            "target": "task-script",
            "category": "scheduled_task",
            "entry": "script.js",
        }))
        .map_err(|error| format!("序列化 pack.json 失败：{error}"))?;

        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer
                .start_file("pack.json", options)
                .map_err(|error| format!("写入 pack.json 失败：{error}"))?;
            writer
                .write_all(&manifest)
                .map_err(|error| format!("写入 pack.json 内容失败：{error}"))?;
            writer
                .start_file("script.js", options)
                .map_err(|error| format!("写入 script.js 失败：{error}"))?;
            writer
                .write_all(script.as_bytes())
                .map_err(|error| format!("写入 script.js 内容失败：{error}"))?;
            if let Some((icon_name, icon_bytes)) = icon_entry {
                writer
                    .start_file(icon_name, options)
                    .map_err(|error| format!("写入图标失败：{error}"))?;
                writer
                    .write_all(&icon_bytes)
                    .map_err(|error| format!("写入图标内容失败：{error}"))?;
            }
            writer
                .finish()
                .map_err(|error| format!("完成 ZIP 打包失败：{error}"))?;
        }

        let bytes = cursor.into_inner();
        if bytes.is_empty() || bytes.len() > MAX_TASK_EXPORT_ZIP_BYTES {
            return Err("导出 ZIP 超过 2 MB 上限".to_string());
        }
        Ok((safe_export_zip_filename(&view.id, &view.version), bytes))
    }

    pub(super) fn export_task_plugin_zip(
        state: AppState,
        id: String,
        version: Option<String>,
    ) -> Reply {
        let store = drafts(&state);
        let view = if let Some(record) = store.get(&id).map_err(|error| map_draft_error(&error))? {
            let requested = version.unwrap_or_else(|| record.active_version.clone());
            let Some(entry) = record.versions.get(&requested) else {
                return Err(error_response(
                    &format!("草稿版本「{requested}」不存在"),
                    StatusCode::NOT_FOUND,
                ));
            };
            TaskPluginView::parse_script(&entry.raw_script)
                .map_err(|error| error_response(&error, StatusCode::UNPROCESSABLE_ENTITY))?
        } else {
            let enabled_plugins =
                list_enabled_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
            let Some(plugin) = enabled_plugins.iter().find(|item| item.view.id == id) else {
                return Err(error_response(
                    "未找到草稿或已启用任务插件",
                    StatusCode::NOT_FOUND,
                ));
            };
            if let Some(requested) = version.as_ref() {
                if requested != &plugin.version {
                    return Err(error_response(
                        &format!("版本「{requested}」不是已启用的任务插件版本"),
                        StatusCode::NOT_FOUND,
                    ));
                }
            }
            plugin.view.clone()
        };
        let version_value = view.version.clone();
        let (filename, bytes) = build_task_export_zip(&view)
            .map_err(|error| error_response(&error, StatusCode::BAD_REQUEST))?;
        use base64::Engine as _;
        let size = bytes.len();
        let zip_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(no_store(json!({
            "filename": filename,
            "zipBase64": zip_base64,
            "size": size,
            "version": version_value,
        })))
    }

    pub(super) fn activate_task_plugin_version(
        state: AppState,
        actor: String,
        id: String,
        version: String,
    ) -> Reply {
        let store = drafts(&state);
        let record = store
            .activate_version(&actor, &id, &version)
            .map_err(|error| map_draft_error(&error))?;
        let plugin = draft_to_json(&record, false).map_err(|error| map_draft_error(&error))?;
        Ok(no_store(json!({
            "plugin": plugin,
            "draft": true,
            "approvalRequired": true,
            "runnable": false,
        })))
    }

    pub(super) fn delete_task_plugin_version(
        state: AppState,
        actor: String,
        id: String,
        version: String,
    ) -> Reply {
        let store = drafts(&state);
        let record = store
            .delete_version(&actor, &id, &version)
            .map_err(|error| map_draft_error(&error))?;
        let plugin = draft_to_json(&record, false).map_err(|error| map_draft_error(&error))?;
        Ok(no_store(json!({
            "plugin": plugin,
            "draft": true,
            "approvalRequired": true,
            "runnable": false,
        })))
    }

    /// All scheduled-task install records regardless of enabled state, so the
    /// UI can tell 未安装 / 已停用 / 运行器未就绪 apart for old job links.
    fn install_states(store: &TaskStore) -> anyhow::Result<Vec<Value>> {
        let center = Registry::with_artifacts(store.file_store().as_ref(), store.data_dir())?;
        let installs = center.list_installs()?;
        let mut rows = Vec::new();
        for record in installs {
            if !record
                .versions
                .values()
                .any(|version| version.category == Category::ScheduledTask)
            {
                continue;
            }
            let state = serde_json::to_value(record.state)
                .unwrap_or_else(|_| Value::String("unknown".to_string()));
            let installed_versions: Vec<String> = record
                .versions
                .values()
                .filter(|version| version.category == Category::ScheduledTask && version.installed)
                .map(|version| version.version.clone())
                .collect();
            let disabled = record.state != PluginState::Enabled;
            rows.push(json!({
                "pluginId": record.plugin_id,
                "state": state,
                "disabled": disabled,
                "activeVersion": record.active_version,
                "installedVersions": installed_versions,
            }));
        }
        rows.sort_by(|a, b| {
            a.get("pluginId")
                .and_then(Value::as_str)
                .cmp(&b.get("pluginId").and_then(Value::as_str))
        });
        Ok(rows)
    }

    /// Availability of one task plugin, reusing the enabled-resolved list and
    /// plugin-center install states (no heuristics).
    fn plugin_availability(store: &TaskStore, plugin_id: &str) -> anyhow::Result<Value> {
        let enabled = list_enabled_task_plugins(store)?;
        if let Some(plugin) = enabled.iter().find(|item| item.view.id == plugin_id) {
            let runtime_ready = plugin.runtime_ready;
            return Ok(json!({
                "pluginId": plugin_id,
                "available": runtime_ready,
                "state": if runtime_ready { "ready" } else { "runner_not_ready" },
                "runtimeReady": runtime_ready,
                "version": plugin.version,
            }));
        }
        let center = Registry::with_artifacts(store.file_store().as_ref(), store.data_dir())?;
        let installs = center.list_installs()?;
        if let Some(record) = installs
            .into_iter()
            .find(|item| item.plugin_id == plugin_id)
        {
            let state = match record.state {
                PluginState::Uninstalled => "not_installed",
                PluginState::Enabled => "runner_not_ready",
                PluginState::Disabled | PluginState::Approved => "disabled",
            };
            return Ok(json!({
                "pluginId": plugin_id,
                "available": false,
                "state": state,
                "runtimeReady": false,
                "version": record.active_version,
            }));
        }
        Ok(json!({
            "pluginId": plugin_id,
            "available": false,
            "state": "not_installed",
            "runtimeReady": false,
        }))
    }

    /// Export a schedule template: cron, timezone, timeout and plugin identity
    /// only. Job name, form values, encrypted secrets, run results and history
    /// are deliberately excluded.
    pub(super) fn export_job_template(state: AppState, id: String) -> Reply {
        let store = tasks(&state);
        let record = store
            .get_job_record(&id)
            .map_err(|error| map_error(&error))?
            .ok_or_else(|| error_response("定时任务不存在", StatusCode::NOT_FOUND))?;
        let job = &record.view;
        let enabled = list_enabled_task_plugins(&store).map_err(|error| map_error(&error))?;
        let plugin_version = enabled
            .iter()
            .find(|item| item.view.id == job.plugin_id)
            .map(|item| item.version.clone());
        let template = json!({
            "schema": TEMPLATE_SCHEMA,
            "kind": TEMPLATE_KIND,
            "pluginId": job.plugin_id.clone(),
            "pluginVersion": plugin_version,
            "cronExpression": job.cron_expression.clone(),
            "timezone": job.timezone.clone(),
            "timeoutSeconds": job.timeout_seconds,
        });
        let content = serde_json::to_string_pretty(&template).unwrap_or_else(|_| "{}".to_string());
        Ok(no_store(json!({
            "filename": format!("schedule-template-{}.json", job.plugin_id),
            "content": content,
            "template": template,
        })))
    }

    /// Validate an imported schedule template and return the disabled draft
    /// prefill plus honest plugin availability (未安装 / 已停用 / 运行器未就绪).
    /// Normalized, validated schedule template fields (no job values/secrets).
    pub(super) struct TemplateFields {
        pub(super) plugin_id: String,
        pub(super) plugin_version: Option<String>,
        pub(super) cron: String,
        pub(super) timezone: String,
        pub(super) timeout_seconds: i64,
    }

    /// Whitelist-only schedule template validation: schema/kind/pluginId/
    /// pluginVersion/cronExpression/timezone/timeoutSeconds. Any other key
    /// (job values, secrets, results, history) is rejected.
    pub(super) fn parse_template_fields(
        payload: &Value,
    ) -> Result<TemplateFields, (StatusCode, Json<Value>)> {
        let Some(object) = payload.as_object() else {
            return Err(error_response(
                "调度模板必须是 JSON 对象",
                StatusCode::BAD_REQUEST,
            ));
        };
        let allowed = [
            "schema",
            "kind",
            "pluginId",
            "pluginVersion",
            "cronExpression",
            "timezone",
            "timeoutSeconds",
        ];
        for key in object.keys() {
            if !allowed.contains(&key.as_str()) {
                return Err(error_response(
                        "调度模板只允许 schema/kind/pluginId/pluginVersion/cronExpression/timezone/timeoutSeconds；不含任务参数、密钥或运行结果",
                        StatusCode::BAD_REQUEST,
                    ));
            }
        }
        if let Some(kind) = object.get("kind").and_then(Value::as_str) {
            if kind != TEMPLATE_KIND {
                return Err(error_response(
                    "不是 AIGX 调度模板（kind 不匹配）",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        if let Some(schema) = object.get("schema").and_then(Value::as_i64) {
            if schema != TEMPLATE_SCHEMA {
                return Err(error_response(
                    "不支持的调度模板版本",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        let plugin_id = object
            .get("pluginId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !valid_slug(&plugin_id) {
            return Err(error_response(
                "调度模板缺少有效的 pluginId",
                StatusCode::BAD_REQUEST,
            ));
        }
        let cron_raw = object
            .get("cronExpression")
            .and_then(Value::as_str)
            .unwrap_or("");
        let cron =
            validate_cron(cron_raw).map_err(|error| map_error(&anyhow::Error::from(error)))?;
        let tz_raw = object
            .get("timezone")
            .and_then(Value::as_str)
            .unwrap_or("Asia/Shanghai");
        let timezone =
            validate_timezone(tz_raw).map_err(|error| map_error(&anyhow::Error::from(error)))?;
        let timeout_seconds = match object.get("timeoutSeconds") {
            None | Some(Value::Null) => 60,
            Some(value) => value
                .as_i64()
                .filter(|value| (1..=300).contains(value))
                .ok_or_else(|| {
                    error_response("超时时间必须是 1–300 的整数秒", StatusCode::BAD_REQUEST)
                })?,
        };
        let plugin_version = object
            .get("pluginVersion")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        Ok(TemplateFields {
            plugin_id,
            plugin_version,
            cron,
            timezone,
            timeout_seconds,
        })
    }

    pub(super) async fn validate_job_template(state: AppState, request: Request) -> Reply {
        let payload: Value = read_json(request, MAX_TEMPLATE_BODY).await?;
        let TemplateFields {
            plugin_id,
            plugin_version,
            cron,
            timezone,
            timeout_seconds,
        } = parse_template_fields(&payload)?;
        let availability =
            plugin_availability(&tasks(&state), &plugin_id).map_err(|error| map_error(&error))?;
        let resolved_version = availability
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        let version_mismatch = match (&plugin_version, &resolved_version) {
            (Some(expected), Some(actual)) => expected != actual,
            _ => false,
        };
        let template = json!({
            "schema": TEMPLATE_SCHEMA,
            "kind": TEMPLATE_KIND,
            "pluginId": plugin_id.clone(),
            "pluginVersion": plugin_version,
            "cronExpression": cron.clone(),
            "timezone": timezone.clone(),
            "timeoutSeconds": timeout_seconds,
        });
        Ok(no_store(json!({
            "valid": true,
            "template": template,
            "plugin": availability,
            "versionMismatch": version_mismatch,
            "draft": {
                "pluginId": plugin_id,
                "cronExpression": cron,
                "timezone": timezone,
                "timeoutSeconds": timeout_seconds,
                "enabled": false,
            },
        })))
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::enabled::{
        check_proxy_id, cron_preview_payload, parse_template_fields, validate_cron_payload,
        InlinePatchBody,
    };
    use serde_json::json;

    #[test]
    fn unpersisted_success_is_explicit_and_not_retryable() {
        use crate::plugin_package::task_plugins::driver::{TaskExecutionOutcome, TaskPersistence};
        let mut outcome = TaskExecutionOutcome {
            success: true,
            ..Default::default()
        };
        assert!(super::enabled::report_unpersisted(&outcome).is_ok());
        outcome.persistence = TaskPersistence::Failed;
        let (status, body) = super::enabled::report_unpersisted(&outcome).unwrap_err();
        assert_eq!(status, super::StatusCode::CONFLICT);
        assert_eq!(body.0["outcome"]["success"], json!(true));
        assert_eq!(body.0["outcome"]["persistence"], json!("failed"));
        assert_eq!(body.0["success"], json!(false));
        assert_eq!(body.0["retryable"], json!(false));
    }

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

    #[test]
    fn template_fields_accept_only_schedule_identity() {
        let fields = parse_template_fields(&json!({
            "schema": 1,
            "kind": "aigx-schedule-template",
            "pluginId": "  Daily-Check ",
            "pluginVersion": "1.2.0",
            "cronExpression": "0 8 * * *",
            "timezone": "Asia/Shanghai",
            "timeoutSeconds": 90,
        }))
        .unwrap();
        assert_eq!(fields.plugin_id, "daily-check");
        assert_eq!(fields.plugin_version.as_deref(), Some("1.2.0"));
        assert_eq!(fields.cron, "0 8 * * *");
        assert_eq!(fields.timezone, "Asia/Shanghai");
        assert_eq!(fields.timeout_seconds, 90);

        let defaults = parse_template_fields(&json!({
            "pluginId": "daily-check",
            "cronExpression": "0 8 * * *",
        }))
        .unwrap();
        assert_eq!(defaults.timezone, "Asia/Shanghai");
        assert_eq!(defaults.timeout_seconds, 60);
        assert!(defaults.plugin_version.is_none());
    }

    #[test]
    fn template_fields_reject_values_secrets_and_bad_input() {
        for bad in [
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "values": {"token": "x"}}),
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "secrets": {"k": "v"}}),
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "lastStatus": "success"}),
            json!({"pluginId": "Bad Id", "cronExpression": "0 8 * * *"}),
            json!({"pluginId": "daily-check", "cronExpression": "not a cron"}),
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "timezone": "Mars/Base"}),
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "timeoutSeconds": 0}),
            json!({"pluginId": "daily-check", "cronExpression": "0 8 * * *", "timeoutSeconds": 301}),
            json!({"kind": "other", "pluginId": "daily-check", "cronExpression": "0 8 * * *"}),
            json!({"schema": 2, "pluginId": "daily-check", "cronExpression": "0 8 * * *"}),
            json!(["not", "an", "object"]),
        ] {
            assert!(parse_template_fields(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn task_export_zip_is_reimportable_and_strips_inline_icon() {
        use crate::plugin_package::task_plugins::types::TaskPluginView;
        use base64::Engine as _;
        use std::io::Read as _;

        const SCRIPT: &str = "/* @agent2api-task-plugin\n{\"id\":\"fixture-task\",\"name\":\"Fixture Task\",\"version\":\"1.2.3\",\"description\":\"fixture\",\"defaultCron\":\"5 6 * * *\",\"defaultTimezone\":\"UTC\",\"defaultTimeout\":45,\"permissions\":{\"domains\":[\"example.com\"],\"notify\":false,\"captcha\":false},\"fields\":[],\"actions\":[],\"statusFields\":[]}\n*/\nexport async function onSchedule(ctx) { return { message: \"ok\" }; }\n";
        let mut view = TaskPluginView::parse_script(SCRIPT).unwrap();
        let icon_bytes = b"fake-png-bytes";
        view.icon = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(icon_bytes)
        );

        let (filename, bytes) = super::enabled::build_task_export_zip(&view).unwrap();
        assert_eq!(filename, "fixture-task-1.2.3.zip");

        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut pack_text = String::new();
        archive
            .by_name("pack.json")
            .unwrap()
            .read_to_string(&mut pack_text)
            .unwrap();
        let pack: serde_json::Value = serde_json::from_str(&pack_text).unwrap();
        assert_eq!(pack["id"], "fixture-task");
        assert_eq!(pack["version"], "1.2.3");
        assert_eq!(pack["category"], "scheduled_task");
        assert_eq!(pack["target"], "task-script");
        assert_eq!(pack["entry"], "script.js");

        let mut script_text = String::new();
        archive
            .by_name("script.js")
            .unwrap()
            .read_to_string(&mut script_text)
            .unwrap();
        assert!(
            !script_text.contains("data:image/png"),
            "icon must be stripped from script header"
        );
        let reparsed = TaskPluginView::parse_script(&script_text).unwrap();
        assert_eq!(reparsed.id, "fixture-task");
        assert_eq!(reparsed.version, "1.2.3");

        let mut saved_icon = Vec::new();
        archive
            .by_name("icon.png")
            .unwrap()
            .read_to_end(&mut saved_icon)
            .unwrap();
        assert_eq!(saved_icon, icon_bytes);
    }

    #[test]
    fn task_export_zip_without_icon_and_sanitized_filename() {
        use crate::plugin_package::task_plugins::types::TaskPluginView;
        const SCRIPT: &str = "/* @agent2api-task-plugin\n{\"id\":\"plain-task\",\"name\":\"Plain\",\"version\":\"0.1.0\"}\n*/\nexport async function onSchedule(ctx) { return {}; }\n";
        let mut view = TaskPluginView::parse_script(SCRIPT).unwrap();
        view.icon = String::new();
        view.id = "  ../weird id  ".to_string();
        let (filename, bytes) = super::enabled::build_task_export_zip(&view).unwrap();
        assert!(!filename.contains('/') && !filename.contains('\\'));
        assert!(!filename.contains(".."));
        assert!(filename.ends_with(".zip"));
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        assert!(archive.by_name("icon.png").is_err());
        assert!(archive.by_name("script.js").is_ok());
    }
}
