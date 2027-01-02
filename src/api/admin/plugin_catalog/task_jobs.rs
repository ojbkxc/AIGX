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

pub(crate) async fn preview_script(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::preview_script(request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
        Err(unavailable())
    }
}

pub(crate) async fn pending_captchas(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::pending_captchas().await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn complete_captcha(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::complete_captcha(request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request);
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

pub(crate) async fn patch_task_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::patch_task_plugin(state, id, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request);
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
    /// An explicit choice must never fall through to the other record. Older
    /// clients omit this flag and retain draft-first resolution.
    #[serde(default)]
    draft: Option<bool>,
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
        enabled::export_task_plugin(state, id, query.version, query.draft)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.version, query.draft);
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
        enabled::export_task_plugin_zip(state, id, query.version, query.draft)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.version, query.draft);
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
    use crate::plugin_package::artifacts::ArtifactStore;
    use crate::plugin_package::center::{
        check_approval, Category, PluginState, Registry, VersionRecord,
    };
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
    use crate::plugin_package::PackageKind;
    use crate::plugin_runtime::{global_registry, PluginFamily, RunnerState};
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

    /// A2A v3.7.4 job/action payloads carry `proxyId`. Empty means no task
    /// proxy (direct connection); a non-empty id must name an enabled node in
    /// the administrator's proxy pool, resolved at execution time.
    pub(super) fn check_proxy_id(proxy_id: Option<&str>) -> Result<(), String> {
        match proxy_id {
            None => Ok(()),
            Some(value) if value.trim().is_empty() => Ok(()),
            Some(value) => {
                let id = value.trim();
                if id.len() > 128 {
                    return Err("代理节点 ID 过长".to_string());
                }
                match crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}"))) {
                    Ok(Some(url)) if !url.trim().is_empty() => Ok(()),
                    _ => Err("任务网络代理节点不存在、已停用或不可用".to_string()),
                }
            }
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

    /// A2A `patch`（`PATCH /{id}`、`POST /{id}`、`POST /{id}/permissions` 共用）接受的字段。
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct PluginPatch {
        pub enabled: Option<bool>,
    }

    pub(super) fn parse_plugin_patch(payload: &Value) -> Result<PluginPatch, String> {
        let object = payload
            .as_object()
            .ok_or_else(|| "请求体必须是 JSON 对象".to_string())?;
        let flag = |key: &str| -> Result<Option<bool>, String> {
            match object.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::Bool(value)) => Ok(Some(*value)),
                Some(_) => Err(format!("{key} 必须是 true 或 false")),
            }
        };
        let enabled = flag("enabled")?;
        let notify_allowed = flag("notifyAllowed")?;
        let captcha_allowed = flag("captchaAllowed")?;
        if enabled.is_none() && notify_allowed.is_none() && captcha_allowed.is_none() {
            return Err("没有需要更新的字段".to_string());
        }
        if captcha_allowed == Some(true) {
            return Err(
                "captchaAllowed 由已批准脚本声明的 permissions.captcha 决定（管理台待处理人机验证作答），不能通过 PATCH 开启"
                    .to_string(),
            );
        }
        if notify_allowed == Some(true) {
            return Err(
                "notifyAllowed 由已批准脚本声明的 permissions.notify 与通知中心渠道决定，不能通过 PATCH 开启"
                    .to_string(),
            );
        }
        Ok(PluginPatch { enabled })
    }

    pub(super) fn next_plugin_enabled(current: bool, patch: &PluginPatch) -> bool {
        patch.enabled.unwrap_or(current)
    }

    /// 插件中心 `state` 到对外 `enabled` 的映射：Enabled → true，Disabled/Approved → false。
    /// 存量已启用安装记录在插件中心即 `PluginState::Enabled`，天然默认启用而非停用。
    pub(super) fn install_state_enabled(state: PluginState) -> bool {
        state == PluginState::Enabled
    }

    pub(super) fn task_plugin_entry_json(
        view: &TaskPluginView,
        archive_sha256: &str,
        module_sha256: &str,
        runtime_ready: bool,
        enabled: bool,
    ) -> Value {
        let mut entry = serde_json::to_value(view).unwrap_or(Value::Null);
        if let Some(object) = entry.as_object_mut() {
            object.insert(
                "archiveSha256".to_string(),
                Value::String(archive_sha256.to_string()),
            );
            object.insert(
                "moduleSha256".to_string(),
                Value::String(module_sha256.to_string()),
            );
            object.insert("runtimeReady".to_string(), Value::Bool(runtime_ready));
            let notify_configured = crate::plugin_runtime::task_notify_configured();
            object.insert(
                "notifyChannel".to_string(),
                Value::String(
                    if notify_configured {
                        "notification_center"
                    } else {
                        "not_configured"
                    }
                    .to_string(),
                ),
            );
            object.insert(
                "captchaChannel".to_string(),
                Value::String("admin_console".to_string()),
            );
            object.insert("enabled".to_string(), Value::Bool(enabled));
            // 通知与验证码权限都由已批准脚本声明的 permissions 决定（审批时已复核）：
            // 通知需通知中心已接入投递通道；验证码由管理台「待处理人机验证」作答。
            object.insert(
                "notifyAllowed".to_string(),
                Value::Bool(view.declares_notify && notify_configured),
            );
            object.insert(
                "captchaAllowed".to_string(),
                Value::Bool(view.declares_captcha),
            );
        }
        entry
    }

    struct ManagedTaskPlugin {
        view: TaskPluginView,
        archive_sha256: String,
        module_sha256: String,
        runtime_ready: bool,
        enabled: bool,
        revision: u64,
        active_version: String,
    }

    fn managed_plugin_entry_json(plugin: &ManagedTaskPlugin) -> Value {
        task_plugin_entry_json(
            &plugin.view,
            &plugin.archive_sha256,
            &plugin.module_sha256,
            plugin.runtime_ready,
            plugin.enabled,
        )
    }

    /// 已安装（含已停用）的 ScheduledTask 插件中心安装记录，经完整模块字节/审批校验后解析。
    /// 与 `list_enabled_task_plugins` 的区别仅在于保留 `enabled=false` 的停用安装供管理界面
    /// 重新启用；执行端（`resolve_enabled_plugin`）仍然只认启用状态，停用插件不会被执行。
    fn list_managed_task_plugins(store: &TaskStore) -> anyhow::Result<Vec<ManagedTaskPlugin>> {
        let center = Registry::with_artifacts(store.file_store().as_ref(), store.data_dir())?;
        let installs = center.list_installs()?;
        let artifacts = ArtifactStore::new(store.data_dir());
        let runners = global_registry();
        let mut managed = Vec::new();
        for record in installs {
            if record.state == PluginState::Uninstalled {
                continue;
            }
            let Some(active) = record.active_version.as_deref() else {
                continue;
            };
            let Some(version) = record.versions.get(active) else {
                continue;
            };
            if version.category != Category::ScheduledTask || !version.installed {
                continue;
            }
            let enabled = install_state_enabled(record.state);
            match read_managed_view(&artifacts, &record.plugin_id, version) {
                Ok(view) => {
                    let runtime_ready = enabled
                        && runners
                            .versions(&record.plugin_id)
                            .iter()
                            .any(|descriptor| {
                                descriptor.version == version.version
                                    && descriptor.family == PluginFamily::QuickJsTask
                                    && descriptor.state == RunnerState::Ready
                            });
                    managed.push(ManagedTaskPlugin {
                        view,
                        archive_sha256: version.archive_sha256.clone(),
                        module_sha256: version.module_sha256.clone(),
                        runtime_ready,
                        enabled,
                        revision: record.revision,
                        active_version: active.to_string(),
                    });
                }
                Err(error) => {
                    tracing::warn!(
                        plugin_id = %record.plugin_id,
                        %error,
                        "skipping unreadable scheduled task plugin install"
                    );
                }
            }
        }
        managed.sort_by(|a, b| {
            a.view
                .name
                .cmp(&b.view.name)
                .then_with(|| a.view.id.cmp(&b.view.id))
        });
        Ok(managed)
    }

    fn read_managed_view(
        artifacts: &ArtifactStore,
        plugin_id: &str,
        version: &VersionRecord,
    ) -> anyhow::Result<TaskPluginView> {
        check_approval(version).map_err(|_| {
            anyhow::Error::from(TaskRefusal::Conflict(
                "插件审批证据已过期或无效".to_string(),
            ))
        })?;
        let module = artifacts
            .read_module(&version.module_sha256, PackageKind::ScheduledTask)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        if module.len() as u64 != version.module_bytes {
            return Err(TaskRefusal::Corrupt.into());
        }
        let script =
            std::str::from_utf8(&module).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
        let view = TaskPluginView::parse_script(script)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
        if view.id != plugin_id || view.version != version.version {
            return Err(TaskRefusal::Corrupt.into());
        }
        Ok(view)
    }

    /// A2A `task_plugins::patch`：`enabled` 启停经插件中心既有 enable/disable 生命周期执行
    /// （审批复核、runner 同步与失败回滚、revision CAS 全部沿用插件中心逻辑），
    /// 草稿不可通过此接口绕过审批启用。
    pub(super) async fn patch_task_plugin(state: AppState, id: String, request: Request) -> Reply {
        let headers = request.headers().clone();
        let payload: Value = read_json(request, MAX_INLINE_BODY).await?;
        let patch = parse_plugin_patch(&payload)
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
        let store = tasks(&state);
        let managed = list_managed_task_plugins(&store).map_err(|error| map_error(&error))?;
        let Some(current) = managed.iter().find(|plugin| plugin.view.id == id) else {
            if drafts(&state)
                .get(&id)
                .map_err(|error| map_draft_error(&error))?
                .is_some()
            {
                return Err(error_response(
                    "草稿未经插件中心审批安装，不能通过启停开关启用；请先在插件中心安装审批",
                    StatusCode::BAD_REQUEST,
                ));
            }
            return Err(error_response(
                "定时任务插件不存在",
                StatusCode::BAD_REQUEST,
            ));
        };

        if let Some(requested) = patch.enabled {
            if requested != current.enabled {
                let body_json = if requested {
                    json!({ "version": current.active_version, "expected_revision": current.revision })
                } else {
                    json!({ "expected_revision": current.revision })
                };
                let mut builder = axum::http::Request::builder()
                    .method(axum::http::Method::POST)
                    .uri(if requested {
                        "/api/plugins/center/enable"
                    } else {
                        "/api/plugins/center/disable"
                    });
                for (key, value) in headers.iter() {
                    if *key != axum::http::header::CONTENT_TYPE
                        && *key != axum::http::header::CONTENT_LENGTH
                    {
                        builder = builder.header(key, value);
                    }
                }
                let inner = builder
                    .header(axum::http::header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from(body_json.to_string()))
                    .map_err(|_| {
                        error_response(
                            "Could not build plugin lifecycle request",
                            StatusCode::INTERNAL_SERVER_ERROR,
                        )
                    })?;
                let lifecycle = if requested {
                    crate::api::admin::plugin_catalog::center::enable_install(
                        State(state.clone()),
                        Path(id.clone()),
                        inner,
                    )
                    .await
                } else {
                    crate::api::admin::plugin_catalog::center::disable_install(
                        State(state.clone()),
                        Path(id.clone()),
                        inner,
                    )
                    .await
                };
                let _ = lifecycle?;
            }
        }

        let updated = list_managed_task_plugins(&store)
            .map_err(|error| map_error(&error))?
            .into_iter()
            .find(|plugin| plugin.view.id == id)
            .ok_or_else(|| {
                error_response(
                    "启停后未找到该任务插件记录",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?;
        if updated.enabled != next_plugin_enabled(current.enabled, &patch) {
            return Err(error_response("启停状态未按请求生效", StatusCode::CONFLICT));
        }
        let entry = managed_plugin_entry_json(&updated);
        Ok(no_store(json!({ "plugin": entry })))
    }

    pub(super) fn list_plugins(state: &AppState) -> Reply {
        let store = tasks(state);
        // A2A `store::list_plugins()` 返回全部安装记录（含 enabled=false），前端据此启停；
        // AIGX 对应插件中心里已安装的 ScheduledTask 记录（含停用状态），逐条带真实 `enabled`。
        let plugins = list_managed_task_plugins(&store).map_err(|error| map_error(&error))?;
        let entries: Vec<Value> = plugins.iter().map(managed_plugin_entry_json).collect();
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
            "proxy_supported": true,
            "notify_supported": true,
            "captcha_supported": true,
            // Draft trial-runs are available in a sandbox: no network, no
            // notify/captcha, in-memory storage only, never approved or saved.
            "preview_supported": true,
            "preview_reason": Value::Null,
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

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct PreviewBody {
        raw_script: String,
        #[serde(default)]
        action_id: Option<String>,
        #[serde(default)]
        values: serde_json::Map<String, Value>,
        #[serde(default)]
        storage: std::collections::BTreeMap<String, String>,
    }

    /// Single-flight guard: only one draft preview runs at a time so an
    /// administrator cannot exhaust the server with parallel QuickJS runs.
    static PREVIEW_GUARD: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

    /// `POST /api/task-plugins/preview` — sandboxed trial run of an unsaved
    /// draft script (header + body). Never installs, approves or persists
    /// anything; outbound HTTP, notify and captcha are denied and storage is
    /// kept in memory for this run only.
    pub(super) async fn preview_script(request: Request) -> Reply {
        let body: PreviewBody = read_json(request, MAX_SCRIPT_BODY).await?;
        if body.raw_script.trim().is_empty() {
            return Err(error_response("请先输入任务脚本", StatusCode::BAD_REQUEST));
        }
        if let Some(action) = body.action_id.as_deref() {
            if action.is_empty()
                || action.len() > 128
                || !action
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            {
                return Err(error_response("任务动作 ID 无效", StatusCode::BAD_REQUEST));
            }
        }
        if let Err(message) =
            crate::plugin_runtime::task::validate_initial_storage_map(&body.storage)
        {
            return Err(error_response(&message, StatusCode::BAD_REQUEST));
        }
        let Ok(_permit) = PREVIEW_GUARD.try_acquire() else {
            return Err(error_response(
                "已有试跑正在进行，请稍后再试",
                StatusCode::TOO_MANY_REQUESTS,
            ));
        };
        let form: std::collections::BTreeMap<String, Value> = body.values.into_iter().collect();
        let (outcome, storage) = crate::plugin_package::task_plugins::driver::preview_script(
            &body.raw_script,
            body.action_id,
            form,
            body.storage,
            30,
        )
        .await;
        Ok(no_store(json!({
            "outcome": outcome,
            "storage": storage,
        })))
    }

    /// `GET /api/plugin-captcha/pending` — interactive captcha requests that
    /// task plugins are currently waiting on (answered in the admin console).
    pub(super) async fn pending_captchas() -> Reply {
        let pending = crate::plugin_runtime::task_captcha_broker().pending().await;
        let requests: Vec<Value> = pending
            .into_iter()
            .map(|row| {
                json!({
                    "id": row.id,
                    "options": row.options,
                    "createdAtMs": row.created_at_ms,
                })
            })
            .collect();
        Ok(no_store(json!({ "requests": requests })))
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct CompleteCaptchaBody {
        id: String,
        solution: Value,
    }

    const MAX_CAPTCHA_ANSWER_BODY: usize = 16 * 1024;

    /// `POST /api/plugin-captcha/complete` — deliver the administrator's answer
    /// to the waiting task. Returns `{completed}`; unknown/expired ids are false.
    pub(super) async fn complete_captcha(request: Request) -> Reply {
        let body: CompleteCaptchaBody = read_json(request, MAX_CAPTCHA_ANSWER_BODY).await?;
        let id = body.id.trim();
        if id.is_empty() || id.len() > 128 {
            return Err(error_response(
                "验证码请求 ID 无效",
                StatusCode::BAD_REQUEST,
            ));
        }
        if serde_json::to_vec(&body.solution)
            .map(|bytes| bytes.len())
            .unwrap_or(usize::MAX)
            > MAX_CAPTCHA_ANSWER_BODY
        {
            return Err(error_response("验证码答案过大", StatusCode::BAD_REQUEST));
        }
        let completed = crate::plugin_runtime::task_captcha_broker()
            .complete(id, body.solution)
            .await;
        Ok(no_store(json!({ "completed": completed })))
    }

    pub(super) fn list_jobs(state: &AppState) -> Reply {
        let store = tasks(state);
        let mut jobs = store.list_jobs().map_err(|error| map_error(&error))?;
        for job in &mut jobs {
            if scheduler::is_job_running(&job.id) {
                job.last_status = Some("running".to_string());
            }
        }
        // Only enabled proxy-pool nodes can be selected for a task.
        let proxies: Vec<Value> = crate::proxy_pool::list_public()
            .into_iter()
            .filter(|row| row.get("enabled").and_then(Value::as_bool) == Some(true))
            .collect();
        Ok(no_store(json!({
            "jobs": jobs,
            "proxies": proxies,
            "proxy_supported": true,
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
            let installed_plugins =
                list_managed_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
            if installed_plugins.iter().any(|plugin| plugin.view.id == id) {
                return Err(error_response(
                    "已安装的任务插件不可直接编辑；请导入为新版本草稿，经插件中心审批后生效",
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
        let installed_plugins =
            list_managed_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
        if installed_plugins.iter().any(|plugin| plugin.view.id == id) {
            return Err(error_response(
                "已安装的任务插件请通过插件中心停用或卸载；此处只能删除草稿",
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

    /// Draft lookup is optional for legacy links and forbidden for installed-only exports.
    pub(super) fn select_export_draft(
        draft: Option<bool>,
        read: impl FnOnce() -> anyhow::Result<Option<DraftRecord>>,
    ) -> Result<Option<DraftRecord>, (StatusCode, Json<Value>)> {
        if draft == Some(false) {
            return Ok(None);
        }
        let record = read().map_err(|error| map_draft_error(&error))?;
        if draft == Some(true) && record.is_none() {
            return Err(error_response("草稿不存在", StatusCode::NOT_FOUND));
        }
        Ok(record)
    }

    /// Export an A2A single-file task script: header + script body only.
    /// Task job values, encrypted secrets, storage snapshots and run history
    /// live in `TaskStore` and are never read or included here.
    pub(super) fn export_task_plugin(
        state: AppState,
        id: String,
        version: Option<String>,
        draft: Option<bool>,
    ) -> Reply {
        if let Some(record) = select_export_draft(draft, || drafts(&state).get(&id))? {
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
        let installed_plugins =
            list_managed_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
        let Some(plugin) = installed_plugins.iter().find(|item| item.view.id == id) else {
            return Err(error_response(
                "未找到草稿或已安装任务插件",
                StatusCode::NOT_FOUND,
            ));
        };
        if let Some(requested) = version {
            if requested != plugin.view.version {
                return Err(error_response(
                    &format!("版本「{requested}」不是该任务插件的版本"),
                    StatusCode::NOT_FOUND,
                ));
            }
        }
        let content = plugin.view.serialize_single_file();
        let sha256 = sha256_hex(&content);
        Ok(no_store(json!({
            "filename": format!("{}-{}.task-plugin.js", plugin.view.id, plugin.view.version),
            "content": content,
            "sha256": sha256,
            "version": plugin.view.version,
            "draft": false,
            "approvalRequired": false,
            "runnable": plugin.enabled,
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
        draft: Option<bool>,
    ) -> Reply {
        let record = select_export_draft(draft, || drafts(&state).get(&id))?;
        let is_draft = record.is_some();
        let view = if let Some(record) = record {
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
            let installed_plugins =
                list_managed_task_plugins(&tasks(&state)).map_err(|error| map_error(&error))?;
            let Some(plugin) = installed_plugins.iter().find(|item| item.view.id == id) else {
                return Err(error_response(
                    "未找到草稿或已安装任务插件",
                    StatusCode::NOT_FOUND,
                ));
            };
            if let Some(requested) = version.as_ref() {
                if requested != &plugin.view.version {
                    return Err(error_response(
                        &format!("版本「{requested}」不是该任务插件的版本"),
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
            "draft": is_draft,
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
    fn export_never_substitutes_a_namesake_for_an_explicit_origin() {
        use super::enabled::select_export_draft;
        use crate::plugin_package::task_plugins::drafts::DraftRecord;

        let record = || DraftRecord {
            id: "daily".into(),
            revision: 1,
            active_version: "1.0".into(),
            versions: Default::default(),
            created_at: 0,
            updated_at: 0,
            updated_by: String::new(),
        };
        assert!(
            select_export_draft(Some(false), || panic!("unexpected draft read"))
                .unwrap()
                .is_none()
        );
        assert_eq!(
            select_export_draft(Some(true), || Ok(None)).unwrap_err().0,
            super::StatusCode::NOT_FOUND
        );
        assert!(select_export_draft(Some(true), || Ok(Some(record())))
            .unwrap()
            .is_some());
        assert!(select_export_draft(None, || Ok(Some(record())))
            .unwrap()
            .is_some());
        assert!(select_export_draft(None, || Ok(None)).unwrap().is_none());
    }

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
    fn proxy_id_accepts_empty_and_rejects_unknown_pool_nodes() {
        assert!(check_proxy_id(None).is_ok());
        assert!(check_proxy_id(Some("")).is_ok());
        assert!(check_proxy_id(Some("  ")).is_ok());
        // The proxy pool is empty in unit tests: an unknown node is refused
        // instead of silently running without the chosen proxy.
        let error = check_proxy_id(Some("px_1")).unwrap_err();
        assert!(error.contains("代理节点不存在"), "{error}");
        let long = "x".repeat(129);
        assert!(check_proxy_id(Some(&long)).is_err());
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

    #[test]
    fn plugin_patch_enabled_roundtrip_and_legacy_default_true() {
        use crate::plugin_package::center::PluginState;
        use crate::plugin_package::task_plugins::types::TaskPluginView;

        // 存量安装记录持久化于插件中心 `state`：Enabled → enabled=true（默认启用而非全被当停用）。
        assert!(super::enabled::install_state_enabled(PluginState::Enabled));
        assert!(!super::enabled::install_state_enabled(
            PluginState::Disabled
        ));
        assert!(!super::enabled::install_state_enabled(
            PluginState::Approved
        ));

        // enabled PATCH 切换：true → false → true 逐轮持久化往返（读回 entry JSON 的 enabled）。
        let script = "/* @agent2api-task-plugin\n{\"id\":\"toggle-task\",\"name\":\"Toggle\",\"version\":\"1.0.0\"}\n*/\nexport async function onSchedule(ctx) { return {}; }\n";
        let view = TaskPluginView::parse_script(script).unwrap();

        let p1 = super::enabled::parse_plugin_patch(&json!({"enabled": false})).unwrap();
        let mut current = super::enabled::install_state_enabled(PluginState::Enabled);
        assert!(!super::enabled::next_plugin_enabled(current, &p1));
        current = super::enabled::next_plugin_enabled(current, &p1);
        let entry_off = super::enabled::task_plugin_entry_json(&view, "aa", "bb", false, current);
        assert_eq!(entry_off["enabled"], json!(false));
        assert_eq!(entry_off["runtimeReady"], json!(false));

        let p2 = super::enabled::parse_plugin_patch(&json!({"enabled": true})).unwrap();
        current = super::enabled::next_plugin_enabled(current, &p2);
        assert!(current);
        let entry_on = super::enabled::task_plugin_entry_json(&view, "aa", "bb", true, current);
        assert_eq!(entry_on["enabled"], json!(true));
        assert_eq!(entry_on["notifyAllowed"], json!(false));
        assert_eq!(entry_on["captchaAllowed"], json!(false));
    }

    #[test]
    fn plugin_patch_rejects_empty_non_bool_and_unsupported_permissions() {
        for bad in [
            json!({}),
            json!([]),
            json!({"enabled": "false"}),
            json!({"notifyAllowed": true}),
            json!({"captchaAllowed": true}),
        ] {
            assert!(
                super::enabled::parse_plugin_patch(&bad).is_err(),
                "应拒绝非法/越权补丁：{bad}"
            );
        }
        // 仅显式 false 的权限标志为兼容 no-op，不改动 enabled 当前状态。
        let noop = super::enabled::parse_plugin_patch(&json!({"notifyAllowed": false})).unwrap();
        assert!(super::enabled::next_plugin_enabled(true, &noop));
        assert!(!super::enabled::next_plugin_enabled(false, &noop));
    }
}
