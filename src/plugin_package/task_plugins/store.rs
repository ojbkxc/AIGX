//! FileStore-backed durable storage for scheduled task plugin jobs and runs.
//!
//! Key space (all JSON values in the shared `FileStore`, no schema change):
//! - `plugin_task_job:v1:<id>` → [`JobRecord`] (plain values, encrypted secrets,
//!   encrypted `ctx.storage` snapshot, schedule state and status summary);
//! - `plugin_task_run:v1:<job>:<run_id:020>` → [`TaskJobRun`] (bounded to the
//!   latest [`MAX_RUNS_PER_JOB`] records per job).
//!
//! Secret field values and the per-job `ctx.storage` map are encrypted with
//! the existing AES-256-GCM `enc1:` envelope (`crypto::secret::seal_secret`,
//! key file under the configured data directory). Decryption is strict: a
//! corrupt envelope refuses execution instead of treating secrets as absent.
//!
//! Every job record read-modify-write runs inside `FileStore::mutate`, so the
//! scheduler's next-run claim, manual edits and run completion cannot silently
//! overwrite each other's `storage_enc` or `next_run_at`.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::types::{
    next_run_ms, validate_cron, validate_timezone, ResolvedTaskPlugin, TaskJobRun, TaskJobView,
    TaskRefusal, INTERRUPTED_MESSAGE, MAX_OUTPUT_CHARS, MAX_RUNS_PER_JOB,
};
use crate::crypto::secret::{seal_secret, unseal_secret};
use crate::storage::FileStore;

const JOB_PREFIX: &str = "plugin_task_job:v1:";
const RUN_PREFIX: &str = "plugin_task_run:v1:";
const MAX_ERROR_CHARS: usize = 16_000;
/// Per-tick dispatch window. The due list is filtered to runnable jobs before
/// this cap, so a backlog of unrunnable jobs can never exhaust the window.
const LIST_DUE_LIMIT: usize = 20;

static RUN_SEQ: AtomicI64 = AtomicI64::new(0);

fn job_key(id: &str) -> String {
    format!("{JOB_PREFIX}{id}")
}

fn run_prefix(job_id: &str) -> String {
    format!("{RUN_PREFIX}{job_id}:")
}

fn run_key(job_id: &str, run_id: i64) -> String {
    format!("{RUN_PREFIX}{job_id}:{run_id:020}")
}

/// Generated ids are `job-<unix_ms>-<8 hex>`. Rejecting anything else keeps
/// arbitrary path input from becoming a KV key or a run-prefix boundary.
fn valid_job_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() <= 80
        && bytes.starts_with(b"job-")
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn next_run_id() -> i64 {
    let now = crate::clock::now_ms();
    loop {
        let previous = RUN_SEQ.load(Ordering::SeqCst);
        let candidate = now.max(previous + 1);
        if RUN_SEQ
            .compare_exchange(previous, candidate, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            return candidate;
        }
    }
}

fn rand_suffix() -> String {
    let mut buf = [0u8; 4];
    let _ = getrandom::getrandom(&mut buf);
    buf.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn encrypt_map<T: Serialize>(map: &T, data_dir: &Path) -> anyhow::Result<String> {
    let json = serde_json::to_vec(map).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
    if json == b"{}" {
        return Ok(String::new());
    }
    let text = String::from_utf8(json).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
    seal_secret(&text, data_dir).map_err(|_| anyhow::Error::from(TaskRefusal::Storage))
}

fn decrypt_map<T: DeserializeOwned + Default>(raw: &str, data_dir: &Path) -> anyhow::Result<T> {
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    let plain =
        unseal_secret(raw, data_dir).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))?;
    serde_json::from_str(&plain).map_err(|_| anyhow::Error::from(TaskRefusal::Corrupt))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct JobRecord {
    pub view: TaskJobView,
    #[serde(default)]
    pub secrets_enc: String,
    #[serde(default)]
    pub storage_enc: String,
}

fn record_with_saved_secrets(mut record: JobRecord, data_dir: &Path) -> JobRecord {
    record.view.saved_secrets =
        decrypt_map::<BTreeMap<String, String>>(&record.secrets_enc, data_dir)
            .map(|map| {
                map.into_iter()
                    .filter(|(_, value)| !value.is_empty())
                    .map(|(key, _)| (key, true))
                    .collect()
            })
            .unwrap_or_default();
    record
}

/// Plain (non-secret) job form values plus secret updates.
pub(crate) struct JobUpsertInput {
    pub id: Option<String>,
    pub name: String,
    pub cron_expression: String,
    pub timezone: String,
    pub timeout_seconds: i64,
    pub enabled: bool,
    pub values: BTreeMap<String, Value>,
    pub clear_secrets: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct TaskStore {
    store: Arc<FileStore>,
    data_dir: PathBuf,
}

impl TaskStore {
    pub(crate) fn new(store: Arc<FileStore>, data_dir: PathBuf) -> Self {
        Self { store, data_dir }
    }

