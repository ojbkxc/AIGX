//! 定时任务插件、任务实例与运行记录的持久化与加密读写。
//!
//! AIGX 的默认持久化层是 `FileStore`（rusqlite KV / JSON / PostgreSQL 三后端统一
//! 接口），而非上游的独立 SQLite 表。本模块以 KV 键空间镜像 `db/schema_task_plugins.sql`
//! 的三张表：
//!   - `task_plugin:<id>`            → [`TaskPlugin`]（对应 `task_plugins` 表）
//!   - `task_job:<id>`               → [`JobRecord`]（对应 `task_jobs` 表，含加密列）
//!   - `task_job_run:<job>:<run_id>` → [`TaskJobRun`]（对应 `task_job_runs` 表）
//!
//! 敏感字段（任务实例的 secret 表单值、`ctx.storage` 登录态）用 AES-256-GCM
//! （`account_session::secret` 的 `enc1:` 信封）加密后落库；运行记录只保留最近
//! `MAX_RUNS_PER_JOB` 条，输出截断到 `MAX_OUTPUT_CHARS`。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;

use super::cron_schedule::{next_run_ms, validate_cron, validate_timezone};
use super::types::{validate_and_normalize_plugin, TaskJobRun, TaskJobView, TaskPlugin};
use crate::account_session::secret;
use crate::storage::FileStore;

pub const MAX_RUNS_PER_JOB: usize = 50;
pub const MAX_OUTPUT_CHARS: usize = 100_000;

const PLUGIN_PREFIX: &str = "task_plugin:";
const JOB_PREFIX: &str = "task_job:";
const RUN_PREFIX: &str = "task_job_run:";

static DB: OnceLock<Option<Arc<FileStore>>> = OnceLock::new();
static NOTIFY: OnceLock<Option<Arc<crate::notify::NotifyService>>> = OnceLock::new();

/// 串行化 `task_job:` 记录的读-改-写。
///
/// FileStore 没有 CAS/事务，调度线程（`update_next_run`）与执行线程
/// （`mark_run_finished`）、以及用户手动改任务（`patch_job_inline` 等）会对同一条
/// job 记录做 `get → 改字段 → put` 全量覆盖，后写者会悄悄回退先写者的
/// `storage_enc`（登录态）与 `next_run_at`（导致重复或漏跑）。这里用一把进程级
/// 锁把整段临界区串起来。
///
/// 用 `std::sync::Mutex` 而非 tokio 版本：所有持锁函数都是同步函数，锁内没有
/// `.await`，且临界区只做几次本地 KV 读写（微秒级），不会长时间占用 async 线程。
static JOB_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// 获取 job 写锁；锁中毒时恢复内层数据继续用（持锁代码不会 panic 到留下脏状态）。
fn lock_jobs() -> std::sync::MutexGuard<'static, ()> {
    JOB_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// 进程内单调递增的运行记录 id（毫秒时间戳 + 自增去重）。
static RUN_SEQ: AtomicI64 = AtomicI64::new(0);

pub fn install(db: Option<Arc<FileStore>>) {
    let _ = DB.set(db);
}

/// 注入系统通知服务（供沙箱 `ctx.notify.send` 使用）。
pub fn install_notify(service: Option<Arc<crate::notify::NotifyService>>) {
    let _ = NOTIFY.set(service);
}

/// 沙箱取用的通知服务句柄。
pub fn notify_service() -> Option<Arc<crate::notify::NotifyService>> {
    NOTIFY.get().and_then(|slot| slot.clone())
}

fn database() -> Result<&'static Arc<FileStore>, String> {
    DB.get()
        .and_then(Option::as_ref)
        .ok_or_else(|| "定时任务存储尚未初始化".to_string())
}

fn plugin_key(id: &str) -> String {
    format!("{PLUGIN_PREFIX}{id}")
}
fn job_key(id: &str) -> String {
    format!("{JOB_PREFIX}{id}")
}
fn run_key(job_id: &str, run_id: i64) -> String {
    format!("{RUN_PREFIX}{job_id}:{run_id:020}")
}

