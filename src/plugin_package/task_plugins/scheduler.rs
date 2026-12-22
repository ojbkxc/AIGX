//! Background scheduler and execution coordination for QuickJS task plugins.
//!
//! Mirrors Agent2API v3.7.4 `core/task_plugins/scheduler.rs`:
//! - 5 second tick over enabled jobs whose `next_run_at <= now`;
//! - a due job's next run is advanced atomically *before* execution is spawned;
//! - one in-flight run per job (`acquire_run`), manual trigger, stop and
//!   interactive actions all share the same single-flight guard;
//! - jobs whose plugin is disabled, unapproved or unavailable are skipped
//!   without advancing `next_run_at`;
//! - no automatic retries: timeout/cancel/crash results are recorded as
//!   `uncertain` and left for an explicit manual retry;
//! - action runs write a run record but never overwrite the job's last run
//!   fields;
//! - action runs may send draft form values; an empty secret draft never
//!   clears the saved encrypted secret.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;

use super::driver::{
    RuntimeTaskExecutor, TaskExecutionOutcome, TaskExecutionRequest, TaskExecutor, TaskPersistence,
};
use super::resolve::resolve_enabled_plugin;
use super::store::{JobRecord, TaskStore};
use super::types::{ResolvedTaskPlugin, TaskPluginView, TaskRefusal};
use crate::plugin_runtime::CancelHandle;

const TICK_INTERVAL_SECS: u64 = 5;
const CORRUPT_MESSAGE: &str = "任务加密数据无法解密（密钥丢失或数据损坏）";

struct RunningHandle {
    cancel: CancelHandle,
}

fn running_registry() -> &'static Mutex<HashMap<String, RunningHandle>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, RunningHandle>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

struct RunningGuard {
    job_id: String,
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = running_registry().lock() {
            map.remove(&self.job_id);
        }
    }
}

fn acquire_run(job_id: &str) -> anyhow::Result<(RunningGuard, CancelHandle)> {
    let mut map = running_registry()
        .lock()
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
    if map.contains_key(job_id) {
        return Err(
            TaskRefusal::Conflict("该定时任务正在执行中，请稍候或先停止".to_string()).into(),
        );
    }
    let cancel = CancelHandle::new();
    map.insert(
        job_id.to_string(),
        RunningHandle {
            cancel: cancel.clone(),
        },
    );
    Ok((
        RunningGuard {
            job_id: job_id.to_string(),
        },
        cancel,
    ))
}

pub(crate) fn is_job_running(job_id: &str) -> bool {
    running_registry()
        .lock()
        .map(|map| map.contains_key(job_id))
        .unwrap_or(false)
}

pub(crate) fn stop_job(job_id: &str) -> anyhow::Result<()> {
    let cancel = running_registry()
        .lock()
        .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?
        .get(job_id)
        .map(|handle| handle.cancel.clone());
    let Some(cancel) = cancel else {
        return Err(TaskRefusal::Conflict("该任务当前未在执行中".to_string()).into());
    };
    cancel.cancel();
    Ok(())
}

fn merge_form_values(
    plugin: &TaskPluginView,
    plain: &BTreeMap<String, Value>,
    secrets: &BTreeMap<String, String>,
    overrides: Option<&BTreeMap<String, Value>>,
) -> BTreeMap<String, Value> {
    let mut form = BTreeMap::new();
    for field in &plugin.fields {
        if let Some(default) = &field.default_value {
            form.insert(field.key.clone(), default.clone());
        }
    }
    for (field, value) in plain {
        form.insert(field.clone(), value.clone());
    }
    for (field, value) in secrets {
        form.insert(field.clone(), Value::String(value.clone()));
    }
    if let Some(extra) = overrides {
        let secret_keys = plugin.secret_keys();
        for (field, value) in extra {
            if !secret_keys.contains(field.as_str()) {
                form.insert(field.clone(), value.clone());
                continue;
            }
            let Some(text) = value.as_str().filter(|text| !text.is_empty()) else {
                continue;
            };
            form.insert(field.clone(), Value::String(text.to_string()));
        }
    }
    form
}

