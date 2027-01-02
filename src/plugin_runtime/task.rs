//! QuickJS-NG task plugin sandbox aligned with Agent2API v3.7.2.
//!
//! Each execution builds a fresh QuickJS runtime (32 MiB memory, 512 KiB
//! stack), installs only bridged host functions, enforces the task whitelist
//! through [`HostBridge`], interrupts infinite loops via an interrupt handler
//! and cancels sleep/HTTP through a shared [`CancelHandle`].

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use rquickjs::function::Async;
#[allow(deprecated)]
use rquickjs::{async_with, AsyncContext, AsyncRuntime, Function, Promise};
use serde_json::{json, Value};

use super::host::{
    crypto_helper, HostBridge, HostCallRequest, TaskHost, MAX_STORAGE_BYTES, MAX_STORAGE_KEYS,
};
use super::limits::{ResourceLimits, TASK_SCRIPT_MAX_BYTES};
use super::policy::PermissionPolicy;
use super::registry::PluginRunner;
use super::{
    failure_code, CancelHandle, EventSender, InvocationRequest, PluginFamily, RuntimeFailure,
};

const TASK_FAILED: &str = "task_failed";
const MAX_LOG_LINES: usize = 256;
const MAX_LOG_LINE_BYTES: usize = 4_096;
const HEADER_MARKER: &str = "@agent2api-task-plugin";

/// Parsed `@agent2api-task-plugin` header plus the untouched script body.
#[derive(Clone, Debug)]
pub struct TaskSpec {
    pub id: String,
    pub name: String,
    pub version: String,
    pub default_timeout: Option<i64>,
    pub policy: PermissionPolicy,
    pub script: String,
}

impl TaskSpec {
    pub fn parse(script: &str) -> Result<Self, RuntimeFailure> {
        if script.is_empty() || script.len() > TASK_SCRIPT_MAX_BYTES {
            return Err(RuntimeFailure::protocol(
                "task script is empty or exceeds 256 KiB",
            ));
        }
        let bytes = script.as_bytes();
        let start = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let start_text = std::str::from_utf8(start)
            .map_err(|_| RuntimeFailure::protocol("task script is not valid UTF-8"))?;
        let trimmed = start_text.trim_start();
        let after_comment = trimmed
            .strip_prefix("/*")
            .ok_or_else(|| RuntimeFailure::protocol("task script misses header comment"))?;
        let after_marker = after_comment
            .trim_start()
            .strip_prefix(HEADER_MARKER)
            .ok_or_else(|| RuntimeFailure::protocol("task script misses header marker"))?;
        if !after_marker
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_whitespace)
        {
            return Err(RuntimeFailure::protocol("task header marker is malformed"));
        }
        let end = after_marker
            .find("*/")
            .ok_or_else(|| RuntimeFailure::protocol("task header is not closed"))?;
        let header: Value = serde_json::from_str(after_marker[..end].trim())
            .map_err(|_| RuntimeFailure::protocol("task header JSON is invalid"))?;
        let obj = header
            .as_object()
            .ok_or_else(|| RuntimeFailure::protocol("task header must be an object"))?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 64
                    && id.as_bytes()[0].is_ascii_lowercase()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
            .ok_or_else(|| RuntimeFailure::protocol("task header id is invalid"))?
            .to_string();
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| {
                !name.trim().is_empty() && name.len() <= 256 && !name.chars().any(char::is_control)
            })
            .ok_or_else(|| RuntimeFailure::protocol("task header name is invalid"))?
            .to_string();
        let version = obj
            .get("version")
            .and_then(Value::as_str)
            .filter(|version| {
                !version.is_empty()
                    && version.len() <= 64
                    && version
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
            })
            .ok_or_else(|| RuntimeFailure::protocol("task header version is invalid"))?
            .to_string();
        let default_timeout = obj.get("defaultTimeout").and_then(Value::as_i64);
        if obj.get("defaultTimeout").is_some_and(|value| {
            !value.is_i64() || !(1..=300).contains(&value.as_i64().unwrap_or(0))
        }) {
            return Err(RuntimeFailure::protocol(
                "task defaultTimeout must be an integer within 1..=300",
            ));
        }
        for (field, max) in [("fields", 64usize), ("actions", 16), ("statusFields", 16)] {
            if obj.get(field).is_some_and(|value| {
                value
                    .as_array()
                    .is_none_or(|rows| rows.len() > max || rows.iter().any(|row| !row.is_object()))
            }) {
                return Err(RuntimeFailure::protocol(format!(
                    "task header {field} is invalid or exceeds limits"
                )));
            }
        }
        let policy = match obj.get("permissions") {
            None | Some(Value::Null) => PermissionPolicy::empty(PluginFamily::QuickJsTask),
            Some(value) => {
                let mut policy = PermissionPolicy::task_from_permissions(value)
                    .map_err(|error| RuntimeFailure::protocol(error.0))?;
                policy.family = PluginFamily::QuickJsTask;
                policy
            }
        };
        // Header parsing already validated the marker; the full script keeps its
        // comment block because JS ignores it.
        let script = script.to_string();
        Ok(Self {
            id,
            name,
            version,
            default_timeout,
            policy,
            script,
        })
    }
}

/// QuickJS task runner compiled from a validated script header.
pub struct QuickJsTaskRunner {
    spec: TaskSpec,
    limits: ResourceLimits,
    policy: Arc<PermissionPolicy>,
}

/// Input passed by the worker/supervisor for one execution.
#[derive(Clone, Debug)]
pub struct TaskRunInput {
    pub action: Option<String>,
    pub form: BTreeMap<String, Value>,
    pub task: Value,
    pub timeout: Option<Duration>,
    pub cancel: Option<CancelHandle>,
}