fn encrypt_map<T: serde::Serialize>(map: &T) -> Result<String, String> {
    let json = serde_json::to_vec(map).map_err(|error| format!("编码加密数据失败：{error}"))?;
    if json == b"{}" {
        return Ok(String::new());
    }
    let text =
        String::from_utf8(json).map_err(|error| format!("加密数据不是合法 UTF-8：{error}"))?;
    secret::seal_secret(&text, &secret::data_dir())
}

fn decrypt_map<T: serde::de::DeserializeOwned + Default>(raw: &str) -> Result<T, String> {
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    let plain = secret::open_secret(raw, &secret::data_dir());
    if plain.is_empty() {
        return Err("解密任务加密数据失败（密钥不匹配或数据被篡改）".to_string());
    }
    serde_json::from_str(&plain).map_err(|error| format!("解析加密数据失败：{error}"))
}

// ── 插件 CRUD ──────────────────────────────────────────────────────

pub fn list_plugins() -> Result<Vec<TaskPlugin>, String> {
    let db = database()?;
    let keys = db
        .list(PLUGIN_PREFIX)
        .map_err(|error| format!("读取定时任务插件失败：{error}"))?;
    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        if let Ok(Some(plugin)) = db.get::<TaskPlugin>(&key) {
            out.push(plugin);
        }
    }
    out.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(out)
}

pub fn get_plugin(id: &str) -> Result<Option<TaskPlugin>, String> {
    let db = database()?;
    db.get::<TaskPlugin>(&plugin_key(id))
        .map_err(|error| format!("查询定时任务插件失败：{error}"))
}

pub fn upsert_plugin(plugin: TaskPlugin, preserve_permissions: bool) -> Result<TaskPlugin, String> {
    let mut plugin = validate_and_normalize_plugin(plugin)?;
    let now = crate::task_plugins::now_ms();
    let existing = get_plugin(&plugin.id)?;
    if let Some(prev) = existing {
        plugin.created_at = prev.created_at;
        if preserve_permissions {
            plugin.enabled = prev.enabled;
            plugin.notify_allowed = prev.notify_allowed;
        }
    } else {
        plugin.created_at = now;
    }
    plugin.updated_at = now;
    let db = database()?;
    db.put(&plugin_key(&plugin.id), &plugin)
        .map_err(|error| format!("保存定时任务插件失败：{error}"))?;
    Ok(plugin)
}

pub fn patch_plugin(
    id: &str,
    enabled: Option<bool>,
    notify_allowed: Option<bool>,
) -> Result<TaskPlugin, String> {
    let mut plugin = get_plugin(id)?.ok_or_else(|| "定时任务插件不存在".to_string())?;
    if let Some(value) = enabled {
        plugin.enabled = value;
    }
    if let Some(value) = notify_allowed {
        plugin.notify_allowed = value;
    }
    upsert_plugin(plugin, false)
}

pub fn delete_plugin(id: &str) -> Result<(), String> {
    if get_plugin(id)?.is_none() {
        return Err("定时任务插件不存在".to_string());
    }
    let db = database()?;
    db.delete(&plugin_key(id))
        .map_err(|error| format!("卸载定时任务插件失败：{error}"))
}

// ── 任务实例 ───────────────────────────────────────────────────────

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct JobRecord {
    pub view: TaskJobView,
    #[serde(default)]
    pub secrets_enc: String,
    #[serde(default)]
    pub storage_enc: String,
}

impl JobRecord {
    fn with_saved_secrets(mut self) -> Self {
        self.view.saved_secrets = decrypt_map::<BTreeMap<String, String>>(&self.secrets_enc)
            .map(|map| {
                map.into_iter()
                    .filter(|(_, v)| !v.is_empty())
                    .map(|(k, _)| (k, true))
                    .collect()
            })
            .unwrap_or_default();
        self
    }
}