    pub(crate) fn file_store(&self) -> &Arc<FileStore> {
        &self.store
    }

    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub(crate) fn get_job_record(&self, id: &str) -> anyhow::Result<Option<JobRecord>> {
        if !valid_job_id(id) {
            return Ok(None);
        }
        let record = self
            .store
            .get::<JobRecord>(&job_key(id))
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        Ok(record.map(|record| record_with_saved_secrets(record, &self.data_dir)))
    }

    pub(crate) fn decrypt_job_secrets(
        &self,
        record: &JobRecord,
    ) -> anyhow::Result<BTreeMap<String, String>> {
        decrypt_map(&record.secrets_enc, &self.data_dir)
    }

    pub(crate) fn decrypt_job_storage(
        &self,
        record: &JobRecord,
    ) -> anyhow::Result<BTreeMap<String, String>> {
        decrypt_map(&record.storage_enc, &self.data_dir)
    }

    pub(crate) fn list_jobs(&self) -> anyhow::Result<Vec<TaskJobView>> {
        let keys = self
            .store
            .list(JOB_PREFIX)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        let mut jobs = Vec::with_capacity(keys.len());
        for key in keys {
            let record = self
                .store
                .get::<JobRecord>(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?
                .ok_or_else(|| anyhow::Error::from(TaskRefusal::Corrupt))?;
            jobs.push(record_with_saved_secrets(record, &self.data_dir).view);
        }
        jobs.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(jobs)
    }

    pub(crate) fn save_job(
        &self,
        plugin: &ResolvedTaskPlugin,
        input: JobUpsertInput,
    ) -> anyhow::Result<TaskJobView> {
        let name: String = input.name.trim().chars().take(100).collect();
        if name.is_empty() {
            return Err(TaskRefusal::Input("任务名称不能为空".to_string()).into());
        }
        let cron = validate_cron(&input.cron_expression)?;
        let timezone = validate_timezone(&input.timezone)?;
        if !(1..=300).contains(&input.timeout_seconds) {
            return Err(TaskRefusal::Input("超时时间必须在 1–300 秒之间".to_string()).into());
        }
        let now = crate::clock::now_ms();
        let plugin_id_for = plugin.view.id.clone();
        let secret_keys: HashSet<String> = plugin
            .view
            .secret_keys()
            .into_iter()
            .map(str::to_string)
            .collect();
        let is_update = input
            .id
            .as_deref()
            .map(str::trim)
            .is_some_and(|id| !id.is_empty());
        let job_id = match input.id.as_deref().map(str::trim) {
            Some(id) if !id.is_empty() => {
                if !valid_job_id(id) {
                    return Err(TaskRefusal::Input("任务标识无效".to_string()).into());
                }
                id.to_string()
            }
            _ => format!("job-{now}-{}", rand_suffix()),
        };
        let next_run = if input.enabled {
            Some(next_run_ms(&cron, &timezone, now)?)
        } else {
            None
        };
        let data_dir = self.data_dir.clone();
        let values = input.values;
        let clear_secrets = input.clear_secrets;
        let timeout_seconds = input.timeout_seconds;
        let enabled = input.enabled;
        let name_for = name;
        let cron_for = cron;
        let timezone_for = timezone;
        let key = job_key(&job_id);
        let record = self.store.mutate::<JobRecord, _>(&key, move |existing| {
            if is_update && existing.is_none() {
                return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
            }
            if existing
                .as_ref()
                .is_some_and(|previous| previous.view.plugin_id != plugin_id_for)
            {
                return Err(
                    TaskRefusal::Input("不能更换任务所属的定时任务插件".to_string()).into(),
                );
            }
            let mut secrets: BTreeMap<String, String> = match &existing {
                Some(previous) => decrypt_map(&previous.secrets_enc, &data_dir)?,
                None => BTreeMap::new(),
            };
            for clear in &clear_secrets {
                secrets.remove(clear);
            }
            let mut plain = BTreeMap::new();
            for (field, value) in values {
                if !secret_keys.contains(&field) {
                    plain.insert(field, value);
                    continue;
                }
                let Some(text) = value.as_str().filter(|text| !text.is_empty()) else {
                    continue;
                };
                secrets.insert(field, text.to_string());
            }
            let secrets_enc = encrypt_map(&secrets, &data_dir)?;
            let saved_secrets = secrets
                .iter()
                .filter(|(_, value)| !value.is_empty())
                .map(|(field, _)| (field.clone(), true))
                .collect();
            let previous = existing.as_ref();
            let created_at = previous.map(|rec| rec.view.created_at).unwrap_or(now);
            let storage_enc = previous
                .map(|rec| rec.storage_enc.clone())
                .unwrap_or_default();
            let status_summary = previous
                .map(|rec| rec.view.status_summary.clone())
                .unwrap_or_default();
            let last_run_at = previous.and_then(|rec| rec.view.last_run_at);
            let last_status = previous.and_then(|rec| rec.view.last_status.clone());
            let last_duration_ms = previous.and_then(|rec| rec.view.last_duration_ms);
            let last_error = previous.and_then(|rec| rec.view.last_error.clone());
            let last_failure_code = previous.and_then(|rec| rec.view.last_failure_code.clone());
            let proxy_id = previous
                .map(|rec| rec.view.proxy_id.clone())
                .unwrap_or_default();
            Ok(JobRecord {
                view: TaskJobView {
                    id: job_id.clone(),
                    plugin_id: plugin_id_for,
                    name: name_for,
                    cron_expression: cron_for,
                    timezone: timezone_for,
                    timeout_seconds,
                    enabled,
                    proxy_id,
                    values: plain,
                    saved_secrets,
                    status_summary,
                    next_run_at: next_run,
                    last_run_at,
                    last_status,
                    last_duration_ms,
                    last_error,
                    last_failure_code,
                    created_at,
                    updated_at: now,
                },
                secrets_enc,
                storage_enc,
            })
        })?;
        Ok(record_with_saved_secrets(record, &self.data_dir).view)
    }

    pub(crate) fn patch_job_inline(
        &self,
        id: &str,
        enabled: Option<bool>,
    ) -> anyhow::Result<TaskJobView> {
        if !valid_job_id(id) {
            return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
        }
        let now = crate::clock::now_ms();
        let key = job_key(id);
        let record = self.store.mutate::<JobRecord, _>(&key, move |existing| {
            let mut record = existing.ok_or_else(|| {
                anyhow::Error::from(TaskRefusal::NotFound("定时任务不存在".to_string()))
            })?;
            let next_enabled = enabled.unwrap_or(record.view.enabled);
            let next_run = if next_enabled {
                Some(next_run_ms(
                    &record.view.cron_expression,
                    &record.view.timezone,
                    now,
                )?)
            } else {
                None
            };
            record.view.enabled = next_enabled;
            record.view.next_run_at = next_run;
            record.view.updated_at = now;
            Ok(record)
        })?;
        Ok(record_with_saved_secrets(record, &self.data_dir).view)
    }

    pub(crate) fn delete_job(&self, id: &str) -> anyhow::Result<()> {
        if !valid_job_id(id) {
            return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
        }
        let key = job_key(id);
        let existing = self
            .store
            .get::<JobRecord>(&key)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        if existing.is_none() {
            return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
        }
        self.store
            .delete(&key)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        self.delete_run_keys(id)
    }

    fn delete_run_keys(&self, job_id: &str) -> anyhow::Result<()> {
        let prefix = run_prefix(job_id);
        let keys = self
            .store
            .list(&prefix)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        for key in keys {
            self.store
                .delete(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        }
        Ok(())
    }

    /// Delete finished run history while keeping every in-flight `running`
    /// record: clearing history must never erase the record of a run that is
    /// still executing (its result and actual start time are written later by
    /// `mark_run_finished`). Returns the number of deleted runs.
    fn delete_finished_run_keys(&self, job_id: &str) -> anyhow::Result<usize> {
        let prefix = run_prefix(job_id);
        let keys = self
            .store
            .list(&prefix)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        let mut deleted = 0usize;
        for key in keys {
            let run = self
                .store
                .get::<TaskJobRun>(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
            // Missing entries are safe to drop; running entries are preserved.
            if run.as_ref().is_some_and(|run| run.status == "running") {
                continue;
            }
            self.store
                .delete(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
            deleted += 1;
        }
        Ok(deleted)
    }

    pub(crate) fn duplicate_job(&self, id: &str) -> anyhow::Result<TaskJobView> {
        let record = self
            .get_job_record(id)?
            .ok_or_else(|| TaskRefusal::NotFound("定时任务不存在".to_string()))?;
        let base: String = record.view.name.chars().take(95).collect();
        let name: String = format!("{base} (副本)").chars().take(100).collect();
        let now = crate::clock::now_ms();
        let job_id = format!("job-{now}-{}", rand_suffix());
        let duplicate = JobRecord {
            view: TaskJobView {
                id: job_id.clone(),
                plugin_id: record.view.plugin_id,
                name,
                cron_expression: record.view.cron_expression,
                timezone: record.view.timezone,
                timeout_seconds: record.view.timeout_seconds,
                enabled: false,
                proxy_id: String::new(),
                values: record.view.values,
                saved_secrets: BTreeMap::new(),
                status_summary: BTreeMap::new(),
                next_run_at: None,
                last_run_at: None,
                last_status: None,
                last_duration_ms: None,
                last_error: None,
                last_failure_code: None,
                created_at: now,
                updated_at: now,
            },
            secrets_enc: String::new(),
            storage_enc: String::new(),
        };
        self.store
            .put(&job_key(&job_id), &duplicate)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        Ok(duplicate.view)
    }

    /// Clear finished run history for a job. In-flight `running` runs are kept
    /// so their result is still recorded; the return value is the number of
    /// finished runs removed.
    pub(crate) fn clear_runs(&self, job_id: &str) -> anyhow::Result<usize> {
        if self.get_job_record(job_id)?.is_none() {
            return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
        }
        self.delete_finished_run_keys(job_id)
    }

    pub(crate) fn mark_run_started(
        &self,
        job_id: &str,
        trigger_type: &str,
        trigger_label: &str,
    ) -> anyhow::Result<i64> {
        if self.get_job_record(job_id)?.is_none() {
            return Err(TaskRefusal::NotFound("定时任务不存在".to_string()).into());
        }
        let now = crate::clock::now_ms();
        let run_id = next_run_id();
        let run = TaskJobRun {
            id: run_id,
            job_id: job_id.to_string(),
            trigger_type: trigger_type.to_string(),
            trigger_label: trigger_label.to_string(),
            status: "running".to_string(),
            started_at: now,
            finished_at: None,
            duration_ms: None,
            output: String::new(),
            error: None,
            failure_code: None,
        };
        self.store
            .put(&run_key(job_id, run_id), &run)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        if trigger_type != "action" {
            let key = job_key(job_id);
            let updated = self.store.mutate::<JobRecord, _>(&key, move |existing| {
                let mut record = existing.ok_or_else(|| {
                    anyhow::Error::from(TaskRefusal::NotFound("定时任务不存在".to_string()))
                })?;
                record.view.last_run_at = Some(now);
                record.view.last_status = Some("running".to_string());
                record.view.last_duration_ms = None;
                record.view.last_error = None;
                record.view.updated_at = now;
                Ok(record)
            });
            if let Err(error) = updated {
                let _ = self.store.delete(&run_key(job_id, run_id));
                return Err(error);
            }
        }
        Ok(run_id)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn mark_run_finished(
        &self,
        job_id: &str,
        run_id: i64,
        trigger_type: &str,
        status: &str,
        duration_ms: i64,
        output: &str,
        error: Option<&str>,
        failure_code: Option<&str>,
        status_patch: Option<&BTreeMap<String, String>>,
        new_storage: Option<&BTreeMap<String, String>>,
    ) -> anyhow::Result<()> {
        let now = crate::clock::now_ms();
        let truncated_output: String = output.chars().take(MAX_OUTPUT_CHARS).collect();
        let truncated_error: Option<String> =
            error.map(|text| text.chars().take(MAX_ERROR_CHARS).collect());
        let key = run_key(job_id, run_id);
        let mut run = self
            .store
            .get::<TaskJobRun>(&key)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?
            .unwrap_or(TaskJobRun {
                id: run_id,
                job_id: job_id.to_string(),
                trigger_type: trigger_type.to_string(),
                trigger_label: String::new(),
                status: "running".to_string(),
                started_at: now,
                finished_at: None,
                duration_ms: None,
                output: String::new(),
                error: None,
                failure_code: None,
            });
        run.status = status.to_string();
        run.finished_at = Some(now);
        run.duration_ms = Some(duration_ms);
        run.output = truncated_output;
        run.error = truncated_error.clone();
        run.failure_code = failure_code.map(str::to_string);
        self.store
            .put(&key, &run)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;

        let job_key_string = job_key(job_id);
        let data_dir = self.data_dir.clone();
        let trigger = trigger_type.to_string();
        let status_owned = status.to_string();
        let error_for_job = truncated_error;
        let patch = status_patch.cloned();
        let storage = new_storage.cloned();
        let updated = self
            .store
            .mutate::<JobRecord, _>(&job_key_string, move |existing| {
                let mut record = existing.ok_or_else(|| {
                    anyhow::Error::from(TaskRefusal::NotFound("定时任务不存在".to_string()))
                })?;
                if trigger != "action" {
                    record.view.last_status = Some(status_owned);
                    record.view.last_duration_ms = Some(duration_ms);
                    record.view.last_error = error_for_job;
                }
                if let Some(patch) = &patch {
                    for (field, value) in patch {
                        record
                            .view
                            .status_summary
                            .insert(field.clone(), value.clone());
                    }
                }
                if let Some(map) = &storage {
                    record.storage_enc = encrypt_map(map, &data_dir)?;
                }
                record.view.updated_at = now;
                Ok(record)
            });
        if let Err(error) = updated {
            if matches!(
                error.downcast_ref::<TaskRefusal>(),
                Some(TaskRefusal::NotFound(_))
            ) {
                // The job was stopped and deleted while this run was in
                // flight. The run record above is still durably written, so
                // the result was persisted; only the parent job update (and
                // its history pruning) no longer applies. Callers must not
                // treat this as a persistence failure.
                return Ok(());
            }
            return Err(error);
        }
        self.prune_runs(job_id);
        Ok(())
    }

    fn prune_runs(&self, job_id: &str) {
        let prefix = run_prefix(job_id);
        let Ok(keep) = self.store.list_latest_keys(&prefix, MAX_RUNS_PER_JOB) else {
            return;
        };
        let keep: HashSet<String> = keep.into_iter().collect();
        let Ok(keys) = self.store.list(&prefix) else {
            return;
        };
        for key in keys {
            if !keep.contains(&key) {
                let _ = self.store.delete(&key);
            }
        }
    }

    pub(crate) fn list_runs(&self, job_id: &str, limit: i64) -> anyhow::Result<Vec<TaskJobRun>> {
        if !valid_job_id(job_id) {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 100) as usize;
        let prefix = run_prefix(job_id);
        let keys = self
            .store
            .list_latest_keys(&prefix, limit)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        let mut runs = Vec::with_capacity(keys.len());
        for key in keys {
            let run = self
                .store
                .get::<TaskJobRun>(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
            if let Some(run) = run {
                runs.push(run);
            }
        }
        runs.sort_by_key(|run| std::cmp::Reverse(run.id));
        Ok(runs)
    }

    /// Due jobs whose plugin passes `runnable`, oldest `next_run_at` first,
    /// capped at [`LIST_DUE_LIMIT`].
    ///
    /// The runnable filter must be applied *before* the cap: otherwise a batch
    /// of oldest jobs whose plugin is disabled/unapproved would fill the window
    /// every tick and starve every later, runnable job forever. The scheduler
    /// re-checks runnability right before claiming so a concurrent disable
    /// between listing and claiming cannot run a job (queue starvation fix).
    pub(crate) fn list_due_jobs(
        &self,
        now_ms: i64,
        runnable: impl Fn(&TaskJobView) -> bool,
    ) -> anyhow::Result<Vec<TaskJobView>> {
        let mut due: Vec<TaskJobView> = self
            .list_jobs()?
            .into_iter()
            .filter(|job| job.enabled && job.next_run_at.is_some_and(|at| at <= now_ms))
            .filter(|job| runnable(job))
            .collect();
        due.sort_by_key(|job| job.next_run_at);
        due.truncate(LIST_DUE_LIMIT);
        Ok(due)
    }

    /// Atomically claim a due job and advance its next run from `now_ms`
    /// before the caller spawns execution. Returns `None` when the job is
    /// missing, disabled, not due, or already claimed.
    pub(crate) fn claim_due_job(
        &self,
        job_id: &str,
        now_ms: i64,
    ) -> anyhow::Result<Option<JobRecord>> {
        if !valid_job_id(job_id) {
            return Ok(None);
        }
        let key = job_key(job_id);
        let result = self.store.mutate::<JobRecord, _>(&key, move |existing| {
            let mut record = existing.ok_or_else(|| {
                anyhow::Error::from(TaskRefusal::NotFound("定时任务不存在".to_string()))
            })?;
            if !record.view.enabled || record.view.next_run_at.is_none_or(|due| due > now_ms) {
                return Err(TaskRefusal::Conflict("任务当前未到期或已停用".to_string()).into());
            }
            let next = next_run_ms(&record.view.cron_expression, &record.view.timezone, now_ms)?;
            record.view.next_run_at = Some(next);
            record.view.updated_at = now_ms;
            Ok(record)
        });
        match result {
            Ok(record) => Ok(Some(record_with_saved_secrets(record, &self.data_dir))),
            Err(error)
                if matches!(
                    error.downcast_ref::<TaskRefusal>(),
                    Some(TaskRefusal::NotFound(_) | TaskRefusal::Conflict(_))
                ) =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// Startup recovery: interrupted runs and jobs become `uncertain` (never
    /// auto-retried and never reported as success) and enabled jobs get a fresh
    /// next run strictly after `now_ms`.
    pub(crate) fn recover_on_startup(&self, now_ms: i64) -> anyhow::Result<()> {
        let keys = self
            .store
            .list(RUN_PREFIX)
            .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        for key in keys {
            let run = self
                .store
                .get::<TaskJobRun>(&key)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
            let Some(mut run) = run else {
                continue;
            };
            if run.status != "running" {
                continue;
            }
            run.status = "uncertain".to_string();
            run.finished_at = Some(now_ms);
            if run.error.is_none() {
                run.error = Some(INTERRUPTED_MESSAGE.to_string());
            }
            self.store
                .put(&key, &run)
                .map_err(|_| anyhow::Error::from(TaskRefusal::Storage))?;
        }
        let jobs = self.list_jobs()?;
        for job in jobs {
            let key = job_key(&job.id);
            let updated = self.store.mutate::<JobRecord, _>(&key, move |existing| {
                let mut record = existing.ok_or_else(|| {
                    anyhow::Error::from(TaskRefusal::NotFound("定时任务不存在".to_string()))
                })?;
                let mut dirty = false;
                if record.view.last_status.as_deref() == Some("running") {
                    record.view.last_status = Some("uncertain".to_string());
                    if record.view.last_error.is_none() {
                        record.view.last_error = Some(INTERRUPTED_MESSAGE.to_string());
                    }
                    dirty = true;
                }
                if record.view.enabled {
                    if let Ok(next) =
                        next_run_ms(&record.view.cron_expression, &record.view.timezone, now_ms)
                    {
                        if record.view.next_run_at != Some(next) {
                            record.view.next_run_at = Some(next);
                            dirty = true;
                        }
                    }
                } else if record.view.next_run_at.is_some() {
                    record.view.next_run_at = None;
                    dirty = true;
                }
                if dirty {
                    record.view.updated_at = now_ms;
                }
                Ok(record)
            });
            match updated {
                Ok(_) => {}
                Err(error)
                    if matches!(
                        error.downcast_ref::<TaskRefusal>(),
                        Some(TaskRefusal::NotFound(_))
                    ) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;
    use crate::plugin_package::task_plugins::types::TaskPluginView;

    const SCRIPT: &str = r#"/* @agent2api-task-plugin
{"id":"fixture-task","name":"Fixture","version":"1.0.0","defaultCron":"0 9 * * *","defaultTimezone":"UTC","defaultTimeout":30,
 "permissions":{"domains":[],"notify":false,"captcha":false},
 "fields":[{"key":"account","label":"账号","type":"text"},{"key":"pass","label":"密码","type":"password"}],
 "actions":[],"statusFields":[{"key":"last","label":"最近"}]}
*/
export async function onSchedule(ctx) { return null; }
"#;

    fn fixture() -> (tempfile::TempDir, TaskStore, ResolvedTaskPlugin) {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        let tasks = TaskStore::new(store, dir.path().to_path_buf());
        let view = TaskPluginView::parse_script(SCRIPT).unwrap();
        let plugin = ResolvedTaskPlugin {
            view,
            version: "1.0.0".to_string(),
            archive_sha256: "a".repeat(64),
            module_sha256: "b".repeat(64),
            runtime_ready: true,
        };
        (dir, tasks, plugin)
    }

    fn create_job(
        tasks: &TaskStore,
        plugin: &ResolvedTaskPlugin,
        enabled: bool,
        values: BTreeMap<String, Value>,
    ) -> TaskJobView {
        tasks
            .save_job(
                plugin,
                JobUpsertInput {
                    id: None,
                    name: "每日任务".to_string(),
                    cron_expression: "* * * * *".to_string(),
                    timezone: "UTC".to_string(),
                    timeout_seconds: 10,
                    enabled,
                    values,
                    clear_secrets: Vec::new(),
                },
            )
            .unwrap()
    }

    #[test]
    fn secrets_are_encrypted_and_never_appear_in_plain_values() {
        let (_dir, tasks, plugin) = fixture();
        let mut values = BTreeMap::new();
        values.insert("account".to_string(), Value::String("alice".to_string()));
        values.insert(
            "pass".to_string(),
            Value::String("s3cret-value".to_string()),
        );
        let job = create_job(&tasks, &plugin, true, values);
        assert_eq!(
            job.values.get("account"),
            Some(&Value::String("alice".to_string()))
        );
        assert!(!job.values.contains_key("pass"));
        assert_eq!(job.saved_secrets.get("pass"), Some(&true));
        assert!(job.next_run_at.is_some());
        let raw = tasks
            .store
            .get::<JobRecord>(&job_key(&job.id))
            .unwrap()
            .unwrap();
        assert!(raw.secrets_enc.starts_with("enc1:"));
        assert!(!serde_json::to_string(&raw)
            .unwrap()
            .contains("s3cret-value"));
        assert_eq!(
            tasks.decrypt_job_secrets(&raw).unwrap().get("pass"),
            Some(&"s3cret-value".to_string())
        );

        // Empty secret on update preserves the stored value; clear removes it.
        let mut update = BTreeMap::new();
        update.insert("pass".to_string(), Value::String(String::new()));
        let preserved = tasks
            .save_job(
                &plugin,
                JobUpsertInput {
                    id: Some(job.id.clone()),
                    name: "改名".to_string(),
                    cron_expression: "0 9 * * *".to_string(),
                    timezone: "UTC".to_string(),
                    timeout_seconds: 20,
                    enabled: false,
                    values: update,
                    clear_secrets: Vec::new(),
                },
            )
            .unwrap();
        assert_eq!(preserved.saved_secrets.get("pass"), Some(&true));
        assert_eq!(preserved.timeout_seconds, 20);
        assert!(preserved.next_run_at.is_none());
        let cleared = tasks
            .save_job(
                &plugin,
                JobUpsertInput {
                    id: Some(job.id.clone()),
                    name: "改名".to_string(),
                    cron_expression: "0 9 * * *".to_string(),
                    timezone: "UTC".to_string(),
                    timeout_seconds: 20,
                    enabled: false,
                    values: BTreeMap::new(),
                    clear_secrets: vec!["pass".to_string()],
                },
            )
            .unwrap();
        assert!(!cleared.saved_secrets.contains_key("pass"));
    }

    #[test]
    fn claim_due_job_advances_next_run_once() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        let now = crate::clock::now_ms();
        assert!(tasks.claim_due_job(&job.id, now).unwrap().is_none());
        tasks
            .store
            .mutate::<JobRecord, _>(&job_key(&job.id), move |existing| {
                let mut record = existing.unwrap();
                record.view.next_run_at = Some(now - 1);
                Ok(record)
            })
            .unwrap();
        let claimed = tasks.claim_due_job(&job.id, now).unwrap().unwrap();
        assert!(claimed.view.next_run_at.unwrap() > now);
        assert!(tasks.claim_due_job(&job.id, now).unwrap().is_none());

        let disabled = create_job(&tasks, &plugin, false, BTreeMap::new());
        tasks
            .store
            .mutate::<JobRecord, _>(&job_key(&disabled.id), move |existing| {
                let mut record = existing.unwrap();
                record.view.next_run_at = Some(now - 1);
                Ok(record)
            })
            .unwrap();
        assert!(tasks.claim_due_job(&disabled.id, now).unwrap().is_none());
    }

    #[test]
    fn run_lifecycle_merges_status_storage_and_prunes_history() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        let run_id = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();
        let mut patch = BTreeMap::new();
        patch.insert("last".to_string(), "value".to_string());
        let mut storage = BTreeMap::new();
        storage.insert("token".to_string(), "stored-session".to_string());
        tasks
            .mark_run_finished(
                &job.id,
                run_id,
                "manual",
                "success",
                12,
                "[log] x",
                None,
                None,
                Some(&patch),
                Some(&storage),
            )
            .unwrap();
        let updated = tasks.get_job_record(&job.id).unwrap().unwrap();
        assert_eq!(updated.view.last_status.as_deref(), Some("success"));
        assert_eq!(updated.view.last_duration_ms, Some(12));
        assert_eq!(
            updated.view.status_summary.get("last"),
            Some(&"value".to_string())
        );
        assert_eq!(tasks.decrypt_job_storage(&updated).unwrap(), storage);
        assert!(!serde_json::to_string(&updated)
            .unwrap()
            .contains("stored-session"));
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "success");
        assert_eq!(runs[0].output, "[log] x");

        for index in 0..(MAX_RUNS_PER_JOB + 5) {
            let id = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();
            tasks
                .mark_run_finished(
                    &job.id,
                    id,
                    "manual",
                    "success",
                    index as i64,
                    "",
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap();
        }
        let kept = tasks.list_runs(&job.id, 100).unwrap();
        assert_eq!(kept.len(), MAX_RUNS_PER_JOB);
        assert!(kept.windows(2).all(|pair| pair[0].id > pair[1].id));
    }

    #[test]
    fn finishing_a_run_after_its_job_was_deleted_still_persists_the_result() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        let run_id = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();
        // Deleting the job while the run is still marked `running` (the
        // scheduler stops the script first, then deletes the job record).
        tasks.delete_job(&job.id).unwrap();
        // The late finish writes the run record; the vanished job must not
        // turn that into a persistence error.
        tasks
            .mark_run_finished(
                &job.id,
                run_id,
                "manual",
                "cancelled",
                3,
                "partial",
                None,
                None,
                None,
                None,
            )
            .expect("result is persisted even though the parent job is gone");
        let run = tasks
            .store
            .get::<TaskJobRun>(&run_key(&job.id, run_id))
            .unwrap()
            .expect("run record kept");
        assert_eq!(run.status, "cancelled");
        assert_eq!(run.output, "partial");
        assert_eq!(run.trigger_type, "manual");
    }

    #[test]
    fn clear_runs_keeps_in_flight_running_record() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        // One finished run and one still-executing run.
        let finished = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();
        tasks
            .mark_run_finished(
                &job.id, finished, "manual", "success", 5, "", None, None, None, None,
            )
            .unwrap();
        let running = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();

        let removed = tasks.clear_runs(&job.id).unwrap();
        assert_eq!(removed, 1, "only the finished run is cleared");
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs.len(), 1, "in-flight run must survive history clear");
        assert_eq!(runs[0].id, running);
        assert_eq!(runs[0].status, "running");
        assert_eq!(runs[0].trigger_type, "manual");
        assert!(runs[0].started_at > 0, "actual start time kept");
        assert!(runs.iter().all(|run| run.id != finished));

        // Finishing after the clear still records the result on the kept run.
        tasks
            .mark_run_finished(
                &job.id, running, "manual", "success", 7, "ok", None, None, None, None,
            )
            .unwrap();
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "success");
        assert_eq!(runs[0].output, "ok");

        assert!(tasks.clear_runs("job-missing").is_err());
    }

    #[test]
    fn action_runs_do_not_overwrite_last_run_fields() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        let id = tasks.mark_run_started(&job.id, "manual", "手动").unwrap();
        tasks
            .mark_run_finished(
                &job.id, id, "manual", "success", 5, "", None, None, None, None,
            )
            .unwrap();
        let before = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        let action_run = tasks
            .mark_run_started(&job.id, "action", "按钮 · echo")
            .unwrap();
        tasks
            .mark_run_finished(
                &job.id,
                action_run,
                "action",
                "failed",
                7,
                "",
                Some("boom"),
                Some("task_failed"),
                None,
                None,
            )
            .unwrap();
        let after = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        assert_eq!(after.last_run_at, before.last_run_at);
        assert_eq!(after.last_status, before.last_status);
        assert_eq!(after.last_duration_ms, before.last_duration_ms);
        assert_eq!(after.last_error, before.last_error);
        let runs = tasks.list_runs(&job.id, 10).unwrap();
        assert_eq!(runs[0].trigger_type, "action");
        assert_eq!(runs[0].failure_code.as_deref(), Some("task_failed"));
    }

    #[test]
    fn startup_recovery_marks_interrupted_work_uncertain() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        let run_id = tasks.mark_run_started(&job.id, "schedule", "定时").unwrap();
        let later = crate::clock::now_ms() + 60_000;
        tasks.recover_on_startup(later).unwrap();
        let mut runs = tasks.list_runs(&job.id, 10).unwrap();
        let run = runs.remove(0);
        assert_eq!(run.id, run_id);
        assert_eq!(run.status, "uncertain");
        assert_eq!(run.finished_at, Some(later));
        assert!(run.error.unwrap_or_default().contains("服务重启"));
        let recovered = tasks.get_job_record(&job.id).unwrap().unwrap().view;
        assert_eq!(recovered.last_status.as_deref(), Some("uncertain"));
        assert!(recovered.next_run_at.unwrap() > later);
    }

    #[test]
    fn duplicate_and_delete_keep_secrets_out_and_clean_runs() {
        let (_dir, tasks, plugin) = fixture();
        let mut values = BTreeMap::new();
        values.insert("account".to_string(), Value::String("alice".to_string()));
        values.insert("pass".to_string(), Value::String("s3cret".to_string()));
        let job = create_job(&tasks, &plugin, true, values);
        let duplicate = tasks.duplicate_job(&job.id).unwrap();
        assert!(duplicate.name.ends_with(" (副本)"));
        assert!(!duplicate.enabled);
        assert!(duplicate.saved_secrets.is_empty());
        assert_eq!(
            duplicate.values.get("account"),
            Some(&Value::String("alice".to_string()))
        );
        assert!(tasks.get_job_record(&job.id).unwrap().is_some());
        tasks.delete_job(&job.id).unwrap();
        assert!(tasks.get_job_record(&job.id).unwrap().is_none());
        assert!(tasks.delete_job(&job.id).is_err());
    }

    #[test]
    fn corrupt_encrypted_maps_fail_closed() {
        let (_dir, tasks, plugin) = fixture();
        let job = create_job(&tasks, &plugin, true, BTreeMap::new());
        tasks
            .store
            .mutate::<JobRecord, _>(&job_key(&job.id), |existing| {
                let mut record = existing.unwrap();
                record.secrets_enc = "enc1:AAAA".to_string();
                Ok(record)
            })
            .unwrap();
        let raw = tasks.get_job_record(&job.id).unwrap().unwrap();
        assert!(tasks.decrypt_job_secrets(&raw).is_err());
        assert!(raw.view.saved_secrets.is_empty());
    }
}