impl TaskRunInput {
    pub fn schedule(form: BTreeMap<String, Value>, task: Value) -> Self {
        Self {
            action: None,
            form,
            task,
            timeout: None,
            cancel: None,
        }
    }

    pub fn action(action: impl Into<String>, form: BTreeMap<String, Value>, task: Value) -> Self {
        Self {
            action: Some(action.into()),
            form,
            task,
            timeout: None,
            cancel: None,
        }
    }
}

/// Per-invocation task options parsed from `InvocationRequest::params`.
#[derive(Clone, Debug, Default)]
pub(crate) struct TaskInvocationOptions {
    pub(crate) initial_storage: BTreeMap<String, String>,
    pub(crate) capture_state: bool,
}

fn invalid_task_request(message: impl Into<String>) -> RuntimeFailure {
    RuntimeFailure::new(failure_code::INVALID_REQUEST, message, false)
}

/// Validate the bounded `initial_storage` map (≤256 keys, key 1..=128 without
/// control characters, combined key+value bytes ≤256 KiB).
pub(crate) fn validate_initial_storage_map(map: &BTreeMap<String, String>) -> Result<(), String> {
    if map.len() > MAX_STORAGE_KEYS {
        return Err(format!(
            "initial_storage allows at most {MAX_STORAGE_KEYS} keys"
        ));
    }
    let mut total = 0usize;
    for (key, value) in map {
        if key.is_empty() || key.len() > 128 || key.chars().any(char::is_control) {
            return Err(
                "initial_storage keys must be 1..=128 characters without control characters"
                    .to_string(),
            );
        }
        total = total.saturating_add(key.len()).saturating_add(value.len());
        if total > MAX_STORAGE_BYTES {
            return Err("initial_storage exceeds the 256 KiB storage limit".to_string());
        }
    }
    Ok(())
}

/// Parse optional `initial_storage` and `capture_state` task invocation params.
pub(crate) fn parse_task_invocation_options(
    params: &Value,
) -> Result<TaskInvocationOptions, RuntimeFailure> {
    let capture_state = match params.get("capture_state") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(invalid_task_request("capture_state must be a boolean")),
    };
    let initial_storage = match params.get("initial_storage") {
        None | Some(Value::Null) => BTreeMap::new(),
        Some(Value::Object(rows)) => {
            let mut map = BTreeMap::new();
            for (key, value) in rows {
                let Some(text) = value.as_str() else {
                    return Err(invalid_task_request(
                        "initial_storage values must be strings",
                    ));
                };
                map.insert(key.clone(), text.to_string());
            }
            validate_initial_storage_map(&map).map_err(invalid_task_request)?;
            map
        }
        Some(_) => return Err(invalid_task_request("initial_storage must be an object")),
    };
    Ok(TaskInvocationOptions {
        initial_storage,
        capture_state,
    })
}

/// Build the `capture_state` envelope returned by task invocations.
pub(crate) fn task_state_envelope(result: Value, host: &TaskHost) -> Value {
    let (storage_dirty, storage) = host
        .storage_snapshot()
        .unwrap_or_else(|| (false, BTreeMap::new()));
    let logs: Vec<Value> = host
        .logs()
        .entries()
        .into_iter()
        .map(|(level, message)| json!({ "level": level, "message": message }))
        .collect();
    json!({
        "aigx_task_state": {
            "storage": storage,
            "storage_dirty": storage_dirty,
            "logs": logs,
        },
        "result": result,
    })
}

/// A2A v3.7.4 `ctx.task` metadata: keep caller fields and fill upstream
/// defaults (`pluginId`, `trigger`, `action`, RFC3339 `triggerTime`).
fn normalize_task_meta(spec_id: &str, action: Option<&str>, task: &Value) -> Value {
    let mut map = match task.as_object() {
        Some(rows) => rows.clone(),
        None => serde_json::Map::new(),
    };
    map.entry("pluginId".to_string())
        .or_insert_with(|| json!(spec_id));
    map.entry("trigger".to_string()).or_insert_with(|| {
        json!(if action.is_some() {
            "action"
        } else {
            "schedule"
        })
    });
    if let Some(action_id) = action {
        map.entry("action".to_string())
            .or_insert_with(|| json!(action_id));
    }
    map.entry("triggerTime".to_string())
        .or_insert_with(|| json!(chrono::Utc::now().to_rfc3339()));
    Value::Object(map)
}

impl QuickJsTaskRunner {
    pub fn new(spec: TaskSpec) -> Self {
        let limits = ResourceLimits::quickjs_task(spec.default_timeout);
        let policy = Arc::new(spec.policy.clone());
        Self {
            spec,
            limits,
            policy,
        }
    }

    pub fn spec(&self) -> &TaskSpec {
        &self.spec
    }

    pub fn limits(&self) -> &ResourceLimits {
        &self.limits
    }

    /// Build the parent-side task host for this script with initial storage.
    pub fn task_host(&self, initial_storage: BTreeMap<String, String>) -> Arc<TaskHost> {
        Arc::new(TaskHost::new(self.policy.clone(), initial_storage))
    }

