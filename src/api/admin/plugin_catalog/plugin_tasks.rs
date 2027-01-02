//! 插件包声明的 `tasks.v1` 任务（运行环境检测 / 后台维护任务）。
//!
//! 对照 Agent2API `/api/plugins/tasks`、`/api/plugins/tasks/run`：只对已安装、
//! 已启用且能力声明包含 `tasks.v1` 的 WASM provider 插件调用 `tasks.list` /
//! `tasks.run`。AIGX 没有按账号或后台执行的任务状态机：`account` 非空或
//! `background=true` 明确拒绝，不伪造运行记录。任务设置保存在插件元数据 KV，
//! 执行时随 `settings` 下发给插件。
use std::{collections::BTreeMap, time::Duration};

use axum::{
    body::Bytes,
    extract::State,
    http::{header, HeaderMap, HeaderName, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
use crate::plugin_runtime::{global_registry, InvocationRequest, PluginFamily, RuntimeFailure};

type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), ReplyError>;

const LIST_TIMEOUT: Duration = Duration::from_secs(10);
const RUN_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_BODY: usize = 8 * 1024;
const MAX_TASKS_PER_PROVIDER: usize = 32;
const MAX_SETTINGS_BYTES: usize = 4 * 1024;
const SETTINGS_KEY: &str = "plugin_pack_task_settings";

fn unavailable() -> ReplyError {
    error_response(
        "Plugin pack tasks require local SQLite storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

fn reply(data: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

fn map_runtime_error(failure: &RuntimeFailure) -> ReplyError {
    let status = match failure.code.as_str() {
        "timeout" => StatusCode::GATEWAY_TIMEOUT,
        "forbidden" | "invalid_request" | "unsupported" => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::BAD_GATEWAY,
    };
    error_response(&failure.message, status)
}

fn valid_slug(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
}

fn parse_body<T: serde::de::DeserializeOwned>(body: &Bytes) -> Result<T, ReplyError> {
    if body.len() > MAX_BODY {
        return Err(error_response(
            "Request body exceeds limit",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    serde_json::from_slice(body)
        .map_err(|_| error_response("Invalid JSON request body", StatusCode::BAD_REQUEST))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct TaskDefinition {
    id: String,
    label: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    times: Vec<String>,
    #[serde(default)]
    interval_ms: Option<i64>,
    #[serde(default = "default_offset")]
    utc_offset_minutes: i32,
    #[serde(default)]
    checkin: bool,
    #[serde(default)]
    legacy_config: Option<String>,
}

fn default_offset() -> i32 {
    480
}

fn valid_time(value: &str) -> bool {
    let Some((hour, minute)) = value.split_once(':') else {
        return false;
    };
    if hour.len() != 2 || minute.len() != 2 {
        return false;
    }
    matches!(
        (hour.parse::<u32>(), minute.parse::<u32>()),
        (Ok(h), Ok(m)) if h < 24 && m < 60
    )
}

fn normalize_definition(mut task: TaskDefinition) -> Result<TaskDefinition, String> {
    if !valid_slug(&task.id, 64) {
        return Err("任务 ID 无效".to_string());
    }
    let label = task.label.trim().to_string();
    if label.is_empty() || label.chars().count() > 256 || label.chars().any(char::is_control) {
        return Err("任务名称无效".to_string());
    }
    task.label = label;
    if !(-720..=840).contains(&task.utc_offset_minutes) {
        return Err("任务时区偏移无效".to_string());
    }
    if task.legacy_config.is_some() {
        return Err("AIGX 不支持读取主程序旧配置".to_string());
    }
    if task.times.len() > 24 {
        return Err("任务时刻数量超过上限".to_string());
    }
    for time in &mut task.times {
        let trimmed = time.trim().to_string();
        if !valid_time(&trimmed) {
            return Err("任务时刻无效（应为 HH:MM）".to_string());
        }
        *time = trimmed;
    }
    task.times.sort();
    task.times.dedup();
    if let Some(interval) = task.interval_ms {
        if !(60_000..=30 * 86_400_000).contains(&interval) {
            return Err("任务间隔超出范围".to_string());
        }
    }
    if task.interval_ms.is_some() == !task.times.is_empty() {
        return Err("任务排程必须且只能是固定间隔或每日时刻之一".to_string());
    }
    Ok(task)
}

fn task_category(task: &TaskDefinition) -> &'static str {
    if task.checkin {
        "checkin"
    } else {
        "maintenance"
    }
}

fn is_provider_level(provider: &str, task_id: &str) -> bool {
    provider == "antigravity" && matches!(task_id, "check_cli" | "install_cli")
}

fn load_saved_settings(state: &AppState) -> BTreeMap<String, Value> {
    state
        .alert_store
        .get::<BTreeMap<String, Value>>(SETTINGS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn setting_key(provider: &str, task: &str) -> String {
    format!("{provider}:{task}")
}

fn is_wasm_provider_family(family: PluginFamily) -> bool {
    matches!(family, PluginFamily::AgentWasm | PluginFamily::WebWasm)
}

#[cfg(feature = "sqlite-kv")]
async fn installed_task_providers(state: &AppState) -> Result<Vec<String>, ReplyError> {
    use crate::plugin_package::center::{Category, PluginState, Registry};
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<String>> {
        let registry = Registry::with_artifacts(store.as_ref(), data_dir)?;
        let mut providers = Vec::new();
        for record in registry.list_installs()? {
            if record.state != PluginState::Enabled {
                continue;
            }
            let Some(active) = record
                .active_version
                .as_deref()
                .and_then(|version| record.versions.get(version))
            else {
                continue;
            };
            if !matches!(active.category, Category::Agent | Category::Web) {
                continue;
            }
            if !active
                .permissions
                .requires()
                .iter()
                .any(|capability| capability == "tasks.v1")
            {
                continue;
            }
            providers.push(record.plugin_id);
        }
        providers.sort();
        providers.dedup();
        Ok(providers)
    })
    .await
    .map_err(|_| {
        error_response(
            "Could not list plugin task providers",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
    .map_err(|_| {
        error_response(
            "Could not list plugin task providers",
            StatusCode::SERVICE_UNAVAILABLE,
        )
    })
}

#[cfg(feature = "sqlite-kv")]
async fn collect_rows(state: &AppState) -> Result<Value, ReplyError> {
    let providers = installed_task_providers(state).await?;
    let saved = load_saved_settings(state);
    let mut rows: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    for provider in providers {
        let lease = match global_registry().acquire(&provider) {
            Ok(lease) => lease,
            Err(failure) => {
                errors.push(json!({ "provider": provider, "message": failure.message }));
                continue;
            }
        };
        if !is_wasm_provider_family(lease.family()) {
            errors.push(json!({
                "provider": provider,
                "message": "插件运行器不是 Agent/Web Wasm 插件",
            }));
            continue;
        }
        let declared = match lease
            .invoke(InvocationRequest::new(
                "tasks.list",
                json!({ "provider": provider }),
                LIST_TIMEOUT,
            ))
            .await
        {
            Ok(value) => value,
            Err(failure) => {
                errors.push(json!({ "provider": provider, "message": failure.message }));
                continue;
            }
        };
        let Some(items) = declared.as_array() else {
            errors.push(json!({
                "provider": provider,
                "message": "tasks.list 返回值必须是数组",
            }));
            continue;
        };
        if items.len() > MAX_TASKS_PER_PROVIDER {
            errors.push(json!({
                "provider": provider,
                "message": "插件声明的任务数量超过上限",
            }));
            continue;
        }
        let mut seen = std::collections::HashSet::new();
        for item in items {
            let Ok(definition) = serde_json::from_value::<TaskDefinition>(item.clone()) else {
                errors.push(json!({
                    "provider": provider,
                    "message": "插件任务声明格式无效",
                }));
                continue;
            };
            let task = match normalize_definition(definition) {
                Ok(task) => task,
                Err(message) => {
                    errors.push(json!({ "provider": provider, "message": message }));
                    continue;
                }
            };
            if !seen.insert(task.id.clone()) {
                errors.push(json!({
                    "provider": provider,
                    "message": "插件任务 ID 重复",
                }));
                continue;
            }
            let settings = saved
                .get(&setting_key(&provider, &task.id))
                .cloned()
                .unwrap_or(Value::Null);
            rows.push(json!({
                "provider": provider,
                "providerLabel": provider,
                "category": task_category(&task),
                "providerLevel": is_provider_level(&provider, &task.id),
                "task": {
                    "id": task.id,
                    "label": task.label,
                    "enabled": task.enabled,
                    "times": task.times,
                    "intervalMs": task.interval_ms,
                    "utcOffsetMinutes": task.utc_offset_minutes,
                    "checkin": task.checkin,
                },
                "settings": settings,
                "operation": Value::Null,
                "runs": [],
            }));
        }
    }
    Ok(json!({ "tasks": rows, "errors": errors }))
}

/// `GET /api/plugins/tasks` — tasks declared by installed `tasks.v1` providers.
pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        Ok(reply(collect_rows(&state).await?))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunBody {
    provider: String,
    task: String,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    background: Option<bool>,
}

/// `POST /api/plugins/tasks/run` — run one declared task synchronously.
pub(crate) async fn run(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RunBody = parse_body(&body)?;
        let provider = input.provider.trim().to_string();
        let task = input.task.trim().to_string();
        if !valid_slug(&provider, 64) || !valid_slug(&task, 64) {
            return Err(error_response("插件任务参数无效", StatusCode::BAD_REQUEST));
        }
        if input
            .account
            .as_deref()
            .is_some_and(|account| !account.trim().is_empty())
        {
            return Err(error_response(
                "AIGX 暂不支持按账号执行插件任务",
                StatusCode::BAD_REQUEST,
            ));
        }
        if input.background == Some(true) {
            return Err(error_response(
                "AIGX 暂不支持后台执行插件任务",
                StatusCode::BAD_REQUEST,
            ));
        }
        let lease = global_registry().acquire(&provider).map_err(|failure| {
            let status = match failure.code.as_str() {
                "not_found" | "not_ready" | "disabled" => StatusCode::SERVICE_UNAVAILABLE,
                _ => StatusCode::BAD_GATEWAY,
            };
            error_response(&failure.message, status)
        })?;
        if !is_wasm_provider_family(lease.family()) {
            return Err(error_response(
                "插件运行器不是 Agent/Web Wasm 插件",
                StatusCode::UNPROCESSABLE_ENTITY,
            ));
        }
        let mut params = json!({ "provider": provider.clone(), "task": task.clone() });
        if let Some(settings) = load_saved_settings(&state).get(&setting_key(&provider, &task)) {
            if let Some(object) = params.as_object_mut() {
                object.insert("settings".to_string(), settings.clone());
            }
        }
        let result = lease
            .invoke(InvocationRequest::new("tasks.run", params, RUN_TIMEOUT))
            .await
            .map_err(|failure| map_runtime_error(&failure))?;
        Ok(reply(json!({
            "provider": provider,
            "task": task,
            "ok": true,
            "result": result,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, body);
        Err(unavailable())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigureBody {
    provider: String,
    task: String,
    settings: Value,
}

/// `PATCH /api/plugins/tasks` — persist per-task settings; returned on `run`.
pub(crate) async fn configure(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: ConfigureBody = parse_body(&body)?;
        let provider = input.provider.trim().to_string();
        let task = input.task.trim().to_string();
        if !valid_slug(&provider, 64) || !valid_slug(&task, 64) {
            return Err(error_response("插件任务参数无效", StatusCode::BAD_REQUEST));
        }
        if !input.settings.is_object() {
            return Err(error_response(
                "settings 必须是对象",
                StatusCode::BAD_REQUEST,
            ));
        }
        if serde_json::to_vec(&input.settings)
            .map(|bytes| bytes.len())
            .unwrap_or(usize::MAX)
            > MAX_SETTINGS_BYTES
        {
            return Err(error_response(
                "settings 超过 4 KiB 上限",
                StatusCode::BAD_REQUEST,
            ));
        }
        let mut saved = load_saved_settings(&state);
        saved.insert(setting_key(&provider, &task), input.settings);
        if saved.len() > 256 {
            return Err(error_response(
                "已保存的插件任务设置过多",
                StatusCode::BAD_REQUEST,
            ));
        }
        if state.alert_store.put(SETTINGS_KEY, &saved).is_err() {
            return Err(error_response(
                "无法保存插件任务设置",
                StatusCode::INTERNAL_SERVER_ERROR,
            ));
        }
        Ok(reply(collect_rows(&state).await?))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, body);
        Err(unavailable())
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    fn definition(overrides: Value) -> TaskDefinition {
        let mut base = json!({
            "id": "daily-sync",
            "label": "每日同步",
            "enabled": true,
            "times": ["08:30"],
            "utc_offset_minutes": 480,
        });
        if let (Some(base_object), Some(extra)) = (base.as_object_mut(), overrides.as_object()) {
            for (key, value) in extra {
                base_object.insert(key.clone(), value.clone());
            }
        }
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn normalize_definition_accepts_valid_schedules_only() {
        let daily = normalize_definition(definition(json!({}))).unwrap();
        assert_eq!(daily.times, vec!["08:30".to_string()]);
        let interval = normalize_definition(definition(json!({
            "times": [],
            "interval_ms": 3_600_000,
        })))
        .unwrap();
        assert_eq!(interval.interval_ms, Some(3_600_000));
        assert!(
            normalize_definition(definition(json!({ "times": [], "interval_ms": null }))).is_err()
        );
        assert!(normalize_definition(definition(json!({ "interval_ms": 3_600_000 }))).is_err());
        assert!(normalize_definition(definition(json!({ "times": ["25:00"] }))).is_err());
        assert!(
            normalize_definition(definition(json!({ "interval_ms": 1_000, "times": [] }))).is_err()
        );
        assert!(normalize_definition(definition(json!({ "legacy_config": "travel" }))).is_err());
        assert!(normalize_definition(definition(json!({ "id": "../bad" }))).is_err());
        assert!(normalize_definition(definition(json!({ "utc_offset_minutes": 900 }))).is_err());
    }

    #[test]
    fn provider_level_tasks_are_the_antigravity_environment_actions() {
        assert!(is_provider_level("antigravity", "check_cli"));
        assert!(is_provider_level("antigravity", "install_cli"));
        assert!(!is_provider_level("antigravity", "daily-sync"));
        assert!(!is_provider_level("workbuddy", "check_cli"));
        assert_eq!(
            task_category(&definition(json!({ "checkin": true }))),
            "checkin"
        );
        assert_eq!(task_category(&definition(json!({}))), "maintenance");
    }
}