struct ActionCall {
    id: String,
    overrides: Option<BTreeMap<String, Value>>,
}

async fn run_job(
    tasks: &TaskStore,
    executor: Arc<dyn TaskExecutor>,
    job_id: &str,
    trigger_type: &str,
    action: Option<ActionCall>,
) -> anyhow::Result<TaskExecutionOutcome> {
    let record = tasks
        .get_job_record(job_id)?
        .ok_or_else(|| TaskRefusal::NotFound("定时任务不存在".to_string()))?;
    let resolved: ResolvedTaskPlugin = resolve_enabled_plugin(tasks, &record.view.plugin_id)?;
    run_job_with_plugin(
        tasks,
        executor,
        job_id,
        record,
        resolved,
        trigger_type,
        action,
    )
    .await
}

async fn run_job_with_plugin(
    tasks: &TaskStore,
    executor: Arc<dyn TaskExecutor>,
    job_id: &str,
    record: JobRecord,
    resolved: ResolvedTaskPlugin,
    trigger_type: &str,
    action: Option<ActionCall>,
) -> anyhow::Result<TaskExecutionOutcome> {
    let (action_id, overrides, trigger_label) = match action {
        Some(call) => {
            let Some(definition) = resolved.view.actions.iter().find(|item| item.id == call.id)
            else {
                return Err(TaskRefusal::Input(format!("插件未声明动作：{}", call.id)).into());
            };
            let label = format!("按钮 · {}", definition.label);
            (Some(call.id), call.overrides, label)
        }
        None => {
            let label = if trigger_type == "manual" {
                "手动"
            } else {
                "定时"
            }
            .to_string();
            (None, None, label)
        }
    };
    let (_guard, cancel) = acquire_run(job_id)?;
    let run_id = tasks.mark_run_started(job_id, trigger_type, &trigger_label)?;
    let (secrets, initial_storage) = match (
        tasks.decrypt_job_secrets(&record),
        tasks.decrypt_job_storage(&record),
    ) {
        (Ok(secrets), Ok(storage)) => (secrets, storage),
        _ => {
            let outcome = TaskExecutionOutcome {
                success: false,
                uncertain: false,
                duration_ms: 0,
                output: String::new(),
                error: Some(CORRUPT_MESSAGE.to_string()),
                failure_code: Some("corrupt".to_string()),
                ..Default::default()
            };
            let _ = tasks.mark_run_finished(
                job_id,
                run_id,
                trigger_type,
                "failed",
                0,
                "",
                outcome.error.as_deref(),
                outcome.failure_code.as_deref(),
                None,
                None,
            );
            return Ok(outcome);
        }
    };
    let form = merge_form_values(
        &resolved.view,
        &record.view.values,
        &secrets,
        overrides.as_ref(),
    );
    let request = TaskExecutionRequest {
        plugin_id: resolved.view.id,
        plugin_version: resolved.version,
        package_digest: resolved.archive_sha256,
        job_id: job_id.to_string(),
        job_name: record.view.name,
        trigger: trigger_type.to_string(),
        action_id,
        form,
        initial_storage,
        timeout_seconds: record.view.timeout_seconds,
        cancel,
    };
    let mut outcome = executor.execute(request).await;
    let status = if outcome.success {
        "success"
    } else if outcome.uncertain {
        "uncertain"
    } else {
        "failed"
    };
    let storage =
        (outcome.storage_dirty && outcome.new_storage_ready).then_some(&outcome.new_storage);
    if let Err(error) = tasks.mark_run_finished(
        job_id,
        run_id,
        trigger_type,
        status,
        outcome.duration_ms,
        &outcome.output,
        outcome.error.as_deref(),
        outcome.failure_code.as_deref(),
        outcome.status_patch.as_ref(),
        storage,
    ) {
        // The script may have run, but its result was not recorded: never let
        // the caller report a persisted success. Keep the execution outcome
        // untouched and surface persistence separately.
        tracing::warn!(job_id = %job_id, %error, "failed to persist task run result");
        outcome.persistence = TaskPersistence::Failed;
    }
    Ok(outcome)
}