    pub async fn run_task(
        &self,
        input: TaskRunInput,
        bridge: Arc<dyn HostBridge>,
    ) -> Result<Value, RuntimeFailure> {
        super::require_guest_execution_allowed()?;
        if input.action.as_ref().is_some_and(|action| {
            action.is_empty()
                || action.len() > 128
                || !action
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }) {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "task action id is invalid",
                false,
            ));
        }
        let timeout = input
            .timeout
            .unwrap_or(self.limits.timeout)
            .min(Duration::from_secs(300));
        if timeout.is_zero() || timeout.as_millis() == 0 {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "task timeout must be positive",
                false,
            ));
        }
        let form_json = serde_json::to_vec(&input.form)
            .map_err(|_| RuntimeFailure::protocol("task form cannot be serialized"))?;
        if form_json.len() > self.limits.max_message_bytes {
            return Err(RuntimeFailure::new(
                failure_code::INVALID_REQUEST,
                "task form exceeds message limit",
                false,
            ));
        }
        let task_meta = normalize_task_meta(&self.spec.id, input.action.as_deref(), &input.task);
        let meta = json!({ "form": input.form, "task": task_meta });
        let meta_json = serde_json::to_string(&meta)
            .map_err(|_| RuntimeFailure::protocol("task context cannot be serialized"))?;
        let action_json = serde_json::to_string(&input.action)
            .map_err(|_| RuntimeFailure::protocol("task action cannot be serialized"))?;

        let abort = Arc::new(AtomicBool::new(false));
        let timed_out = Arc::new(AtomicBool::new(false));
        let combined = CancelHandle::new();
        let watchdog = {
            let abort = abort.clone();
            let timed_out = timed_out.clone();
            let combined = combined.clone();
            let external = input.cancel.clone();
            tokio::spawn(async move {
                let external_fut = async {
                    match external {
                        Some(cancel) => cancel.cancelled().await,
                        None => std::future::pending::<()>().await,
                    }
                };
                tokio::select! {
                    _ = tokio::time::sleep(timeout) => {
                        timed_out.store(true, Ordering::SeqCst);
                        abort.store(true, Ordering::SeqCst);
                        combined.cancel();
                    }
                    _ = external_fut => {
                        abort.store(true, Ordering::SeqCst);
                        combined.cancel();
                    }
                }
            })
        };

        let logs: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let script = self.spec.script.clone();
        let limits = self.limits.clone();
        let max_output_bytes = self.limits.max_output_bytes;
        let deadline = Instant::now() + timeout;
        let bridge_for_thread = bridge.clone();
        let combined_for_thread = combined.clone();
        let abort_for_thread = abort.clone();
        let logs_for_thread = logs.clone();
        let outer_timeout = timeout + Duration::from_millis(250);
        let deadline_for_check = deadline;

        let execution = tokio::time::timeout(
            outer_timeout,
            tokio::task::spawn_blocking(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|_| "failed to build QuickJS local runtime".to_string())?;
                let local = tokio::task::LocalSet::new();
                rt.block_on(local.run_until(async move {
                    run_in_quickjs(
                        script,
                        action_json,
                        meta_json,
                        limits,
                        bridge_for_thread,
                        combined_for_thread,
                        abort_for_thread,
                        logs_for_thread,
                        deadline,
                    )
                    .await
                }))
            }),
        )
        .await;
        watchdog.abort();

        let result = match execution {
            Ok(Ok(Ok(text))) => Ok(text),
            Ok(Ok(Err(message))) => Err(message),
            Ok(Err(_)) => Err("QuickJS worker thread failed".to_string()),
            Err(_) => {
                timed_out.store(true, Ordering::SeqCst);
                abort.store(true, Ordering::SeqCst);
                combined.cancel();
                Err("task exceeded its wall-clock timeout".to_string())
            }
        };

        // Flush captured logs through the mediated task host.
        let captured: Vec<(String, String)> = logs
            .lock()
            .map(|mut lines| std::mem::take(&mut *lines))
            .unwrap_or_default();
        for (level, message) in captured {
            let _ = bridge
                .call(HostCallRequest::new(
                    "task.log",
                    json!({ "level": level, "message": message }),
                ))
                .await;
        }

        if input
            .cancel
            .as_ref()
            .is_some_and(CancelHandle::is_cancelled)
        {
            return Err(RuntimeFailure::cancelled());
        }
        if timed_out.load(Ordering::SeqCst) || Instant::now() >= deadline_for_check {
            return Err(RuntimeFailure::timed_out());
        }
        let text = match result {
            Ok(text) => text,
            Err(message) => {
                return Err(RuntimeFailure::new(
                    TASK_FAILED,
                    truncate_message(&message),
                    false,
                ))
            }
        };
        if text.len() > max_output_bytes {
            return Err(RuntimeFailure::new(
                failure_code::PROTOCOL,
                "task result exceeds output limit",
                false,
            ));
        }
        serde_json::from_str(&text).map_err(|_| {
            RuntimeFailure::new(
                failure_code::PROTOCOL,
                "task result is not valid JSON",
                false,
            )
        })
    }
}

#[async_trait]
impl PluginRunner for QuickJsTaskRunner {
    fn family(&self) -> PluginFamily {
        PluginFamily::QuickJsTask
    }

    fn isolated_process(&self) -> bool {
        false
    }