pub fn list_jobs() -> Result<Vec<TaskJobView>, String> {
    let db = database()?;
    let keys = db
        .list(JOB_PREFIX)
        .map_err(|error| format!("读取定时任务列表失败：{error}"))?;
    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        if let Ok(Some(record)) = db.get::<JobRecord>(&key) {
            out.push(record.with_saved_secrets().view);
        }
    }
    out.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(out)
}

pub fn get_job_record(id: &str) -> Result<Option<JobRecord>, String> {
    let db = database()?;
    let record = db
        .get::<JobRecord>(&job_key(id))
        .map_err(|error| format!("查询定时任务失败：{error}"))?;
    Ok(record.map(JobRecord::with_saved_secrets))
}

pub fn decrypt_job_secrets(record: &JobRecord) -> Result<BTreeMap<String, String>, String> {
    decrypt_map(&record.secrets_enc)
}

pub fn decrypt_job_storage(record: &JobRecord) -> Result<BTreeMap<String, String>, String> {
    decrypt_map(&record.storage_enc)
}

pub struct JobUpsertInput {
    pub id: Option<String>,
    pub plugin_id: String,
    pub name: String,
    pub cron_expression: String,
    pub timezone: String,
    pub timeout_seconds: i64,
    pub proxy_id: String,
    pub enabled: bool,
    pub values: BTreeMap<String, Value>,
    pub clear_secrets: Vec<String>,
}