pub(crate) async fn execute_job(
    tasks: &TaskStore,
    executor: Arc<dyn TaskExecutor>,
    job_id: &str,
    trigger_type: &str,
) -> anyhow::Result<TaskExecutionOutcome> {
    if !matches!(trigger_type, "manual" | "schedule") {
        return Err(TaskRefusal::Input("无效的任务触发类型".to_string()).into());
    }
    run_job(tasks, executor, job_id, trigger_type, None).await
}

pub(crate) async fn execute_action(
    tasks: &TaskStore,
    executor: Arc<dyn TaskExecutor>,
    job_id: &str,
    action_id: &str,
    draft_values: Option<BTreeMap<String, Value>>,
) -> anyhow::Result<TaskExecutionOutcome> {
    run_job(
        tasks,
        executor,
        job_id,
        "action",
        Some(ActionCall {
            id: action_id.to_string(),
            overrides: draft_values,
        }),
    )
    .await
}

/// One scheduler pass. Advances due jobs before spawning execution; returns
/// the number of scheduled executions launched.
///
/// Runnability (plugin installed, approved and enabled) is resolved while
/// building the due list so unrunnable jobs never occupy the dispatch window
/// (queue starvation fix); it is re-checked per job right before the atomic
/// claim because a plugin may be disabled during a pass.
pub(crate) async fn worker_tick(
    tasks: &TaskStore,
    executor: Arc<dyn TaskExecutor>,
    now_ms: i64,
) -> anyhow::Result<usize> {
    let due = tasks.list_due_jobs(now_ms, |job| {
        !is_job_running(&job.id) && resolve_enabled_plugin(tasks, &job.plugin_id).is_ok()
    })?;
    let mut launched = 0usize;
    for job in due {
        if is_job_running(&job.id) || resolve_enabled_plugin(tasks, &job.plugin_id).is_err() {
            continue;
        }
        let Some(claimed) = tasks.claim_due_job(&job.id, now_ms)? else {
            continue;
        };
        let job_id = claimed.view.id;
        let tasks = tasks.clone();
        let executor = executor.clone();
        launched += 1;
        tokio::spawn(async move {
            if let Err(error) = execute_job(&tasks, executor, &job_id, "schedule").await {
                tracing::warn!(job_id = %job_id, %error, "scheduled task failed to start");
            }
        });
    }
    Ok(launched)
}