    async fn invoke(
        &self,
        request: InvocationRequest,
        _events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        let action = match request.method.as_str() {
            "onSchedule" | "on_schedule" => None,
            "onAction" | "on_action" => Some(
                request
                    .params
                    .get("action")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        RuntimeFailure::new(
                            failure_code::INVALID_REQUEST,
                            "onAction requires action",
                            false,
                        )
                    })?
                    .to_string(),
            ),
            other => {
                return Err(RuntimeFailure::new(
                    failure_code::INVALID_REQUEST,
                    format!("unsupported task method {other}"),
                    false,
                ))
            }
        };
        let form = request
            .params
            .get("form")
            .and_then(Value::as_object)
            .map(|map| {
                map.iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect::<BTreeMap<_, _>>()
            })
            .unwrap_or_default();
        let task = request
            .params
            .get("task")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let options = parse_task_invocation_options(&request.params)?;
        let capture_state = options.capture_state;
        // Scheduler-resolved proxy node for `ctx.http` (never script-supplied).
        let proxy_url = request
            .params
            .get("proxy_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_string);
        let input = TaskRunInput {
            action,
            form,
            task,
            timeout: Some(request.timeout),
            cancel: request.cancel,
        };
        let mut task_host = TaskHost::new(self.policy.clone(), options.initial_storage);
        if let Some(proxy) = proxy_url {
            task_host = task_host.with_http_proxy(proxy);
        }
        let host = Arc::new(task_host);
        let result = self.run_task(input, host.clone()).await?;
        if capture_state {
            Ok(task_state_envelope(result, &host))
        } else {
            Ok(result)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_in_quickjs(
    script: String,
    action_json: String,
    meta_json: String,
    limits: ResourceLimits,
    bridge: Arc<dyn HostBridge>,
    cancel: CancelHandle,
    abort: Arc<AtomicBool>,
    logs: Arc<Mutex<Vec<(String, String)>>>,
    deadline: Instant,
) -> Result<String, String> {
    super::require_guest_execution_allowed().map_err(|error| error.message)?;
    let rt =
        AsyncRuntime::new().map_err(|error| format!("QuickJS runtime init failed: {error}"))?;
    rt.set_memory_limit(limits.memory_bytes).await;
    rt.set_max_stack_size(limits.stack_bytes).await;
    let interrupt_abort = abort.clone();
    rt.set_interrupt_handler(Some(Box::new(move || {
        interrupt_abort.load(Ordering::SeqCst) || Instant::now() >= deadline
    })))
    .await;
    let ctx = AsyncContext::full(&rt)
        .await
        .map_err(|error| format!("QuickJS context init failed: {error}"))?;

    let normalized = normalize_script_exports(&script);
    let wrapped = format!(
        r#"(async () => {{
  "use strict";
  const ctx = globalThis.__buildCtx(globalThis.__meta_json);
  const __action = JSON.parse(globalThis.__action_json);
  delete globalThis.__buildCtx;
  delete globalThis.__meta_json;
  delete globalThis.__action_json;
  const __topResult = await (async () => {{
{normalized}
    if (__action !== null) {{
      if (typeof onAction !== 'function') {{
        throw new Error('plugin script does not define onAction(action, ctx)');
      }}
      return await onAction(__action, ctx);
    }}
    if (typeof onSchedule === 'function') {{
      return await onSchedule(ctx);
    }}
    return undefined;
  }})();
  return JSON.stringify(__topResult === undefined ? null : __topResult);
}})()"#
    );

    #[allow(deprecated)]
    let result: Result<String, String> = async_with!(ctx => |js| {
        let globals = js.globals();

        let log_sink = logs.clone();
        let fn_log = Function::new(js.clone(), move |level: String, message: String| {
            if let Ok(mut lines) = log_sink.lock() {
                if lines.len() < MAX_LOG_LINES {
                    let clipped: String = message
                        .chars()
                        .take(MAX_LOG_LINE_BYTES)
                        .collect();
                    lines.push((level, clipped));
                }
            }
        })
        .map_err(|error| format!("register task log bridge failed: {error}"))?;
        globals
            .set("__host_log", fn_log)
            .map_err(|error| error.to_string())?;

        let fn_crypto = Function::new(
            js.clone(),
            |op: String, a1: String, a2: String| -> String {
                match crypto_helper(&json!({"op": op, "a1": a1, "a2": a2})) {
                    Ok(value) => json!({ "v": value }).to_string(),
                    Err(error) => json!({ "__err": error.message }).to_string(),
                }
            },
        )
        .map_err(|error| format!("register task crypto bridge failed: {error}"))?;
        globals
            .set("__host_crypto", fn_crypto)
            .map_err(|error| error.to_string())?;

        let bridge_http = bridge.clone();
        let cancel_http = cancel.clone();
        let fn_http = Function::new(
            js.clone(),
            Async(move |request_json: String| {
                let bridge = bridge_http.clone();
                let cancel = cancel_http.clone();
                async move {
                    let params: Value = match serde_json::from_str(&request_json) {
                        Ok(value) => value,
                        Err(_) => return json!({ "__err": "task HTTP request is not valid JSON" }).to_string(),
                    };
                    match bridge
                        .call(HostCallRequest {
                            method: "task.http".to_string(),
                            params,
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => value.to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task http bridge failed: {error}"))?;
        globals
            .set("__host_http", fn_http)
            .map_err(|error| error.to_string())?;

        let cancel_sleep = cancel.clone();
        let fn_sleep = Function::new(
            js.clone(),
            Async(move |ms: f64| {
                let cancel = cancel_sleep.clone();
                async move {
                    let millis = if ms.is_finite() && ms > 0.0 {
                        ms.min(30_000.0) as u64
                    } else {
                        0
                    };
                    if cancel.is_cancelled() {
                        return "task was stopped".to_string();
                    }
                    tokio::select! {
                        _ = cancel.cancelled() => "task was stopped".to_string(),
                        _ = tokio::time::sleep(Duration::from_millis(millis)) => String::new(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task sleep bridge failed: {error}"))?;
        globals
            .set("__host_sleep", fn_sleep)
            .map_err(|error| error.to_string())?;

        let bridge_storage = bridge.clone();
        let cancel_storage = cancel.clone();
        let fn_sget = Function::new(
            js.clone(),
            Async(move |key: String| {
                let bridge = bridge_storage.clone();
                let cancel = cancel_storage.clone();
                async move {
                    match bridge
                        .call(HostCallRequest {
                            method: "task.storage_get".to_string(),
                            params: json!({ "key": key }),
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => json!({ "v": value }).to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task storage_get bridge failed: {error}"))?;
        globals
            .set("__host_storage_get", fn_sget)
            .map_err(|error| error.to_string())?;

        let bridge_storage = bridge.clone();
        let cancel_storage = cancel.clone();
        let fn_sset = Function::new(
            js.clone(),
            Async(move |key: String, value: String| {
                let bridge = bridge_storage.clone();
                let cancel = cancel_storage.clone();
                async move {
                    match bridge
                        .call(HostCallRequest {
                            method: "task.storage_set".to_string(),
                            params: json!({ "key": key, "value": value }),
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => json!({ "v": value }).to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task storage_set bridge failed: {error}"))?;
        globals
            .set("__host_storage_set", fn_sset)
            .map_err(|error| error.to_string())?;

        let bridge_storage = bridge.clone();
        let cancel_storage = cancel.clone();
        let fn_sdel = Function::new(
            js.clone(),
            Async(move |key: String| {
                let bridge = bridge_storage.clone();
                let cancel = cancel_storage.clone();
                async move {
                    match bridge
                        .call(HostCallRequest {
                            method: "task.storage_delete".to_string(),
                            params: json!({ "key": key }),
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => json!({ "v": value }).to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task storage_delete bridge failed: {error}"))?;
        globals
            .set("__host_storage_del", fn_sdel)
            .map_err(|error| error.to_string())?;

        let bridge_storage = bridge.clone();
        let cancel_storage = cancel.clone();
        let fn_skeys = Function::new(
            js.clone(),
            Async(move || {
                let bridge = bridge_storage.clone();
                let cancel = cancel_storage.clone();
                async move {
                    match bridge
                        .call(HostCallRequest {
                            method: "task.storage_keys".to_string(),
                            params: json!({}),
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => json!({ "v": value }).to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task storage_keys bridge failed: {error}"))?;
        globals
            .set("__host_storage_keys", fn_skeys)
            .map_err(|error| error.to_string())?;

        let bridge_notify = bridge.clone();
        let cancel_notify = cancel.clone();
        let fn_notify = Function::new(
            js.clone(),
            Async(move |request_json: String| {
                let bridge = bridge_notify.clone();
                let cancel = cancel_notify.clone();
                async move {
                    let params: Value = match serde_json::from_str(&request_json) {
                        Ok(value) => value,
                        Err(_) => return json!({ "__err": "notification payload is invalid" }).to_string(),
                    };
                    match bridge
                        .call(HostCallRequest {
                            method: "task.notify".to_string(),
                            params,
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => value.to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task notify bridge failed: {error}"))?;
        globals
            .set("__host_notify", fn_notify)
            .map_err(|error| error.to_string())?;

        let bridge_captcha = bridge.clone();
        let cancel_captcha = cancel.clone();
        let fn_captcha = Function::new(
            js.clone(),
            Async(move |request_json: String| {
                let bridge = bridge_captcha.clone();
                let cancel = cancel_captcha.clone();
                async move {
                    let params: Value = match serde_json::from_str(&request_json) {
                        Ok(value) => value,
                        Err(_) => return json!({ "__err": "captcha payload is invalid" }).to_string(),
                    };
                    match bridge
                        .call(HostCallRequest {
                            method: "task.captcha".to_string(),
                            params,
                            events: None,
                            cancel: Some(cancel),
                            context: None,
                        })
                        .await
                    {
                        Ok(value) => value.to_string(),
                        Err(error) => json!({ "__err": error.message }).to_string(),
                    }
                }
            }),
        )
        .map_err(|error| format!("register task captcha bridge failed: {error}"))?;
        globals
            .set("__host_captcha", fn_captcha)
            .map_err(|error| error.to_string())?;

        js.eval::<(), _>(JS_BOOTSTRAP)
            .map_err(|error| format_js_error(&js, error))?;
        globals
            .set("__meta_json", meta_json)
            .map_err(|error| error.to_string())?;
        globals
            .set("__action_json", action_json)
            .map_err(|error| error.to_string())?;

        let promise: Promise = js
            .eval(wrapped)
            .map_err(|error| format_js_error(&js, error))?;
        let resolved: String = promise
            .into_future::<String>()
            .await
            .map_err(|error| format_js_error(&js, error))?;
        Ok(resolved)
    })
    .await
    .unwrap_or_else(|_| Err("QuickJS asynchronous job failed".to_string()));

    result
}

fn format_js_error(ctx: &rquickjs::Ctx<'_>, error: rquickjs::Error) -> String {
    if matches!(error, rquickjs::Error::Exception) {
        let caught = ctx.catch();
        if let Some(exception) = caught.as_exception() {
            let message = exception
                .message()
                .unwrap_or_else(|| "task script exception".to_string());
            if let Some(stack) = exception.stack() {
                let first = stack.lines().next().unwrap_or("").trim();
                if !first.is_empty() {
                    return format!("{message} ({first})");
                }
            }
            return message;
        }
    }
    error.to_string()
}

fn normalize_script_exports(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    for line in script.lines() {
        let trimmed = line.trim_start();
        let indent_len = line.len() - trimmed.len();
        let mut replaced = None;
        for (from, to) in [
            ("export async function ", "async function "),
            ("export function ", "function "),
            ("export const ", "const "),
            ("export let ", "let "),
            ("export var ", "var "),
        ] {
            if let Some(rest) = trimmed.strip_prefix(from) {
                replaced = Some(format!("{to}{rest}"));
                break;
            }
        }
        if let Some(replacement) = replaced {
            out.push_str(&line[..indent_len]);
            out.push_str(&replacement);
        } else {
            out.push_str(line);
        }
        out.push('\n');
    }
    out
}

fn truncate_message(message: &str) -> String {
    message.chars().take(2048).collect()
}

const JS_BOOTSTRAP: &str = r#"
(() => {
  const hostHttp = globalThis.__host_http;
  const hostSleep = globalThis.__host_sleep;
  const hostNotify = globalThis.__host_notify;
  const hostCaptcha = globalThis.__host_captcha;
  const hostLog = globalThis.__host_log;
  const hostStorageGet = globalThis.__host_storage_get;
  const hostStorageSet = globalThis.__host_storage_set;
  const hostStorageDel = globalThis.__host_storage_del;
  const hostStorageKeys = globalThis.__host_storage_keys;
  const hostCrypto = globalThis.__host_crypto;
  delete globalThis.__host_http;
  delete globalThis.__host_sleep;
  delete globalThis.__host_notify;
  delete globalThis.__host_captcha;
  delete globalThis.__host_log;
  delete globalThis.__host_storage_get;
  delete globalThis.__host_storage_set;
  delete globalThis.__host_storage_del;
  delete globalThis.__host_storage_keys;
  delete globalThis.__host_crypto;

  function printable(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || value.message || String(value);
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  function logLine(level, args) {
    hostLog(level, args.map(printable).join(' '));
  }
  const logger = Object.freeze({
    log: (...a) => logLine('log', a),
    info: (...a) => logLine('info', a),
    warn: (...a) => logLine('warn', a),
    error: (...a) => logLine('error', a),
  });
  Object.defineProperty(globalThis, 'console', { value: logger, writable: false, configurable: false });

  class SandboxResponse {
    constructor(raw) {
      this.ok = Boolean(raw.ok);
      this.status = Number(raw.status || 0);
      this.statusText = String(raw.statusText || '');
      this.url = String(raw.url || '');
      this.headers = Object.freeze({ ...(raw.headers || {}) });
      this.setCookies = Object.freeze(Array.isArray(raw.setCookies) ? raw.setCookies.map(String) : []);
      this.body = String(raw.body || '');
      Object.freeze(this);
    }
    async text() { return this.body; }
    async json() { return JSON.parse(this.body); }
  }

  async function doRequest(url, init = {}) {
    const req = {
      url: String(url),
      method: String(init?.method || 'GET'),
      headers: init?.headers && typeof init.headers === 'object' ? init.headers : {},
      body: init?.body === undefined ? null : init.body,
    };
    const rawText = await hostHttp(JSON.stringify(req));
    const parsed = JSON.parse(rawText);
    if (parsed && parsed.__err) throw new Error(parsed.__err);
    return new SandboxResponse(parsed);
  }

  async function doSleep(ms) {
    const raw = await hostSleep(Number(ms) || 0);
    if (raw) throw new Error(raw);
  }

  Object.defineProperty(globalThis, 'fetch', {
    value: (url, init) => doRequest(url, init),
    writable: false,
    configurable: false,
  });
  Object.defineProperty(globalThis, 'sleep', {
    value: (ms) => doSleep(ms),
    writable: false,
    configurable: false,
  });

  function unwrapSync(raw) {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.__err) throw new Error(parsed.__err);
    return parsed.v;
  }

  const httpHelper = Object.freeze({
    request: (url, init) => doRequest(url, init),
    get: (url, init = {}) => doRequest(url, { ...init, method: 'GET' }),
    post: (url, body, init = {}) => {
      const headers = { ...(init?.headers || {}) };
      if (body !== undefined && body !== null && typeof body !== 'string' && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      return doRequest(url, { ...init, method: 'POST', headers, body });
    },
    put: (url, body, init = {}) => doRequest(url, { ...init, method: 'PUT', body }),
    patch: (url, body, init = {}) => doRequest(url, { ...init, method: 'PATCH', body }),
    delete: (url, init = {}) => doRequest(url, { ...init, method: 'DELETE' }),
    async getText(url, init = {}) {
      const res = await doRequest(url, { ...init, method: 'GET' });
      return res.body;
    },
    async getJson(url, init = {}) {
      const res = await doRequest(url, { ...init, method: 'GET' });
      return JSON.parse(res.body);
    },
    async postJson(url, body, init = {}) {
      const headers = { 'Content-Type': 'application/json', ...(init?.headers || {}) };
      const res = await doRequest(url, { ...init, method: 'POST', headers, body });
      return JSON.parse(res.body);
    },
  });

  const storageHelper = Object.freeze({
    async get(key) { return unwrapSync(await hostStorageGet(String(key))); },
    async set(key, value) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      unwrapSync(await hostStorageSet(String(key), text));
    },
    async delete(key) { unwrapSync(await hostStorageDel(String(key))); },
    async keys() { return unwrapSync(await hostStorageKeys()); },
  });

  const notifyHelper = Object.freeze({
    async send(title, body, data = null) {
      const raw = await hostNotify(JSON.stringify({ title: String(title || ''), body: String(body || ''), data }));
      const parsed = JSON.parse(raw);
      if (parsed && parsed.__err) throw new Error(parsed.__err);
      return parsed;
    },
  });

  const captchaHelper = Object.freeze({
    async solve(options = {}) {
      const raw = await hostCaptcha(JSON.stringify(options && typeof options === 'object' ? options : {}));
      const parsed = JSON.parse(raw);
      if (parsed && parsed.__err) throw new Error(parsed.__err);
      return parsed;
    },
  });

  const cryptoHelper = Object.freeze({
    md5: (s) => unwrapSync(hostCrypto('md5', String(s ?? ''), '')),
    sha1: (s) => unwrapSync(hostCrypto('sha1', String(s ?? ''), '')),
    sha256: (s) => unwrapSync(hostCrypto('sha256', String(s ?? ''), '')),
    hmacSha256: (key, msg) => unwrapSync(hostCrypto('hmacSha256', String(key ?? ''), String(msg ?? ''))),
    base64Encode: (s) => unwrapSync(hostCrypto('base64Encode', String(s ?? ''), '')),
    base64Decode: (s) => unwrapSync(hostCrypto('base64Decode', String(s ?? ''), '')),
    randomHex: (n = 16) => unwrapSync(hostCrypto('randomHex', String(n), '')),
  });

  globalThis.__buildCtx = (metaJson) => {
    const meta = JSON.parse(metaJson);
    return Object.freeze({
      form: Object.freeze({ ...(meta.form || {}) }),
      task: Object.freeze({ ...(meta.task || {}) }),
      http: httpHelper,
      storage: storageHelper,
      notify: notifyHelper,
      captcha: captchaHelper,
      crypto: cryptoHelper,
      sleep: (ms) => doSleep(ms),
      log: (...args) => logLine('log', args),
    });
  };
})();
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn header(json: Value) -> String {
        format!("/* @agent2api-task-plugin\n{json}\n*/\n")
    }

    fn sample_script(body: &str) -> String {
        let mut script = header(json!({
            "id": "demo-task",
            "name": "Demo Task",
            "version": "1.0.0",
            "defaultTimeout": 30,
            "permissions": {"domains": ["api.example.com"], "notify": false}
        }));
        script.push_str(body);
        script
    }

    fn spec(body: &str) -> TaskSpec {
        TaskSpec::parse(&sample_script(body)).unwrap()
    }

    #[test]
    fn header_parser_accepts_documented_script_and_rejects_bad_headers() {
        let parsed = spec("export async function onSchedule(ctx) { return { ok: true }; }");
        assert_eq!(parsed.id, "demo-task");
        assert_eq!(parsed.version, "1.0.0");
        assert_eq!(parsed.default_timeout, Some(30));
        assert_eq!(parsed.policy.family, PluginFamily::QuickJsTask);
        assert!(!parsed.policy.notify);

        let no_header = TaskSpec::parse("console.log('hi')").err().unwrap();
        assert_eq!(no_header.code, failure_code::PROTOCOL);
        let bad_id = TaskSpec::parse(&format!(
            "/* @agent2api-task-plugin\n{}\n*/\n1",
            json!({"id": "Bad_Id", "name": "x", "version": "1.0.0"})
        ))
        .err()
        .unwrap();
        assert_eq!(bad_id.code, failure_code::PROTOCOL);
        let bad_timeout = TaskSpec::parse(&format!(
            "/* @agent2api-task-plugin\n{}\n*/\n1",
            json!({"id": "demo", "name": "x", "version": "1.0.0", "defaultTimeout": 0})
        ))
        .err()
        .unwrap();
        assert_eq!(bad_timeout.code, failure_code::PROTOCOL);
        let bad_perm = TaskSpec::parse(&format!(
            "/* @agent2api-task-plugin\n{}\n*/\n1",
            json!({"id": "demo", "name": "x", "version": "1.0.0", "permissions": {"files": true}})
        ))
        .err()
        .unwrap();
        assert_eq!(bad_perm.code, failure_code::PROTOCOL);
        let too_big = "a".repeat(TASK_SCRIPT_MAX_BYTES + 1);
        assert!(TaskSpec::parse(&too_big).is_err());
    }

    #[cfg(feature = "custody-qa-inert")]
    #[tokio::test]
    async fn custody_qa_inert_rejects_actual_in_process_task_entry() {
        if option_env!("AIGX_BUILD_CUSTODY_QA") != Some("disabled-plugin-execution") {
            // Ordinary --all-features builds still retain normal plugin behavior.
            assert!(super::super::require_guest_execution_allowed().is_ok());
            return;
        }
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) { return { evaluated: true }; }",
        ));
        let host = runner.task_host(BTreeMap::new());
        let failure = runner
            .run_task(TaskRunInput::schedule(BTreeMap::new(), json!({})), host)
            .await
            .unwrap_err();
        assert_eq!(failure.code, failure_code::FORBIDDEN);
        assert_eq!(
            failure.message,
            "plugin guest execution disabled in custody QA build"
        );
    }

    #[tokio::test]
    async fn script_result_storage_and_crypto_roundtrip() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) {\n\
             await ctx.storage.set('k', {n: 7});\n\
             const v = await ctx.storage.get('k');\n\
             const keys = await ctx.storage.keys();\n\
             ctx.log('hello', ctx.form.name);\n\
             return { message: 'ok', stored: v, keys, sha: ctx.crypto.sha256('abc'), name: ctx.form.name };\n\
             }",
        ));
        let host = runner.task_host(BTreeMap::new());
        let mut form = BTreeMap::new();
        form.insert("name".to_string(), json!("Ada"));
        let input = TaskRunInput::schedule(form, json!({"id": "job-1", "name": "daily"}));
        let result = runner.run_task(input, host.clone()).await.unwrap();
        assert_eq!(result["message"], json!("ok"));
        assert_eq!(result["stored"], json!("{\"n\":7}"));
        assert_eq!(result["keys"], json!(["k"]));
        assert_eq!(
            result["sha"],
            json!("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
        assert_eq!(result["name"], json!("Ada"));
        let snapshot = host.storage_snapshot().unwrap();
        assert!(snapshot.0);
        assert_eq!(snapshot.1.get("k").map(String::as_str), Some("{\"n\":7}"));
        assert!(host.logs().snapshot().contains("hello Ada"));
    }

    #[tokio::test]
    async fn action_and_top_level_scripts_are_supported() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onAction(action, ctx) { return { action, level: 'success' }; }",
        ));
        let host = runner.task_host(BTreeMap::new());
        let input = TaskRunInput::action("check_now", BTreeMap::new(), json!({}));
        let result = runner.run_task(input, host).await.unwrap();
        assert_eq!(result, json!({"action": "check_now", "level": "success"}));

        let top_level = QuickJsTaskRunner::new(spec("globalThis.done = 1;"));
        let host = top_level.task_host(BTreeMap::new());
        let result = top_level
            .run_task(TaskRunInput::schedule(BTreeMap::new(), json!({})), host)
            .await
            .unwrap();
        assert_eq!(result, Value::Null);
    }

    #[tokio::test]
    async fn infinite_loop_hits_hard_timeout_and_returns_timeout_error() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) { while (true) {} }",
        ));
        let host = runner.task_host(BTreeMap::new());
        let mut input = TaskRunInput::schedule(BTreeMap::new(), json!({}));
        input.timeout = Some(Duration::from_millis(120));
        let started = Instant::now();
        let err = runner.run_task(input, host).await.unwrap_err();
        assert_eq!(err.code, failure_code::TIMEOUT, "got {err}");
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[tokio::test]
    async fn undeclared_network_and_notify_are_denied_by_policy() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) {
                await ctx.http.get('http://127.0.0.1/secret');
                return { ok: true };
            }",
        ));
        let host = runner.task_host(BTreeMap::new());
        let err = runner
            .run_task(TaskRunInput::schedule(BTreeMap::new(), json!({})), host)
            .await
            .unwrap_err();
        assert_eq!(err.code, "task_failed");
        assert!(
            err.message.contains("denied") || err.message.contains("forbidden"),
            "{}",
            err.message
        );

        let notify_runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) { return await ctx.notify.send('t','b'); }",
        ));
        let host = notify_runner.task_host(BTreeMap::new());
        let err = notify_runner
            .run_task(TaskRunInput::schedule(BTreeMap::new(), json!({})), host)
            .await
            .unwrap_err();
        assert_eq!(err.code, "task_failed");
        assert!(
            err.message.contains("permissions.notify"),
            "{}",
            err.message
        );
    }

    #[tokio::test]
    async fn pre_cancelled_task_is_reported_as_cancelled() {
        let runner =
            QuickJsTaskRunner::new(spec("export async function onSchedule(ctx) { return 1; }"));
        let host = runner.task_host(BTreeMap::new());
        let cancel = CancelHandle::new();
        cancel.cancel();
        let mut input = TaskRunInput::schedule(BTreeMap::new(), json!({}));
        input.cancel = Some(cancel);
        let err = runner.run_task(input, host).await.unwrap_err();
        assert_eq!(err.code, failure_code::CANCELLED);
    }

    #[tokio::test]
    async fn plugin_runner_adapter_runs_schedule_method() {
        let runner = QuickJsTaskRunner::new(spec(
            "async function onSchedule(ctx) { return { ok: true }; }",
        ));
        // The adapter uses a deny-all bridge; a script that needs no host calls works.
        let result = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({"form": {}, "task": {}}),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap();
        assert_eq!(result, json!({"ok": true}));
        let _ = runner.task_host(BTreeMap::new());
    }

    #[tokio::test]
    async fn invoke_capture_state_returns_envelope_with_seeded_storage() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onSchedule(ctx) {\n\
             const seed = await ctx.storage.get('seed');\n\
             await ctx.storage.set('leaf', seed + '!');\n\
             ctx.log('ran', ctx.task.pluginId);\n\
             return { ok: true, seed };\n\
             }",
        ));
        let result = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({
                        "form": {},
                        "task": {"id": "job-1", "name": "daily"},
                        "initial_storage": {"seed": "s"},
                        "capture_state": true
                    }),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap();
        assert_eq!(result["result"], json!({"ok": true, "seed": "s"}));
        let state = &result["aigx_task_state"];
        assert_eq!(state["storage"], json!({"seed": "s", "leaf": "s!"}));
        assert_eq!(state["storage_dirty"], json!(true));
        assert_eq!(
            state["logs"],
            json!([{"level": "log", "message": "ran demo-task"}])
        );
    }

    #[tokio::test]
    async fn invoke_fills_task_meta_defaults_and_validates_capture_options() {
        let runner = QuickJsTaskRunner::new(spec(
            "export async function onAction(action, ctx) { return { action, task: ctx.task }; }",
        ));
        let result = runner
            .invoke(
                InvocationRequest::new(
                    "onAction",
                    json!({
                        "action": "go",
                        "form": {},
                        "task": {"id": "job-1", "triggerTime": "fixed"}
                    }),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap();
        let task = &result["task"];
        assert_eq!(task["id"], json!("job-1"));
        assert_eq!(task["pluginId"], json!("demo-task"));
        assert_eq!(task["trigger"], json!("action"));
        assert_eq!(task["action"], json!("go"));
        assert_eq!(task["triggerTime"], json!("fixed"));

        let bad_capture = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({"capture_state": "yes"}),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_capture.code, failure_code::INVALID_REQUEST);
        let bad_storage = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({"initial_storage": {"k": 1}}),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_storage.code, failure_code::INVALID_REQUEST);
        let bad_key = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({"initial_storage": {"": "v"}}),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_key.code, failure_code::INVALID_REQUEST);
        let bad_total = runner
            .invoke(
                InvocationRequest::new(
                    "onSchedule",
                    json!({"initial_storage": {"k": "x".repeat(MAX_STORAGE_BYTES + 1)}}),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(bad_total.code, failure_code::INVALID_REQUEST);
        // initial_storage without capture_state seeds the run and returns the
        // raw script result without an envelope.
        let raw = runner
            .invoke(
                InvocationRequest::new(
                    "onAction",
                    json!({
                        "action": "go",
                        "task": {},
                        "initial_storage": {"k": "v"}
                    }),
                    Duration::from_secs(3),
                ),
                None,
            )
            .await
            .unwrap();
        assert!(raw.get("aigx_task_state").is_none());
        assert_eq!(raw["action"], json!("go"));
    }
}