pub fn save_job(input: JobUpsertInput) -> Result<TaskJobView, String> {
    let plugin = get_plugin(&input.plugin_id)?
        .ok_or_else(|| format!("定时任务插件「{}」不存在或未安装", input.plugin_id))?;
    let name: String = input.name.trim().chars().take(100).collect();
    if name.is_empty() {
        return Err("任务名称不能为空".to_string());
    }
    let cron = validate_cron(&input.cron_expression)?;
    let timezone = validate_timezone(&input.timezone)?;
    if !(1..=300).contains(&input.timeout_seconds) {
        return Err("超时时间必须在 1–300 秒之间".to_string());
    }
    let proxy_id = input.proxy_id.trim().to_string();
    // 「代理配置无效」必须在这里拦下：save_job 只跑一次（用户点保存时），
    // 而执行期 build_http_client 才报错意味着任务会静默失败到用户看不见的
    // 地方。resolve_proxy 对「池引用指向已删除条目 / 轮询无可用出口」返回
    // Err，对「空/直连」返回 Ok(None)，对「直接填 URL」原样透传。
    // 注意：Ok(None) 对非空输入也算无效（说明引用解析不出出口），必须分开判。
    if !proxy_id.is_empty() && proxy_id != "direct" {
        match crate::proxy_pool::resolve_proxy(Some(proxy_id.as_str()), "") {
            Ok(Some(_)) => {}
            Ok(None) => {
                return Err(format!(
                    "代理配置无效：引用「{proxy_id}」解析不出可用出口（条目可能已删除或未启用）"
                ))
            }
            Err(error) => return Err(format!("代理配置无效：{error}")),
        }
    }
    let proxy_id = if proxy_id == "direct" {
        String::new()
    } else {
        proxy_id
    };

    // 从读取既有记录到落盘整段持锁：与调度线程的 update_next_run、执行线程的
    // mark_run_finished 互斥，避免相互覆盖 storage_enc / next_run_at。
    let _guard = lock_jobs();
    let now = crate::task_plugins::now_ms();
    let existing = match input.id.as_deref() {
        Some(id) if !id.trim().is_empty() => get_job_record(id)?,
        _ => None,
    };
    let job_id = existing
        .as_ref()
        .map(|rec| rec.view.id.clone())
        .unwrap_or_else(|| format!("job-{now}-{}", rand_suffix()));

    let secret_keys: std::collections::HashSet<&str> = plugin
        .fields
        .iter()
        .filter(|f| f.secret || f.field_type == "password")
        .map(|f| f.key.as_str())
        .collect();

    // 非 secret 字段从既有值起步再覆盖：save_job 也承担「局部更新」角色
    // （API 的 PATCH 语义），若这里从空 map 起步，任何没在本次提交里重发的
    // 普通字段都会被清掉。UI 目前是整表单提交所以看不出来，但局部更新一接
    // 就会丢配置。
    // 过滤掉插件当前未声明的 key：插件改版撤掉字段时，历史里残留的旧值既
    // 无意义、又会让前端按字段渲染时读到不该出现的键。
    let declared_keys: std::collections::HashSet<&str> =
        plugin.fields.iter().map(|f| f.key.as_str()).collect();
    let mut plain_values: BTreeMap<String, Value> = existing
        .as_ref()
        .map(|rec| {
            rec.view
                .values
                .iter()
                .filter(|(key, _)| declared_keys.contains(key.as_str()))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default();
    let mut secrets: BTreeMap<String, String> = existing
        .as_ref()
        .map(decrypt_job_secrets)
        .transpose()?
        .unwrap_or_default();

    for key in &input.clear_secrets {
        secrets.remove(key);
    }

    for (key, value) in input.values {
        if secret_keys.contains(key.as_str()) {
            if let Some(text) = value.as_str() {
                if !text.is_empty() {
                    secrets.insert(key, text.to_string());
                }
            }
        } else if declared_keys.contains(key.as_str()) {
            // 插件已声明的普通字段：覆盖写入。
            plain_values.insert(key, value);
        }
        // else：插件未声明的普通字段直接丢弃（不报错——前端表单与插件包版本
        // 可能不同步，宁可不存也不要污染任务配置）
    }

    let secrets_enc = encrypt_map(&secrets)?;
    let storage_enc = existing
        .as_ref()
        .map(|rec| rec.storage_enc.clone())
        .unwrap_or_default();
    let status_summary = existing
        .as_ref()
        .map(|rec| rec.view.status_summary.clone())
        .unwrap_or_default();
    let next_run = if input.enabled {
        Some(next_run_ms(&cron, &timezone, now)?)
    } else {
        None
    };
    let created_at = existing
        .as_ref()
        .map(|rec| rec.view.created_at)
        .unwrap_or(now);
    // `saved_secrets` 是「哪些 secret 已配置」的视图（值为布尔），必须按加密
    // 后的真实 secret 表重算：直接写空 map 会让前端把「已保存的密钥」显示成
    // 未配置，用户下次编辑会以为密钥丢了。
    let saved_secrets: BTreeMap<String, bool> =
        secrets.keys().map(|key| (key.clone(), true)).collect();

    let record = JobRecord {
        view: TaskJobView {
            id: job_id.clone(),
            plugin_id: plugin.id,
            name,
            cron_expression: cron,
            timezone,
            timeout_seconds: input.timeout_seconds,
            proxy_id,
            enabled: input.enabled,
            values: plain_values,
            saved_secrets,
            status_summary,
            next_run_at: next_run,
            last_run_at: existing.as_ref().and_then(|rec| rec.view.last_run_at),
            last_status: existing
                .as_ref()
                .and_then(|rec| rec.view.last_status.clone()),
            last_duration_ms: existing.as_ref().and_then(|rec| rec.view.last_duration_ms),
            last_error: existing
                .as_ref()
                .and_then(|rec| rec.view.last_error.clone()),
            created_at,
            updated_at: now,
        },
        secrets_enc,
        storage_enc,
    };

    let db = database()?;
    db.put(&job_key(&job_id), &record)
        .map_err(|error| format!("保存定时任务失败：{error}"))?;

    get_job_record(&job_id)?
        .map(|rec| rec.view)
        .ok_or_else(|| "保存后读取定时任务失败".to_string())
}

pub fn patch_job_inline(
    id: &str,
    enabled: Option<bool>,
    proxy_id: Option<String>,
) -> Result<TaskJobView, String> {
    let _guard = lock_jobs();
    let mut rec = get_job_record(id)?.ok_or_else(|| "定时任务不存在".to_string())?;
    let next_enabled = enabled.unwrap_or(rec.view.enabled);
    let next_proxy = match proxy_id {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed == "direct" {
                String::new()
            } else {
                crate::proxy_pool::resolve_proxy(Some(trimmed), "")
                    .map_err(|error| format!("代理配置无效：{error}"))?;
                trimmed.to_string()
            }
        }
        None => rec.view.proxy_id.clone(),
    };
    let now = crate::task_plugins::now_ms();
    let next_run = if next_enabled {
        Some(next_run_ms(
            &rec.view.cron_expression,
            &rec.view.timezone,
            now,
        )?)
    } else {
        None
    };
    rec.view.enabled = next_enabled;
    rec.view.proxy_id = next_proxy;
    rec.view.next_run_at = next_run;
    rec.view.updated_at = now;
    let db = database()?;
    db.put(&job_key(id), &rec)
        .map_err(|error| format!("更新定时任务失败：{error}"))?;
    get_job_record(id)?
        .map(|r| r.view)
        .ok_or_else(|| "定时任务不存在".to_string())
}

pub fn delete_job(id: &str) -> Result<(), String> {
    let _guard = lock_jobs();
    if get_job_record(id)?.is_none() {
        return Err("定时任务不存在".to_string());
    }
    let db = database()?;
    db.delete(&job_key(id))
        .map_err(|error| format!("删除定时任务失败：{error}"))?;
    // 级联清理运行记录
    let prefix = format!("{RUN_PREFIX}{id}:");
    if let Ok(keys) = db.list(&prefix) {
        for key in keys {
            let _ = db.delete(&key);
        }
    }
    Ok(())
}

pub fn duplicate_job(id: &str) -> Result<TaskJobView, String> {
    let _guard = lock_jobs();
    let rec = get_job_record(id)?.ok_or_else(|| "定时任务不存在".to_string())?;
    let base: String = rec.view.name.chars().take(95).collect();
    let name: String = format!("{base} (副本)").chars().take(100).collect();
    let now = crate::task_plugins::now_ms();
    let job_id = format!("job-{now}-{}", rand_suffix());
    let record = JobRecord {
        view: TaskJobView {
            id: job_id.clone(),
            plugin_id: rec.view.plugin_id,
            name,
            cron_expression: rec.view.cron_expression,
            timezone: rec.view.timezone,
            timeout_seconds: rec.view.timeout_seconds,
            proxy_id: rec.view.proxy_id,
            enabled: false,
            values: rec.view.values,
            saved_secrets: BTreeMap::new(),
            status_summary: BTreeMap::new(),
            next_run_at: None,
            last_run_at: None,
            last_status: None,
            last_duration_ms: None,
            last_error: None,
            created_at: now,
            updated_at: now,
        },
        secrets_enc: String::new(),
        storage_enc: String::new(),
    };
    let db = database()?;
    db.put(&job_key(&job_id), &record)
        .map_err(|error| format!("复制定时任务失败：{error}"))?;
    get_job_record(&job_id)?
        .map(|rec| rec.view)
        .ok_or_else(|| "复制后读取定时任务失败".to_string())
}

pub fn clear_runs(job_id: &str) -> Result<(), String> {
    if get_job_record(job_id)?.is_none() {
        return Err("定时任务不存在".to_string());
    }
    let db = database()?;
    let prefix = format!("{RUN_PREFIX}{job_id}:");
    let keys = db
        .list(&prefix)
        .map_err(|error| format!("读取运行记录失败：{error}"))?;
    for key in keys {
        db.delete(&key)
            .map_err(|error| format!("清空运行记录失败：{error}"))?;
    }
    Ok(())
}

// ── 运行记录 ───────────────────────────────────────────────────────

fn next_run_id() -> i64 {
    let now = crate::task_plugins::now_ms();
    loop {
        let prev = RUN_SEQ.load(Ordering::SeqCst);
        let candidate = now.max(prev + 1);
        if RUN_SEQ
            .compare_exchange(prev, candidate, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            return candidate;
        }
    }
}

pub fn mark_run_started(
    job_id: &str,
    trigger_type: &str,
    trigger_label: &str,
) -> Result<i64, String> {
    let now = crate::task_plugins::now_ms();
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
    };
    let db = database()?;
    db.put(&run_key(job_id, run_id), &run)
        .map_err(|error| format!("写入运行记录失败：{error}"))?;

    if trigger_type != "action" {
        let _guard = lock_jobs();
        if let Some(mut rec) = get_job_record(job_id)? {
            rec.view.last_run_at = Some(now);
            rec.view.last_status = Some("running".to_string());
            rec.view.last_duration_ms = None;
            rec.view.last_error = None;
            db.put(&job_key(job_id), &rec)
                .map_err(|error| format!("更新任务状态失败：{error}"))?;
        }
    }
    Ok(run_id)
}