pub(crate) fn spawn_scheduler(state: crate::api::openai::AppState) {
    let tasks = TaskStore::new(state.alert_store.clone(), state.data_dir.clone());
    if let Err(error) = tasks.recover_on_startup(crate::clock::now_ms()) {
        tracing::warn!(%error, "plugin task startup recovery failed");
    }
    tokio::spawn(async move {
        let executor: Arc<dyn TaskExecutor> = Arc::new(RuntimeTaskExecutor::new());
        let mut ticker = tokio::time::interval(Duration::from_secs(TICK_INTERVAL_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            if let Err(error) = worker_tick(&tasks, executor.clone(), crate::clock::now_ms()).await
            {
                tracing::warn!(%error, "plugin task scheduler tick failed");
            }
        }
    });
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;
    use crate::plugin_package::task_plugins::store::JobUpsertInput;
    use crate::plugin_package::task_plugins::types::{TaskJobView, TaskPluginView};
    use crate::storage::FileStore;

    const SCRIPT: &str = r#"/* @agent2api-task-plugin
{"id":"fixture-task","name":"Fixture","version":"1.0.0","defaultCron":"0 9 * * *","defaultTimezone":"UTC","defaultTimeout":30,
 "permissions":{"domains":[],"notify":false,"captcha":false},
 "fields":[{"key":"account","label":"账号","type":"text"},{"key":"pass","label":"密码","type":"password"}],
 "actions":[{"id":"echo","label":"回显"}],"statusFields":[{"key":"last","label":"最近"}]}
*/
export async function onSchedule(ctx) { return null; }
"#;

    /// More than the per-tick dispatch window (`store::LIST_DUE_LIMIT`) so
    /// the backlog alone would fill every window if filtering happened after
    /// the cap.
    const DUE_BACKLOG_JOBS: usize = 21;

    struct FakeExecutor {
        requests: Mutex<Vec<TaskExecutionRequest>>,
        outcome: Mutex<TaskExecutionOutcome>,
    }

    impl FakeExecutor {
        fn new(outcome: TaskExecutionOutcome) -> Self {
            Self {
                requests: Mutex::new(Vec::new()),
                outcome: Mutex::new(outcome),
            }
        }

        fn set_outcome(&self, outcome: TaskExecutionOutcome) {
            *self.outcome.lock().unwrap() = outcome;
        }

        fn requests(&self) -> Vec<TaskExecutionRequest> {
            self.requests.lock().unwrap().clone()
        }
    }

    #[async_trait::async_trait]
    impl TaskExecutor for FakeExecutor {
        async fn execute(&self, request: TaskExecutionRequest) -> TaskExecutionOutcome {
            self.requests.lock().unwrap().push(request);
            self.outcome.lock().unwrap().clone()
        }
    }

    fn as_executor(fake: &Arc<FakeExecutor>) -> Arc<dyn TaskExecutor> {
        fake.clone()
    }

    fn fixture() -> (tempfile::TempDir, TaskStore, ResolvedTaskPlugin) {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        let tasks = TaskStore::new(store, dir.path().to_path_buf());
        let plugin = ResolvedTaskPlugin {
            view: TaskPluginView::parse_script(SCRIPT).unwrap(),
            version: "1.0.0".to_string(),
            archive_sha256: "a".repeat(64),
            module_sha256: "b".repeat(64),
            runtime_ready: true,
        };
        (dir, tasks, plugin)
    }

    fn create_job(tasks: &TaskStore, plugin: &ResolvedTaskPlugin) -> TaskJobView {
        let mut values = BTreeMap::new();
        values.insert("account".to_string(), Value::String("alice".to_string()));
        values.insert("pass".to_string(), Value::String("s3cret".to_string()));
        tasks
            .save_job(
                plugin,
                JobUpsertInput {
                    id: None,
                    name: "每日任务".to_string(),
                    cron_expression: "0 9 * * *".to_string(),
                    timezone: "UTC".to_string(),
                    timeout_seconds: 15,
                    enabled: true,
                    values,
                    clear_secrets: Vec::new(),
                },
            )
            .unwrap()
    }

    async fn run_manual(
        tasks: &TaskStore,
        executor: Arc<dyn TaskExecutor>,
        job: &TaskJobView,
        plugin: &ResolvedTaskPlugin,
    ) -> anyhow::Result<TaskExecutionOutcome> {
        let record = tasks.get_job_record(&job.id)?.unwrap();
        run_job_with_plugin(
            tasks,
            executor,
            &job.id,
            record,
            plugin.clone(),
            "manual",
            None,
        )
        .await
    }

    async fn run_action(
        tasks: &TaskStore,
        executor: Arc<dyn TaskExecutor>,
        job: &TaskJobView,
        plugin: &ResolvedTaskPlugin,
        action_id: &str,
        draft_values: Option<BTreeMap<String, Value>>,
    ) -> anyhow::Result<TaskExecutionOutcome> {
        let record = tasks.get_job_record(&job.id)?.unwrap();
        run_job_with_plugin(
            tasks,
            executor,
            &job.id,
            record,
            plugin.clone(),
            "action",
            Some(ActionCall {
                id: action_id.to_string(),
                overrides: draft_values,
            }),
        )
        .await
    }

    #[tokio::test]
    async fn manual_run_persists_status_storage_and_logs() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin);
        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome {
            success: true,
            duration_ms: 17,
            output: "[log] tick".to_string(),
            status_patch: Some(BTreeMap::from([("last".to_string(), "ok".to_string())])),
            storage_updated: true,
            storage_dirty: true,
            new_storage_ready: true,
            new_storage: BTreeMap::from([("session".to_string(), "state-value".to_string())]),
            ..Default::default()
        }));
        let outcome = run_manual(&tasks, as_executor(&fake), &job, &plugin)
            .await
            .unwrap();
        assert!(outcome.success);
        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].trigger, "manual");
        assert_eq!(requests[0].plugin_version, "1.0.0");
        assert_eq!(requests[0].package_digest, "a".repeat(64));
        assert_eq!(requests[0].timeout_seconds, 15);
        assert_eq!(
            requests[0].form.get("account"),
            Some(&Value::String("alice".to_string()))
        );
        assert_eq!(
            requests[0].form.get("pass"),
            Some(&Value::String("s3cret".to_string()))
        );
        let updated = tasks.get_job_record(&job.id).unwrap().unwrap();
        assert_eq!(updated.view.last_status.as_deref(), Some("success"));
        assert_eq!(updated.view.last_duration_ms, Some(17));
        assert_eq!(
            updated.view.status_summary.get("last").map(String::as_str),
            Some("ok")
        );
        assert_eq!(
            tasks
                .decrypt_job_storage(&updated)
                .unwrap()
                .get("session")
                .map(String::as_str),
            Some("state-value")
        );
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "success");
        assert_eq!(runs[0].output, "[log] tick");
        assert_eq!(runs[0].trigger_label, "手动");
    }

    #[tokio::test]
    async fn uncertain_timeout_is_recorded_without_retry() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin);
        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome {
            success: false,
            uncertain: true,
            duration_ms: 30_000,
            error: Some("任务执行超过 15 秒超时上限".to_string()),
            failure_code: Some("timeout".to_string()),
            ..Default::default()
        }));
        let outcome = run_manual(&tasks, as_executor(&fake), &job, &plugin)
            .await
            .unwrap();
        assert!(!outcome.success && outcome.uncertain);
        assert_eq!(fake.requests().len(), 1);
        let updated = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        assert_eq!(updated.last_status.as_deref(), Some("uncertain"));
        assert_eq!(updated.next_run_at, job.next_run_at);
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs[0].status, "uncertain");
        assert_eq!(runs[0].failure_code.as_deref(), Some("timeout"));
    }

    #[tokio::test]
    async fn action_uses_draft_overrides_without_touching_last_run() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin);
        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome {
            success: true,
            duration_ms: 5,
            ..Default::default()
        }));
        run_manual(&tasks, as_executor(&fake), &job, &plugin)
            .await
            .unwrap();
        let before = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        fake.set_outcome(TaskExecutionOutcome {
            success: true,
            duration_ms: 9,
            message: Some("action:echo".to_string()),
            ..Default::default()
        });
        let outcome = run_action(
            &tasks,
            as_executor(&fake),
            &job,
            &plugin,
            "echo",
            Some(BTreeMap::from([
                ("account".to_string(), Value::String("draft".to_string())),
                ("pass".to_string(), Value::String(String::new())),
            ])),
        )
        .await
        .unwrap();
        assert_eq!(outcome.message.as_deref(), Some("action:echo"));
        let requests = fake.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[1].trigger, "action");
        assert_eq!(requests[1].action_id.as_deref(), Some("echo"));
        assert_eq!(
            requests[1].form.get("account"),
            Some(&Value::String("draft".to_string()))
        );
        assert_eq!(
            requests[1].form.get("pass"),
            Some(&Value::String("s3cret".to_string())),
            "empty secret drafts must not clear saved secrets"
        );
        let after = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        assert_eq!(after.last_run_at, before.last_run_at);
        assert_eq!(after.last_status, before.last_status);
        assert_eq!(after.last_duration_ms, before.last_duration_ms);
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs[0].trigger_type, "action");
        assert_eq!(runs[0].trigger_label, "按钮 · 回显");
    }

    #[tokio::test]
    async fn undeclared_actions_are_refused_before_any_run_is_recorded() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin);
        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome::default()));
        let error = run_action(&tasks, as_executor(&fake), &job, &plugin, "missing", None)
            .await
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<TaskRefusal>(),
            Some(TaskRefusal::Input(_))
        ));
        assert!(fake.requests().is_empty());
        assert!(tasks.list_runs(&job.id, 10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn single_flight_guard_blocks_concurrent_runs_and_stop_cancels() {
        let (_guard, cancel) = acquire_run("job-single-flight").unwrap();
        assert!(is_job_running("job-single-flight"));
        assert!(acquire_run("job-single-flight").is_err());
        stop_job("job-single-flight").unwrap();
        assert!(cancel.is_cancelled());
        drop(_guard);
        assert!(!is_job_running("job-single-flight"));
        assert!(stop_job("job-single-flight").is_err());
    }

    #[tokio::test]
    async fn scheduled_tick_skips_jobs_whose_plugin_is_not_enabled() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin);
        let now = crate::clock::now_ms();
        tasks
            .file_store()
            .mutate::<super::super::store::JobRecord, _>(
                &format!("plugin_task_job:v1:{}", job.id),
                move |existing| {
                    let mut record = existing.unwrap();
                    record.view.next_run_at = Some(now - 1);
                    Ok(record)
                },
            )
            .unwrap();
        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome::default()));
        let launched = worker_tick(&tasks, as_executor(&fake), now).await.unwrap();
        assert_eq!(launched, 0, "uninstalled/disabled plugin must not launch");
        assert!(fake.requests().is_empty());
        let unchanged = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        assert_eq!(unchanged.next_run_at, Some(now - 1));
    }

    /// A plugin-book JSON with only `fixture-task@1.0.0` installed in the
    /// given state, shaped exactly like `center::Book` (the center opens
    /// stores in `.mutate_with_writes` mode). `Book::new()` can never see an
    /// existing book through a plain `.mutate`, so the disabled install has
    /// to be written here.
    fn seed_plugin_book(
        tasks: &TaskStore,
        state: &str,
        disabled_version: super::super::center::VersionRecord,
    ) {
        let mut versions = serde_json::Map::new();
        versions.insert(
            "1.0.0".to_string(),
            serde_json::to_value(disabled_version).unwrap(),
        );
        let mut installs = serde_json::Map::new();
        installs.insert(
            "fixture-task".to_string(),
            serde_json::json!({
                "plugin_id": "fixture-task",
                "revision": 1,
                "state": state,
                "active_version": "1.0.0",
                "versions": versions,
            }),
        );
        let book = serde_json::json!({
            "schema": 1,
            "instance_id": "00000000-0000-4000-8000-000000000001",
            "sources": {},
            "snapshots": {},
            "previews": {},
            "installs": installs,
            "audit_seq": 0,
            "audit": [],
        });
        tasks
            .file_store()
            .mutate_with_writes::<serde_json::Value, _>("plugin_center:v1", move |_| {
                // The runnable filter must discover the existing (disabled)
                // installs through the same typed path the center uses.
                Ok((book.clone(), Vec::new()))
            })
            .unwrap();
    }

    /// Regression: the dispatch window used to be "oldest 20 due jobs, then
    /// drop unrunnable ones", so 20 due jobs whose plugin is not enabled
    /// starved every later runnable job forever. The runnable jobs must be
    /// listed (and therefore claimed) even when more than `LIST_DUE_LIMIT`
    /// older, unrunnable jobs are due.
    #[tokio::test]
    async fn scheduled_tick_lists_runnable_job_behind_unrunnable_backlog() {
        use crate::plugin_package::center::{
            ApprovalRecord, Category, PermissionSet, SignatureState, SourceSignatureFormat,
            VerificationState, VersionRecord,
        };

        let (_dir, tasks, plugin) = fixture();
        let runnable = create_job(&tasks, &plugin);
        let now = crate::clock::now_ms();

        // 20+ older due jobs whose plugin only exists as a Disabled install.
        let disabled_version = VersionRecord {
            version: "1.0.0".to_string(),
            package_kind: "wasm".to_string(),
            category: Category::ScheduledTask,
            source_id: "fixture-source".to_string(),
            source_revision: 1,
            snapshot_revision: 1,
            catalog_sha256: "c".repeat(64),
            archive_sha256: "d".repeat(64),
            archive_bytes: 1,
            module_sha256: "e".repeat(64),
            module_bytes: 1,
            signature_format: SourceSignatureFormat::DetachedZipSha256,
            signature_state: SignatureState::Unsigned,
            signature_detail: String::new(),
            verification_state: VerificationState::Unsigned,
            permissions: PermissionSet::default(),
            permissions_digest: "f".repeat(64),
            approval: ApprovalRecord {
                approved_by: "fixture".to_string(),
                approved_at_utc_ms: now,
                revision: 1,
                permissions_digest: "f".repeat(64),
                archive_sha256: "d".repeat(64),
                module_sha256: "e".repeat(64),
                signature_format: SourceSignatureFormat::DetachedZipSha256,
                signature_state: SignatureState::Unsigned,
                permission_change_confirmed: false,
                permission_change_from: None,
            },
            installed: true,
            installed_at_utc_ms: Some(now),
            last_activated_at_utc_ms: None,
        };
        seed_plugin_book(&tasks, "disabled", disabled_version);

        for index in 0..DUE_BACKLOG_JOBS {
            tasks
                .save_job(
                    &plugin,
                    JobUpsertInput {
                        id: Some(format!("starved-{index:02}")),
                        name: format!("排队任务 {index}"),
                        cron_expression: "0 9 * * *".to_string(),
                        timezone: "UTC".to_string(),
                        timeout_seconds: 15,
                        enabled: true,
                        values: BTreeMap::new(),
                        clear_secrets: Vec::new(),
                    },
                )
                .unwrap();
        }
        let jobs = tasks.list_jobs().unwrap();
        for job in &jobs {
            let next_run_at = if job.id == runnable.id {
                now - 1
            } else {
                now - 3_600_000
            };
            tasks
                .file_store()
                .mutate::<super::super::store::JobRecord, _>(
                    &format!("plugin_task_job:v1:{}", job.id),
                    move |existing| {
                        let mut record = existing.unwrap();
                        record.view.next_run_at = Some(next_run_at);
                        Ok(record)
                    },
                )
                .unwrap();
        }

        let due = tasks
            .list_due_jobs(now, |job| {
                !is_job_running(&job.id) && resolve_enabled_plugin(&tasks, &job.plugin_id).is_ok()
            })
            .unwrap();
        // Precondition: the 21 starved jobs really are due and their plugin
        // really fails to resolve — otherwise the starvation scenario is not
        // set up and the assertion below would pass vacuously.
        assert!(
            resolve_enabled_plugin(&tasks, "fixture-task").is_err(),
            "disabled fixture install must not resolve"
        );
        let all_due = tasks.list_due_jobs(now, |_| true).unwrap();
        assert_eq!(all_due.len(), DUE_BACKLOG_JOBS, "backlog is due");

        assert_eq!(due.len(), 1, "runnable job must not be crowded out");
        assert_eq!(due[0].id, runnable.id);

        let fake = Arc::new(FakeExecutor::new(TaskExecutionOutcome::default()));
        let launched = worker_tick(&tasks, as_executor(&fake), now).await.unwrap();
        assert_eq!(launched, 1, "runnable job behind the backlog must launch");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            fake.requests().len(),
            1,
            "exactly the runnable job is dispatched"
        );
    }
}
