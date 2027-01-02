//! Task execution driver: pinned QuickJS runner invocation, capture-state
//! envelope handling, result normalization and uncertain-outcome semantics.
//!
//! The runtime contract is frozen with `plugin-runtime` (A2A v3.7.4 task
//! sandbox parity):
//!
//! Request params for `onSchedule` / `onAction`:
//! `{ "action"?: "<id>", "form": {...}, "task": {...}, "initial_storage": {...},
//!    "capture_state": true }`
//!
//! With `capture_state: true` the runner returns
//! `{ "aigx_task_state": { "storage": {...}, "storage_dirty": bool,
//!    "logs": [{"level", "message"}] }, "result": <script return value> }`.
//! Without the envelope (older runtime or `capture_state: false`) the script
//! return value is consumed as-is and storage is reported as not updated.
//!
//! Timeout, cancellation, worker crash and malformed/oversized results are
//! recorded as `uncertain`: the script may already have performed external
//! side effects, so the scheduler never retries them automatically.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::types::MAX_OUTPUT_CHARS;
use crate::plugin_runtime::{
    failure_code, global_registry, CancelHandle, InvocationRequest, PluginFamily, RunnerRegistry,
};

const MAX_LOG_LINES: usize = 256;
const MAX_LOG_MESSAGE_CHARS: usize = 4_096;
const MAX_STORAGE_KEYS: usize = 256;
const MAX_STORAGE_BYTES: usize = 256 * 1024;
const MAX_STATUS_ENTRIES: usize = 16;
const MAX_PATCH_FORM_ENTRIES: usize = 32;

/// Everything the executor needs for one job run. `cancel` is shared with the
/// in-flight registry so the admin stop endpoint cancels the runtime call.
#[derive(Clone, Debug)]
pub(crate) struct TaskExecutionRequest {
    pub plugin_id: String,
    pub plugin_version: String,
    pub package_digest: String,
    pub job_id: String,
    pub job_name: String,
    pub trigger: String,
    pub action_id: Option<String>,
    pub form: BTreeMap<String, Value>,
    pub initial_storage: BTreeMap<String, String>,
    pub timeout_seconds: i64,
    /// Proxy-pool node chosen by the administrator for this job (empty = none).
    pub proxy_id: String,
    pub cancel: CancelHandle,
}

/// Normalized result of one task execution.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaskExecutionOutcome {
    pub success: bool,
    pub uncertain: bool,
    pub duration_ms: i64,
    pub output: String,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_code: Option<String>,
    pub message: Option<String>,
    pub level: Option<String>,
    pub qr_text: Option<String>,
    pub qr_image_data_url: Option<String>,
    pub image_data_url: Option<String>,
    pub status_patch: Option<BTreeMap<String, String>>,
    pub patch_form: Option<BTreeMap<String, Value>>,
    /// Whether the runner returned a changed `ctx.storage` snapshot that the
    /// scheduler must persist. Only the flag crosses the API boundary.
    pub storage_updated: bool,
    #[serde(skip)]
    pub storage_dirty: bool,
    #[serde(skip)]
    pub new_storage: BTreeMap<String, String>,
    #[serde(skip)]
    pub new_storage_ready: bool,
    /// Separate from `success`: whether the run record was durably stored.
    /// `Failed` means the script may have run but the outcome could not be
    /// recorded, so callers must not present the run as a persisted success.
    #[serde(default, skip_deserializing)]
    pub persistence: TaskPersistence,
}

/// Whether a run's result reached durable storage (see `mark_run_finished`).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TaskPersistence {
    #[default]
    Persisted,
    Failed,
}

#[async_trait]
pub(crate) trait TaskExecutor: Send + Sync {
    async fn execute(&self, request: TaskExecutionRequest) -> TaskExecutionOutcome;
}

/// Production adapter backed by the process-wide pinned runner registry.
pub(crate) struct RuntimeTaskExecutor {
    registry: RunnerRegistry,
}