#[allow(clippy::too_many_arguments)]
pub fn mark_run_finished(
    job_id: &str,
    run_id: i64,
    trigger_type: &str,
    success: bool,
    duration_ms: i64,
    output: &str,
    error: Option<&str>,
    status_patch: Option<&BTreeMap<String, String>>,
    new_storage: Option<&BTreeMap<String, String>>,
) -> Result<(), String> {
    let now = crate::task_plugins::now_ms();
    let status = if success { "success" } else { "failed" };
    let truncated_output: String = output.chars().take(MAX_OUTPUT_CHARS).collect();
    let truncated_error = error.map(|e| e.chars().take(16_000).collect::<String>());

    let db = database()?;
    let mut run = db
        .get::<TaskJobRun>(&run_key(job_id, run_id))
        .map_err(|error| format!("读取运行记录失败：{error}"))?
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
        });
    run.status = status.to_string();
    run.finished_at = Some(now);
    run.duration_ms = Some(duration_ms);
    run.output = truncated_output;
    run.error = truncated_error.clone();
    db.put(&run_key(job_id, run_id), &run)
        .map_err(|error| format!("更新运行记录失败：{error}"))?;

    let _guard = lock_jobs();
    // job 已不存在说明执行期间被用户删除：run 记录刚写过一次终态（删除时
    // 会级联清 run，但执行线程手里的 run_id 已经不在清单里），这里必须把
    // 它补删掉，否则会留下孤儿 run 永久占着 `task_job_run:<已删id>:` 前缀。
    if let Some(mut rec) = get_job_record(job_id)? {
        if trigger_type != "action" {
            rec.view.last_status = Some(status.to_string());
            rec.view.last_duration_ms = Some(duration_ms);
            rec.view.last_error = truncated_error.clone();
        }
        if let Some(patch) = status_patch {
            for (k, v) in patch {
                rec.view.status_summary.insert(k.clone(), v.clone());
            }
        }
        if let Some(map) = new_storage {
            rec.storage_enc = encrypt_map(map)?;
        }
        rec.view.updated_at = now;
        db.put(&job_key(job_id), &rec)
            .map_err(|error| format!("更新任务终态失败：{error}"))?;
    } else {
        let _ = db.delete(&run_key(job_id, run_id));
        return Ok(());
    }

    prune_runs(job_id)?;
    Ok(())
}

fn prune_runs(job_id: &str) -> Result<(), String> {
    let db = database()?;
    let prefix = format!("{RUN_PREFIX}{job_id}:");
    // list_latest_keys 返回字典序倒序（run_id 定长补零 → 等价时间倒序）
    let keep = db
        .list_latest_keys(&prefix, MAX_RUNS_PER_JOB)
        .map_err(|error| format!("读取运行记录失败：{error}"))?;
    let keep_set: std::collections::HashSet<String> = keep.into_iter().collect();
    let all = db
        .list(&prefix)
        .map_err(|error| format!("读取运行记录失败：{error}"))?;
    for key in all {
        if !keep_set.contains(&key) {
            let _ = db.delete(&key);
        }
    }
    Ok(())
}

pub fn list_runs(job_id: &str, limit: i64) -> Result<Vec<TaskJobRun>, String> {
    let limit = limit.clamp(1, 100) as usize;
    let db = database()?;
    let prefix = format!("{RUN_PREFIX}{job_id}:");
    let keys = db
        .list_latest_keys(&prefix, limit)
        .map_err(|error| format!("读取运行记录失败：{error}"))?;
    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        if let Ok(Some(run)) = db.get::<TaskJobRun>(&key) {
            out.push(run);
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.id));
    Ok(out)
}