impl RuntimeTaskExecutor {
    pub(crate) fn new() -> Self {
        Self {
            registry: global_registry().clone(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_registry(registry: RunnerRegistry) -> Self {
        Self { registry }
    }
}

impl Default for RuntimeTaskExecutor {
    fn default() -> Self {
        Self::new()
    }
}

fn failed_outcome(
    started: &Instant,
    code: &str,
    message: String,
    uncertain: bool,
    initial_storage: BTreeMap<String, String>,
) -> TaskExecutionOutcome {
    TaskExecutionOutcome {
        success: false,
        uncertain,
        duration_ms: started.elapsed().as_millis() as i64,
        output: String::new(),
        error: Some(message),
        failure_code: Some(code.to_string()),
        message: None,
        level: None,
        qr_text: None,
        qr_image_data_url: None,
        image_data_url: None,
        status_patch: None,
        patch_form: None,
        storage_updated: false,
        storage_dirty: false,
        new_storage: initial_storage,
        new_storage_ready: false,
        persistence: TaskPersistence::Persisted,
    }
}

#[async_trait]
impl TaskExecutor for RuntimeTaskExecutor {
    async fn execute(&self, request: TaskExecutionRequest) -> TaskExecutionOutcome {
        let started = Instant::now();
        let TaskExecutionRequest {
            plugin_id,
            plugin_version,
            package_digest,
            job_id,
            job_name,
            trigger,
            action_id,
            form,
            initial_storage,
            timeout_seconds,
            proxy_id,
            cancel,
        } = request;

        let lease = match self.registry.acquire(&plugin_id) {
            Ok(lease) => lease,
            Err(failure) => {
                return failed_outcome(
                    &started,
                    &failure.code,
                    failure.message,
                    false,
                    initial_storage,
                );
            }
        };
        if lease.family() != PluginFamily::QuickJsTask {
            return failed_outcome(
                &started,
                failure_code::FORBIDDEN,
                "runner family is not a QuickJS task plugin".to_string(),
                false,
                initial_storage,
            );
        }
        if lease.version() != plugin_version.as_str() {
            return failed_outcome(
                &started,
                failure_code::NOT_READY,
                "runner version does not match the approved plugin version".to_string(),
                false,
                initial_storage,
            );
        }
        let digest_matches = lease
            .package_digest()
            .is_some_and(|digest| digest.eq_ignore_ascii_case(&package_digest));
        if !digest_matches {
            return failed_outcome(
                &started,
                failure_code::FORBIDDEN,
                "runner package digest does not match the approved archive".to_string(),
                false,
                initial_storage,
            );
        }

        // Resolve the administrator-selected proxy node at execution time; a
        // removed or disabled node fails the run instead of silently going direct.
        let proxy_url = match proxy_id.trim() {
            "" => None,
            id => match crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}"))) {
                Ok(Some(url)) => Some(url),
                Ok(None) => {
                    return failed_outcome(
                        &started,
                        failure_code::INVALID_REQUEST,
                        format!("任务网络代理节点 {id} 不存在或未启用"),
                        false,
                        initial_storage,
                    );
                }
                Err(error) => {
                    return failed_outcome(
                        &started,
                        failure_code::INVALID_REQUEST,
                        format!("任务网络代理节点不可用：{error}"),
                        false,
                        initial_storage,
                    );
                }
            },
        };
        let timeout_seconds = timeout_seconds.clamp(1, 300) as u64;
        let timeout = Duration::from_secs(timeout_seconds);
        let trigger_time = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let method = if action_id.is_some() {
            "onAction"
        } else {
            "onSchedule"
        };
        let mut params = json!({
            "form": &form,
            "task": {
                "id": &job_id,
                "name": &job_name,
                "pluginId": &plugin_id,
                "trigger": &trigger,
                "action": &action_id,
                "triggerTime": trigger_time,
            },
            "initial_storage": &initial_storage,
            "capture_state": true,
        });
        if let (Some(action), Some(object)) = (action_id, params.as_object_mut()) {
            object.insert("action".to_string(), Value::String(action));
        }
        if let (Some(url), Some(object)) = (proxy_url.as_deref(), params.as_object_mut()) {
            object.insert("proxy_url".to_string(), Value::String(url.to_string()));
        }
        let cancel_for_timeout = cancel.clone();
        let invocation = InvocationRequest::new(method, params, timeout).with_cancel(cancel);
        let outer_timeout = timeout.saturating_add(Duration::from_secs(5));
        let result = match tokio::time::timeout(outer_timeout, lease.invoke(invocation)).await {
            Ok(result) => result,
            Err(_) => {
                cancel_for_timeout.cancel();
                return failed_outcome(
                    &started,
                    failure_code::TIMEOUT,
                    format!("任务执行超过 {timeout_seconds} 秒超时上限"),
                    true,
                    initial_storage,
                );
            }
        };
        let duration_ms = started.elapsed().as_millis() as i64;
        match result {
            Ok(value) => {
                let mut outcome = TaskExecutionOutcome {
                    success: true,
                    duration_ms,
                    new_storage: initial_storage,
                    ..Default::default()
                };
                apply_capture_state(&mut outcome, &value);
                let script_result = raw_result(&value);
                apply_script_return(&mut outcome, script_result);
                outcome
            }
            Err(failure) => {
                let uncertain = failure.code == failure_code::TIMEOUT
                    || failure.code == failure_code::CANCELLED
                    || failure.code == failure_code::WORKER_CRASHED
                    || failure.code == failure_code::PROTOCOL;
                let message = if failure.code == failure_code::TIMEOUT {
                    format!("任务执行超过 {timeout_seconds} 秒超时上限")
                } else if failure.code == failure_code::CANCELLED {
                    "任务已被手动停止".to_string()
                } else {
                    failure.message.clone()
                };
                TaskExecutionOutcome {
                    success: false,
                    uncertain,
                    duration_ms,
                    output: String::new(),
                    error: Some(message),
                    failure_code: Some(failure.code),
                    message: None,
                    level: None,
                    qr_text: None,
                    qr_image_data_url: None,
                    image_data_url: None,
                    status_patch: None,
                    patch_form: None,
                    storage_updated: false,
                    storage_dirty: false,
                    new_storage: initial_storage,
                    new_storage_ready: false,
                    persistence: TaskPersistence::Persisted,
                }
            }
        }
    }
}

fn raw_result(value: &Value) -> Value {
    if value.get("aigx_task_state").is_some() || value.get("__aigx_task_state").is_some() {
        value.get("result").cloned().unwrap_or(Value::Null)
    } else {
        value.clone()
    }
}

fn sanitize_log_entry(entry: &Value) -> Option<String> {
    let (level, message) = match entry {
        Value::String(message) => ("log", message.as_str()),
        Value::Object(map) => (
            map.get("level").and_then(Value::as_str).unwrap_or("log"),
            map.get("message").and_then(Value::as_str).unwrap_or(""),
        ),
        _ => return None,
    };
    let level = match level {
        "log" | "info" | "warn" | "error" => level,
        _ => "log",
    };
    let message: String = message.chars().take(MAX_LOG_MESSAGE_CHARS).collect();
    Some(format!("[{level}] {message}"))
}

fn apply_capture_state(outcome: &mut TaskExecutionOutcome, value: &Value) {
    let Some(state) = value
        .get("aigx_task_state")
        .or_else(|| value.get("__aigx_task_state"))
        .filter(|state| state.is_object())
    else {
        return;
    };
    let mut lines = Vec::new();
    let mut total_chars = 0usize;
    if let Some(logs) = state.get("logs").and_then(Value::as_array) {
        for entry in logs.iter().take(MAX_LOG_LINES) {
            let Some(line) = sanitize_log_entry(entry) else {
                continue;
            };
            let chars = line.chars().count();
            if total_chars.saturating_add(chars) > MAX_OUTPUT_CHARS {
                break;
            }
            total_chars += chars + 1;
            lines.push(line);
        }
    }
    outcome.output = lines.join("\n");
    if let Some(storage) = state.get("storage").and_then(Value::as_object) {
        let mut map = BTreeMap::new();
        let mut bytes = 0usize;
        for (key, value) in storage {
            if map.len() >= MAX_STORAGE_KEYS {
                break;
            }
            let Some(text) = value.as_str() else {
                continue;
            };
            if key.is_empty() || key.len() > 128 || key.chars().any(char::is_control) {
                continue;
            }
            let size = key.len().saturating_add(text.len());
            if bytes.saturating_add(size) > MAX_STORAGE_BYTES {
                break;
            }
            bytes += size;
            map.insert(key.clone(), text.to_string());
        }
        outcome.new_storage = map;
        outcome.new_storage_ready = true;
    }
    let dirty = state
        .get("storage_dirty")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    outcome.storage_dirty = dirty && outcome.new_storage_ready;
    outcome.storage_updated = outcome.storage_dirty;
}

fn apply_script_return(outcome: &mut TaskExecutionOutcome, value: Value) {
    let Some(object) = value.as_object() else {
        if let Some(text) = value.as_str().filter(|text| !text.trim().is_empty()) {
            outcome.message = Some(text.chars().take(1000).collect());
        }
        return;
    };
    if let Some(message) = object.get("message").and_then(Value::as_str) {
        outcome.message = Some(message.chars().take(1000).collect());
    }
    if let Some(level) = object
        .get("level")
        .and_then(Value::as_str)
        .filter(|level| matches!(*level, "success" | "info" | "warning" | "error"))
    {
        outcome.level = Some(level.to_string());
    }
    if let Some(qr) = object
        .get("qrText")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|qr| !qr.is_empty() && qr.len() <= 2048)
    {
        outcome.qr_text = Some(qr.to_string());
        outcome.qr_image_data_url = render_qr_svg_data_url(qr);
    }
    if let Some(image) = object
        .get("imageDataUrl")
        .and_then(Value::as_str)
        .filter(|image| is_safe_image_data_url(image))
    {
        outcome.image_data_url = Some(image.to_string());
    }
    if let Some(status) = object.get("status").and_then(Value::as_object) {
        let mut patch = BTreeMap::new();
        for (key, value) in status.iter().take(MAX_STATUS_ENTRIES) {
            if let Some(text) = value.as_str() {
                patch.insert(key.clone(), text.chars().take(120).collect());
            } else if !value.is_null() {
                patch.insert(key.clone(), value.to_string().chars().take(120).collect());
            }
        }
        if !patch.is_empty() {
            outcome.status_patch = Some(patch);
        }
    }
    if let Some(form) = object.get("patchForm").and_then(Value::as_object) {
        let patch: BTreeMap<String, Value> = form
            .iter()
            .take(MAX_PATCH_FORM_ENTRIES)
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if !patch.is_empty() {
            outcome.patch_form = Some(patch);
        }
    }
}