pub fn list_due_jobs(now_ms: i64) -> Result<Vec<TaskJobView>, String> {
    let jobs = list_jobs()?;
    let mut out = Vec::new();
    for job in jobs {
        if !job.enabled {
            continue;
        }
        let Some(next) = job.next_run_at else {
            continue;
        };
        if next > now_ms {
            continue;
        }
        // 插件必须处于启用态
        let plugin_enabled = get_plugin(&job.plugin_id)?
            .map(|plugin| plugin.enabled)
            .unwrap_or(false);
        if plugin_enabled {
            out.push(job);
        }
    }
    out.sort_by_key(|a| a.next_run_at);
    out.truncate(20);
    Ok(out)
}

pub fn update_next_run(job_id: &str, next_run: Option<i64>) -> Result<(), String> {
    let _guard = lock_jobs();
    let Some(mut rec) = get_job_record(job_id)? else {
        return Ok(());
    };
    rec.view.next_run_at = next_run;
    let db = database()?;
    db.put(&job_key(job_id), &rec)
        .map_err(|error| format!("更新下次执行时间失败：{error}"))
}

pub fn recover_on_startup() {
    let Ok(db) = database() else {
        return;
    };
    let now = crate::task_plugins::now_ms();
    // 运行记录：把上次进程残留的 running 标记为失败
    if let Ok(keys) = db.list(RUN_PREFIX) {
        for key in keys {
            if let Ok(Some(mut run)) = db.get::<TaskJobRun>(&key) {
                if run.status == "running" {
                    run.status = "failed".to_string();
                    run.finished_at = Some(now);
                    if run.error.is_none() {
                        run.error = Some("服务重启，执行已中断".to_string());
                    }
                    let _ = db.put(&key, &run);
                }
            }
        }
    }
    if let Ok(jobs) = list_jobs() {
        for job in jobs {
            let _guard = lock_jobs();
            let Ok(Some(mut rec)) = get_job_record(&job.id) else {
                continue;
            };
            let mut dirty = false;
            // job 视图若残留在 running，前端会按 lastStatus==='running' 每 2 秒轮询，
            // 且点「停止」会报未在执行，形成无限轮询。这里统一收敛为 failed。
            if rec.view.last_status.as_deref() == Some("running") {
                rec.view.last_status = Some("failed".to_string());
                if rec.view.last_error.is_none() {
                    rec.view.last_error = Some("服务重启，执行已中断".to_string());
                }
                rec.view.updated_at = now;
                dirty = true;
            }
            if rec.view.enabled {
                if let Ok(next) = next_run_ms(&rec.view.cron_expression, &rec.view.timezone, now) {
                    rec.view.next_run_at = Some(next);
                    dirty = true;
                }
            }
            if dirty {
                let _ = db.put(&job_key(&job.id), &rec);
            }
        }
    }
}

fn rand_suffix() -> String {
    let mut buf = [0u8; 4];
    let _ = getrandom::getrandom(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}