fn render_qr_svg_data_url(text: &str) -> Option<String> {
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(180, 180)
        .quiet_zone(true)
        .dark_color(qrcode::render::svg::Color("#111827"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();
    let encoded = base64::engine::general_purpose::STANDARD.encode(svg.as_bytes());
    Some(format!("data:image/svg+xml;base64,{encoded}"))
}

fn is_safe_image_data_url(raw: &str) -> bool {
    if raw.len() > 2 * 1024 * 1024 {
        return false;
    }
    [
        "data:image/png;base64,",
        "data:image/jpeg;base64,",
        "data:image/webp;base64,",
        "data:image/gif;base64,",
    ]
    .iter()
    .any(|prefix| raw.starts_with(prefix))
}

/// Sandboxed trial-run of an unsaved task script draft (`POST
/// /api/task-plugins/preview`). Never installs, approves or persists
/// anything, and performs no external side effects: outbound HTTP, notify and
/// captcha are all denied for the draft, and `ctx.storage` lives only in
/// memory for this one run. The returned storage map is the preview's final
/// in-memory state, never written to the task store.
pub(crate) async fn preview_script(
    script: &str,
    action_id: Option<String>,
    form: BTreeMap<String, Value>,
    initial_storage: BTreeMap<String, String>,
    timeout_seconds: i64,
) -> (TaskExecutionOutcome, BTreeMap<String, String>) {
    use crate::plugin_runtime::task::{
        task_state_envelope, QuickJsTaskRunner, TaskRunInput, TaskSpec,
    };

    let started = Instant::now();
    let mut spec = match TaskSpec::parse(script) {
        Ok(spec) => spec,
        Err(failure) => {
            return (
                failed_outcome(
                    &started,
                    &failure.code,
                    failure.message,
                    false,
                    initial_storage.clone(),
                ),
                initial_storage,
            );
        }
    };
    // Sandbox: an unapproved draft never reaches the network or a real
    // notification / captcha channel, even if its header declares them.
    spec.policy.task_domains.clear();
    spec.policy.notify = false;
    spec.policy.captcha = false;
    let requested = if timeout_seconds > 0 {
        timeout_seconds
    } else {
        spec.default_timeout.unwrap_or(30)
    };
    let timeout_seconds = requested.clamp(1, 60) as u64;
    let timeout = Duration::from_secs(timeout_seconds);
    let runner = QuickJsTaskRunner::new(spec);
    let host = runner.task_host(initial_storage.clone());
    let task_meta = json!({
        "id": "preview",
        "name": runner.spec().name,
        "pluginId": runner.spec().id,
        "trigger": if action_id.is_some() { "action" } else { "schedule" },
    });
    let mut input = match action_id {
        Some(action) => TaskRunInput::action(action, form, task_meta),
        None => TaskRunInput::schedule(form, task_meta),
    };
    input.timeout = Some(timeout);
    let bridge: std::sync::Arc<dyn crate::plugin_runtime::HostBridge> = host.clone();
    let result = tokio::time::timeout(
        timeout + Duration::from_secs(5),
        runner.run_task(input, bridge),
    )
    .await;
    let duration_ms = started.elapsed().as_millis() as i64;
    match result {
        Ok(Ok(value)) => {
            let envelope = task_state_envelope(value, &host);
            let mut outcome = TaskExecutionOutcome {
                success: true,
                duration_ms,
                new_storage: initial_storage.clone(),
                ..Default::default()
            };
            apply_capture_state(&mut outcome, &envelope);
            let script_result = raw_result(&envelope);
            apply_script_return(&mut outcome, script_result);
            let storage = if outcome.new_storage_ready {
                outcome.new_storage.clone()
            } else {
                initial_storage
            };
            (outcome, storage)
        }
        Ok(Err(failure)) => {
            let uncertain = failure.code == failure_code::TIMEOUT
                || failure.code == failure_code::CANCELLED
                || failure.code == failure_code::WORKER_CRASHED
                || failure.code == failure_code::PROTOCOL;
            let message = if failure.code == failure_code::TIMEOUT {
                format!("任务执行超过 {timeout_seconds} 秒超时上限")
            } else {
                failure.message.clone()
            };
            let outcome = TaskExecutionOutcome {
                success: false,
                uncertain,
                duration_ms,
                output: String::new(),
                error: Some(message),
                failure_code: Some(failure.code),
                message: None,
                level: None,
                qr_text: None,
                qr_image_data_url: None,
                image_data_url: None,
                status_patch: None,
                patch_form: None,
                storage_updated: false,
                storage_dirty: false,
                new_storage: initial_storage.clone(),
                new_storage_ready: false,
                persistence: TaskPersistence::Persisted,
            };
            (outcome, initial_storage)
        }
        Err(_) => (
            failed_outcome(
                &started,
                failure_code::TIMEOUT,
                format!("任务执行超过 {timeout_seconds} 秒超时上限"),
                true,
                initial_storage.clone(),
            ),
            initial_storage,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_state_envelope_splits_logs_storage_and_result() {
        let value = json!({
            "aigx_task_state": {
                "storage": {"token": "abc"},
                "storage_dirty": true,
                "logs": [
                    {"level": "info", "message": "tick"},
                    "plain line",
                    {"level": "bogus", "message": "x"}
                ]
            },
            "result": {
                "message": "done",
                "level": "success",
                "status": {"last": "1"},
                "qrText": "hello-qr",
                "imageDataUrl": "data:image/png;base64,AAAA",
                "patchForm": {"account": "bob"}
            }
        });
        let mut outcome = TaskExecutionOutcome::default();
        apply_capture_state(&mut outcome, &value);
        apply_script_return(&mut outcome, raw_result(&value));
        assert_eq!(outcome.output, "[info] tick\n[log] plain line\n[log] x");
        assert_eq!(outcome.new_storage.get("token"), Some(&"abc".to_string()));
        assert!(outcome.new_storage_ready && outcome.storage_dirty && outcome.storage_updated);
        assert_eq!(outcome.message.as_deref(), Some("done"));
        assert_eq!(outcome.level.as_deref(), Some("success"));
        assert_eq!(
            outcome
                .status_patch
                .as_ref()
                .and_then(|map| map.get("last")),
            Some(&"1".to_string())
        );
        assert!(outcome
            .qr_image_data_url
            .as_deref()
            .unwrap_or_default()
            .starts_with("data:image/svg+xml;base64,"));
        assert_eq!(
            outcome
                .patch_form
                .as_ref()
                .and_then(|map| map.get("account")),
            Some(&json!("bob"))
        );
    }

    #[test]
    fn raw_result_without_envelope_does_not_claim_storage_updates() {
        let value = json!({"message": "plain", "status": {"a": 1}});
        let mut outcome = TaskExecutionOutcome {
            success: true,
            ..Default::default()
        };
        apply_capture_state(&mut outcome, &value);
        apply_script_return(&mut outcome, raw_result(&value));
        assert!(!outcome.storage_dirty);
        assert!(!outcome.storage_updated);
        assert!(outcome.new_storage.is_empty());
        assert_eq!(
            outcome.status_patch.as_ref().and_then(|map| map.get("a")),
            Some(&"1".to_string())
        );
    }

    #[tokio::test]
    async fn missing_runner_fails_closed_without_claiming_uncertainty() {
        let executor = RuntimeTaskExecutor::with_registry(RunnerRegistry::new());
        let request = TaskExecutionRequest {
            plugin_id: "fixture-task".to_string(),
            plugin_version: "1.0.0".to_string(),
            package_digest: "a".repeat(64),
            job_id: "job-1".to_string(),
            job_name: "fixture".to_string(),
            trigger: "manual".to_string(),
            action_id: None,
            form: BTreeMap::new(),
            initial_storage: BTreeMap::new(),
            timeout_seconds: 10,
            proxy_id: String::new(),
            cancel: CancelHandle::new(),
        };
        let outcome = executor.execute(request).await;
        assert!(!outcome.success);
        assert!(!outcome.uncertain);
        assert_eq!(
            outcome.failure_code.as_deref(),
            Some(failure_code::NOT_READY)
        );
    }

    #[test]
    fn unsafe_images_and_oversized_status_values_are_bounded() {
        let mut outcome = TaskExecutionOutcome::default();
        apply_script_return(
            &mut outcome,
            json!({
                "imageDataUrl": "javascript:alert(1)",
                "qrText": "   ",
                "status": {"long": "x".repeat(500)}
            }),
        );
        assert!(outcome.image_data_url.is_none());
        assert!(outcome.qr_text.is_none());
        assert_eq!(
            outcome
                .status_patch
                .as_ref()
                .and_then(|map| map.get("long"))
                .map(String::len),
            Some(120)
        );
    }

    #[tokio::test]
    async fn preview_runs_draft_in_sandbox_with_memory_storage_only() {
        let script = "/* @agent2api-task-plugin\n\
{\"id\":\"preview-demo\",\"name\":\"Preview demo\",\"version\":\"1.0.0\",\"permissions\":{\"domains\":[\"example.com\"],\"notify\":true,\"captcha\":true}}\n\
*/\n\
export async function onSchedule(ctx) {\n\
  await ctx.storage.set('token', 'v1');\n\
  let denied = 0;\n\
  for (const call of [\n\
    () => ctx.http.get('https://example.com/'),\n\
    () => ctx.notify.send('title', 'body'),\n\
    () => ctx.captcha.solve({}),\n\
  ]) { try { await call(); } catch (e) { denied++; } }\n\
  ctx.log('preview ran');\n\
  return { message: 'preview done', status: { denied: String(denied) } };\n\
}";
        let (outcome, storage) =
            preview_script(script, None, BTreeMap::new(), BTreeMap::new(), 5).await;
        assert!(outcome.success, "preview failed: {:?}", outcome.error);
        assert!(!outcome.uncertain);
        assert!(outcome.output.contains("preview ran"));
        assert_eq!(outcome.message.as_deref(), Some("preview done"));
        assert_eq!(
            outcome
                .status_patch
                .as_ref()
                .and_then(|map| map.get("denied"))
                .map(String::as_str),
            Some("3"),
            "draft preview must deny http, notify and captcha"
        );
        assert_eq!(storage.get("token").map(String::as_str), Some("v1"));
    }

    #[tokio::test]
    async fn preview_rejects_a_script_without_a_valid_header() {
        let (outcome, storage) = preview_script(
            "export function onSchedule() {}",
            None,
            BTreeMap::new(),
            BTreeMap::new(),
            5,
        )
        .await;
        assert!(!outcome.success);
        assert_eq!(
            outcome.failure_code.as_deref(),
            Some(failure_code::PROTOCOL)
        );
        assert!(storage.is_empty());
    }
}
