// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 维护（模型目录刷新 / 软件版本检查 / 原生目录检查 / 喜鹊清单刷新 / 已安装脚本更新检查）
//! 执行记录与排期。
//!
//! ── 分工 ────────────────────────────────────────────────────
//! `scheduled_tasks` 只决定「何时做」；本模块负责「做一次并留下完整记录」：
//!   · 模型目录刷新：调用 `scheduled_tasks::model_refresh_work`（models.dev +
//!     渠道清单 + 目录对账），逐启用渠道一条明细（成功 / 跳过 / 失败 + 条数），
//!     models.dev 汇总另记在 `run.metadata` 一条；
//!   · 软件版本检查：动作与排期都委托更新管理器，本模块只把结果写成一条记录；
//!   · 原生目录检查（`pluginCatalogCheck`）：刷新原生插件目录源快照，并复用插件中心的
//!     `Registry::plugin_update_assessments()` 判定已安装原生插件更新。**只检查并报告**，
//!     不自动升级；未签名/未启用/未核验/来源不可信一律不报可更新；
//!   · 喜鹊清单刷新（`magpiePluginCheck`）：只刷新喜鹊（Magpie）官网聚合清单并报告
//!     条目数量（官方 / 推荐 / 社区），不安装或运行脚本插件；
//!   · 已安装脚本更新检查（`installedScriptCheck`）：对照真实安装清单检查已安装脚本
//!     插件是否有新版本（只报告，不自动升级）。安装清单由插件中心运行时提供
//!     （见 `plugin_package::installed_script_check`），尚未接入时如实记「未接入」。
//!
//! 三类插件检查彼此独立成任务：各自的开关/间隔、任务行、筛选与执行历史；
//! 不与任务插件（scheduled task plugins）、任务实例（task jobs）或签到计划混用。
//!
//! 排期状态仍委托 `scheduled_tasks::task_state`（租约 / 所有者 / 心跳 /
//! 失败退避）；执行记录落在 [`storage`]（FileStore KV，有界保留）。
//!
//! ── 手动执行与重试 ──────────────────────────────────────────
//! `/api/maintenance/run/{task}` 与自动任务走同一 `execute`；手动执行
//! **越过失败冷却**（Bypass）但不越过在途租约与最短请求间隔。重试按记录里
//! 的失败项点名重跑（`forced`）。

mod credential;
pub mod storage;
pub mod types;

use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::openai::AppState;
#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::center::updatable::{PluginUpdateAssessment, UpdateStatus};
use crate::storage::FileStore;

use self::types::{Detail, Item};

pub const CREDENTIAL: &str = crate::scheduled_tasks::TASK_CREDENTIAL_MAINTENANCE;
pub const MODEL: &str = crate::scheduled_tasks::TASK_MODEL_REFRESH;
pub const UPDATE_CHECK: &str = crate::scheduled_tasks::TASK_UPDATE_CHECK;
pub const PLUGIN_CATALOG_CHECK: &str = crate::scheduled_tasks::TASK_PLUGIN_CATALOG_CHECK;
/// 喜鹊（Magpie）社区插件清单刷新（只刷新清单并报告数量）。
pub const MAGPIE_PLUGIN_CHECK: &str = crate::scheduled_tasks::TASK_MAGPIE_PLUGIN_CHECK;
/// 已安装脚本插件更新检查（依赖插件中心运行时的真实安装清单；未接入时如实报未接入）。
pub const INSTALLED_SCRIPT_CHECK: &str = crate::scheduled_tasks::TASK_INSTALLED_SCRIPT_CHECK;

/// 所有维护任务 id（`storage::latest()` / 维护总览遍历用）。
///
/// **与 A2A v3.7.6 的真实集合差异（已读源码核实，禁止拿数量顶替）**：
/// A2A `core/maintenance/mod.rs:25` 为
/// `[credentialMaintenance, accountWarmup, modelRefresh, updateCheck, pluginCatalogCheck, magpiePluginCheck]`。
/// 其中 **`accountWarmup`（账号预热）在 AIGX 未实现通用任务入口**。预热请求
/// 消耗上游额度，必须通过独立的 /api/maintenance/warmup/config 和 /manual 接口
/// 确认账号、路由、模型与排期。执行记录与其他维护任务共用，通用重试不可绕过确认。
/// AIGX 的 `ALL_TASKS` 虽同样长度为 6，但末项 `installedScriptCheck` 是 AIGX **自有**的
/// 「已安装脚本更新检查」真实任务，**绝不是 `accountWarmup` 的替身**；两者长度同为 6 只是巧合。
pub const ALL_TASKS: [&str; 6] = [
    CREDENTIAL,
    MODEL,
    UPDATE_CHECK,
    PLUGIN_CATALOG_CHECK,
    MAGPIE_PLUGIN_CHECK,
    INSTALLED_SCRIPT_CHECK,
];

/// 维护任务运行时句柄（执行记录/排期状态存储）。
pub struct Maintenance {
    /// 底层 KV 存储（维护记录落盘用）。
    pub store: Arc<FileStore>,
}

impl Maintenance {
    pub fn new(store: Arc<FileStore>) -> Self {
        Self { store }
    }
}

/// 启动期初始化（校验记录存储可读；无残留任务）。
pub fn init(store: Arc<FileStore>) {
    let count = storage::list(&store, &types::Query::default())
        .ok()
        .and_then(|value| value.get("total").and_then(Value::as_u64))
        .unwrap_or(0);
    tracing::debug!("[Maintenance] init：{count} 条历史记录");
}

/// 维护管理面路由（`/api/maintenance*` 由 `api::admin::maintenance::router()` 挂载）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
}

/// 一次维护请求（自动 / 手动 / 重试共用）。
pub struct Request {
    pub task_id: String,
    /// `automatic` / `manual`
    pub source: &'static str,
    /// 模型任务是否刷新元数据（models.dev）
    pub metadata: bool,
    pub retry_of: Option<String>,
    /// 重试点名重跑的账号 id 集合（`None` = 全部账号；仅凭证维护使用）。
    pub account_ids: Option<Vec<String>>,
    /// 重试时越过临期判定强制刷新的账号 id 集合（仅凭证维护使用）。
    pub forced_account_ids: Vec<String>,
    /// 重试点名重跑的渠道名/id 集合（`None` = 全部启用渠道；仅模型目录维护使用）。
    pub providers: Option<Vec<String>>,
}

impl Request {
    pub fn full(task_id: &str, manual: bool) -> Self {
        Self {
            task_id: task_id.to_string(),
            source: if manual { "manual" } else { "automatic" },
            metadata: task_id == MODEL,
            retry_of: None,
            account_ids: None,
            forced_account_ids: Vec::new(),
            providers: None,
        }
    }
}

pub fn is_maintenance_task(task_id: &str) -> bool {
    matches!(
        task_id,
        CREDENTIAL
            | MODEL
            | UPDATE_CHECK
            | PLUGIN_CATALOG_CHECK
            | MAGPIE_PLUGIN_CHECK
            | INSTALLED_SCRIPT_CHECK
    )
}

pub fn summary(detail: &Detail) -> String {
    let run = &detail.run;
    // 软件版本检查：上游把「发现新版本 / 已是最新」写在明细消息里，直接回传
    // 比再拼一段计数更贴切。
    if run.task_id == UPDATE_CHECK {
        if let Some(message) = detail
            .results
            .first()
            .and_then(|item| item.message.as_deref())
        {
            return message.to_string();
        }
    }
    let unit = match run.task_id.as_str() {
        CREDENTIAL => "个账号",
        MODEL => "家提供商",
        PLUGIN_CATALOG_CHECK => "个插件",
        _ => "项",
    };
    let mut text = format!(
        "成功 {} {unit}，跳过 {}，失败 {}",
        run.refreshed, run.skipped, run.failed
    );
    // 插件目录检查：目录刷新 / 更新检查汇总写在 metadata.message，直接带出。
    if run.task_id == PLUGIN_CATALOG_CHECK {
        if let Some(message) = run
            .metadata
            .as_ref()
            .and_then(|item| item.message.as_deref())
        {
            text.push_str(&format!("；{message}"));
        }
        return text;
    }
    if let Some(metadata) = &run.metadata {
        match metadata.status.as_str() {
            "refreshed" => text.push_str(&format!(
                "；models.dev 已更新 {} 条",
                metadata.count.unwrap_or(0)
            )),
            "failed" => text.push_str(&format!(
                "；models.dev 更新失败：{}",
                compact_failure_reason(metadata.message.as_deref())
            )),
            _ => (),
        }
    }
    append_failure_details(&mut text, detail);
    text
}

/// 系统日志里只记计数不足以定位故障对象（对齐 A2A v3.7.4 的两个上限）。
const SUMMARY_FAILURE_PREVIEW_LIMIT: usize = 3;
const SUMMARY_FAILURE_REASON_MAX_CHARS: usize = 120;

/// 单行化 + 去除凭证，避免多行报错或长 HTML 把其余失败项与日志截断。
fn compact_failure_reason(message: Option<&str>) -> String {
    let safe = message
        .map(types::safe_message)
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    if safe.is_empty() {
        return "未知原因".to_string();
    }
    if safe.chars().count() <= SUMMARY_FAILURE_REASON_MAX_CHARS {
        return safe;
    }
    let truncated: String = safe
        .chars()
        .take(SUMMARY_FAILURE_REASON_MAX_CHARS.saturating_sub(1))
        .collect();
    format!("{truncated}…")
}

/// 失败项的对象描述：提供商名（有账号名则加括号），缺省回退「未知项」。
fn failure_target(item: &Item) -> String {
    let provider = [item.provider_label.as_str(), item.provider.as_str()]
        .into_iter()
        .map(str::trim)
        .find(|text| !text.is_empty())
        .map(types::safe_message)
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "));
    let account = item
        .account_name
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .or_else(|| {
            item.account_id
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
        })
        .map(types::safe_message)
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "));
    match (provider, account) {
        (Some(provider), Some(account)) => format!("{provider}（{account}）"),
        (Some(provider), None) => provider,
        (None, Some(account)) => account,
        (None, None) => "未知项".to_string(),
    }
}

/// 失败详情：前 3 个失败项的对象与原因（本地化失败对象都点名，避免只剩一句计数）。
fn append_failure_details(text: &mut String, detail: &Detail) {
    if detail.run.failed == 0 {
        return;
    }
    let parts: Vec<String> = detail
        .results
        .iter()
        .filter(|item| item.status == "failed")
        .take(SUMMARY_FAILURE_PREVIEW_LIMIT)
        .map(|item| {
            format!(
                "{}: {}",
                failure_target(item),
                compact_failure_reason(item.message.as_deref())
            )
        })
        .collect();
    if parts.is_empty() {
        return;
    }
    text.push_str(&format!("；失败详情：{}", parts.join("；")));
    if detail.run.failed > parts.len() {
        text.push_str(&format!(" 等共 {} 项", detail.run.failed));
    }
}

struct Prepared {
    /// 维护租约；`None` = 该任务的排期由别的模块持有租约（软件版本检查由
    /// 更新管理器自己 claim 同一个 `updateCheck` 排期键，这里不再重复占位）。
    guard: Option<crate::scheduled_tasks::task_state::RunGuard>,
    recorder: storage::Recorder,
    interval: i64,
}

async fn claim_and_record(state: &AppState, request: &Request) -> Result<Prepared, String> {
    if !is_maintenance_task(&request.task_id) {
        return Err("未知的维护任务".to_string());
    }
    let settings = state.config_manager.get().await.scheduled_tasks;
    let interval = crate::scheduled_tasks::task_interval_ms(&settings, &request.task_id);
    let manual = request.source == "manual";
    let backoff = if manual {
        crate::scheduled_tasks::task_state::ManualBackoff::Bypass
    } else {
        crate::scheduled_tasks::task_state::ManualBackoff::Respect
    };
    // 软件版本检查的排期键由更新管理器持有（手动/定时都走它的 claim）；
    // 这里不重复占位，否则会和更新管理器自己那一轮撞成「已在跑」。
    let guard = if request.task_id == UPDATE_CHECK {
        None
    } else {
        match crate::scheduled_tasks::task_state::claim(
            &request.task_id,
            interval,
            manual,
            backoff,
            1_000,
        )? {
            crate::scheduled_tasks::task_state::Claim::Acquired(guard) => Some(guard),
            crate::scheduled_tasks::task_state::Claim::Deferred(state_state) => {
                // 手动入口越过的是失败冷却：提示里不该再让用户「几小时后再试」，
                // 真正挡住这一轮的通常只是在途占位或最短请求间隔。
                return Err(if manual {
                    state_state.waiting_message_bypassing()
                } else {
                    state_state.waiting_message()
                });
            }
        }
    };
    let recorder = storage::Recorder::start(
        state.maintenance.store.clone(),
        &request.task_id,
        request.source,
        request.retry_of.as_deref(),
    )?;
    Ok(Prepared {
        guard,
        recorder,
        interval,
    })
}

/// 同步执行一次维护（后台任务循环与手动接口共用）。
pub async fn execute(state: &AppState, request: Request) -> Result<Detail, String> {
    let prepared = claim_and_record(state, &request).await?;
    complete(state, request, prepared).await
}

/// 建好记录立即返回 running 详情，工作在后台上跑（管理面「立即执行 / 重试」用）。
pub async fn launch_async(state: AppState, request: Request) -> Result<Detail, String> {
    let prepared = claim_and_record(&state, &request).await?;
    let started = Detail {
        run: prepared.recorder.run.clone(),
        results: Vec::new(),
    };
    let task_id = request.task_id.clone();
    let background_state = state.clone();
    tokio::spawn(async move {
        if let Err(error) = complete_prepared(&background_state, request, prepared).await {
            tracing::warn!("[Maintenance] {task_id}：{error}");
        }
    });
    Ok(started)
}

async fn complete(
    state: &AppState,
    request: Request,
    prepared: Prepared,
) -> Result<Detail, String> {
    complete_prepared(state, request, prepared).await
}

/// 软件版本检查：动作与排期都委托更新管理器（它自己 claim / finish 同一个
/// `updateCheck` 排期键），这里只把结果写成一条维护记录。
async fn complete_update_check(
    state: &AppState,
    request: Request,
    recorder: storage::Recorder,
) -> Result<Detail, String> {
    let config = state.config_manager.get().await;
    let started = std::time::Instant::now();
    let raw = if !config.update.enabled {
        json!({
            "provider": "update",
            "providerLabel": "软件版本检查",
            "status": "skipped",
            "changeLabel": "已关闭",
            "message": "软件更新开关已关闭，跳过检查",
        })
    } else {
        let outcome = if request.source == "manual" {
            state.update.check(&config).await
        } else {
            state.update.check_scheduled(&config).await
        };
        match outcome {
            Ok(info) => {
                let has_update = info.get("hasUpdate").and_then(Value::as_bool) == Some(true);
                let current = info
                    .get("currentVersion")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let latest = info
                    .get("latestVersion")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if has_update && config.update.auto_apply {
                    if let Err(error) = state.update.start_apply(&config.update, false) {
                        tracing::warn!("[Maintenance] 自动应用失败：{error}");
                    }
                }
                let message = if has_update {
                    format!(
                        "发现新版本 {}（当前 {}）",
                        latest.as_deref().unwrap_or(""),
                        current.as_deref().unwrap_or(crate::update::CURRENT_VERSION)
                    )
                } else {
                    "已完成版本检查，已是最新版本".to_string()
                };
                json!({
                    "provider": "update",
                    "providerLabel": "软件版本检查",
                    "status": if has_update { "refreshed" } else { "skipped" },
                    "currentVersion": current,
                    "latestVersion": latest,
                    "changeLabel": if has_update { "发现新版本" } else { "已是最新" },
                    "message": message,
                })
            }
            Err(error) => json!({
                "provider": "update",
                "providerLabel": "软件版本检查",
                "status": "failed",
                "changeLabel": "检查失败",
                "message": error,
            }),
        }
    };
    let duration_ms = started.elapsed().as_millis().min(i64::MAX as u128) as i64;
    let mut item = types::item(&raw, 0);
    item.duration_ms = Some(duration_ms);
    let detail = recorder.finish(vec![item], None);
    match &detail {
        Ok(detail) => tracing::info!("[Maintenance] {}", summary(detail)),
        Err(error) => tracing::error!("[Maintenance] {error}"),
    }
    detail
}

#[cfg(feature = "sqlite-kv")]
fn elapsed_ms(started: std::time::Instant) -> i64 {
    started.elapsed().as_millis().min(i64::MAX as u128) as i64
}

/// 插件中心不可用时的维护明细行（真跳过，不伪造成功）。
fn plugin_catalog_unavailable_row() -> Value {
    json!({
        "provider": "pluginCatalog",
        "providerLabel": "原生插件目录",
        "status": "skipped",
        "changeLabel": "已跳过",
        "message": "插件中心依赖本地 SQLite 事务存储，当前部署未启用，跳过插件目录检查",
    })
}

/// 把包 4 的更新判定结果映射为一条维护明细行（纯函数，便于单测）。
///
/// 所有判定都来自 `Registry::plugin_update_assessments()`：这里只做展示映射，
/// 不重新判断、不升级、不授予批准。发现可更新也只记为 skipped（仅报告），
/// 未核验 / 未启用 / 来源不可信等状态如实标注，绝不标成成功更新。
#[cfg(feature = "sqlite-kv")]
fn plugin_assessment_row(assessment: &PluginUpdateAssessment) -> Value {
    let plugin_id = assessment.plugin_id.as_str();
    let mut row = json!({
        "provider": plugin_id,
        "providerLabel": plugin_id,
        "status": "skipped",
    });
    let (change_label, message, current, latest) = match assessment.status {
        UpdateStatus::Updatable => match &assessment.update {
            Some(update) => (
                format!("可更新 {}", update.candidate_version),
                format!(
                    "发现新版本 {}（当前 {}，来源 {}）；仅检查，未自动升级，请前往安装管理确认更新",
                    update.candidate_version, update.current_version, update.source_id
                ),
                Some(update.current_version.clone()),
                Some(update.candidate_version.clone()),
            ),
            None => (
                "无法判定".to_string(),
                "更新判定缺少候选信息，无法报告更新".to_string(),
                None,
                None,
            ),
        },
        UpdateStatus::UpToDate => (
            "已是最新".to_string(),
            "已是最新版本".to_string(),
            None,
            None,
        ),
        UpdateStatus::NotEnabled => (
            "未启用".to_string(),
            "插件未启用，跳过更新检查".to_string(),
            None,
            None,
        ),
        UpdateStatus::NotInCatalog => (
            "未在目录中".to_string(),
            "目录中未找到该插件或条目未启用，无法检查更新".to_string(),
            None,
            None,
        ),
        UpdateStatus::UnverifiedCandidate => (
            "待核验".to_string(),
            "发现较新版本但尚未完成包核验，无法判定可更新；请在安装管理核验".to_string(),
            None,
            None,
        ),
        UpdateStatus::UntrustedSource => (
            "来源不可信".to_string(),
            "插件来源缺少可信公钥配置，无法检查更新".to_string(),
            None,
            None,
        ),
        UpdateStatus::SnapshotMissing => (
            "缺少快照".to_string(),
            "该来源尚无目录快照，无法检查更新".to_string(),
            None,
            None,
        ),
        UpdateStatus::SnapshotStale => (
            "快照过期".to_string(),
            "来源配置已变更但目录快照未刷新，无法检查更新".to_string(),
            None,
            None,
        ),
        UpdateStatus::IdentityMismatch => (
            "身份不匹配".to_string(),
            "目录条目类别与已安装版本不一致，无法检查更新".to_string(),
            None,
            None,
        ),
        UpdateStatus::CurrentUnverified => (
            "需复核".to_string(),
            "当前启用版本的批准证据无效，无法判定更新，请复核".to_string(),
            None,
            None,
        ),
        UpdateStatus::Undetermined => (
            "无法判定".to_string(),
            "版本无法解析，无法判定是否有更新".to_string(),
            None,
            None,
        ),
    };
    if let Some(map) = row.as_object_mut() {
        map.insert("changeLabel".to_string(), json!(change_label));
        map.insert("message".to_string(), json!(message));
        if let Some(current) = current {
            map.insert("currentVersion".to_string(), json!(current));
        }
        if let Some(latest) = latest {
            map.insert("latestVersion".to_string(), json!(latest));
        }
    }
    row
}

#[cfg(feature = "sqlite-kv")]
async fn plugin_catalog_sources(
    state: &AppState,
) -> Result<Vec<crate::plugin_package::center::SourceView>, String> {
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let registry =
            crate::plugin_package::center::Registry::with_artifacts(store.as_ref(), &data_dir)
                .map_err(|error| format!("打开插件中心失败：{error}"))?;
        registry
            .list_sources()
            .map_err(|error| format!("读取插件源失败：{error}"))
    })
    .await
    .map_err(|_| "读取插件源失败：任务异常中断".to_string())?
}

#[cfg(feature = "sqlite-kv")]
async fn plugin_catalog_assessments(
    state: &AppState,
    allow_prerelease: bool,
) -> Result<Vec<PluginUpdateAssessment>, String> {
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let registry =
            crate::plugin_package::center::Registry::with_artifacts(store.as_ref(), &data_dir)
                .map_err(|error| format!("打开插件中心失败：{error}"))?;
        registry
            .plugin_update_assessments_with_channel(allow_prerelease)
            .map_err(|error| format!("读取已安装插件更新状态失败：{error}"))
    })
    .await
    .map_err(|_| "读取已安装插件更新状态失败：任务异常中断".to_string())?
}

/// Current revision of every install record, used as the CAS precondition for
/// automatic upgrades triggered by this maintenance check.
#[cfg(feature = "sqlite-kv")]
async fn plugin_catalog_revisions(
    state: &AppState,
) -> Result<std::collections::BTreeMap<String, u64>, String> {
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let registry =
            crate::plugin_package::center::Registry::with_artifacts(store.as_ref(), &data_dir)
                .map_err(|error| format!("打开插件中心失败：{error}"))?;
        Ok(registry
            .list_installs()
            .map_err(|error| format!("读取已安装插件失败：{error}"))?
            .into_iter()
            .map(|record| (record.plugin_id, record.revision))
            .collect())
    })
    .await
    .map_err(|_| "读取已安装插件失败：任务异常中断".to_string())?
}

/// Maintenance row for one candidate handled by automatic updates.
#[cfg(feature = "sqlite-kv")]
fn plugin_auto_update_row(
    assessment: &PluginUpdateAssessment,
    status: &str,
    change_label: String,
    message: String,
) -> Value {
    let mut row = json!({
        "provider": assessment.plugin_id,
        "providerLabel": assessment.plugin_id,
        "status": status,
        "changeLabel": change_label,
        "message": message,
    });
    if let (Some(map), Some(update)) = (row.as_object_mut(), assessment.update.as_ref()) {
        map.insert("currentVersion".to_string(), json!(update.current_version));
        map.insert("latestVersion".to_string(), json!(update.candidate_version));
    }
    row
}

#[cfg(feature = "sqlite-kv")]
async fn refresh_plugin_source(
    state: &AppState,
    source_id: &str,
    expected_revision: u64,
) -> Result<crate::plugin_package::center::SourceView, String> {
    crate::api::admin::plugin_catalog::center::refresh_source_now(
        state,
        source_id.to_string(),
        crate::plugin_package::center::RefreshInput { expected_revision },
        "maintenance".to_string(),
    )
    .await
    .map_err(|(status, body)| {
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        format!("插件源刷新失败（HTTP {}）：{message}", status.as_u16())
    })
}

/// 插件目录检查：刷新原生插件目录源快照 → 复用 `updatable` 判定检查已安装插件。
///
/// 默认只检查并报告可更新项；插件设置开启自动更新时只升级已批准且权限未变化
/// 的候选，**从不授予批准、不安装未批准版本**。来源刷新失败记
/// failed，未核验/未启用/无法判定等如实记 skipped + 具体原因。
async fn complete_plugin_catalog_check(
    state: &AppState,
    _request: Request,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: storage::Recorder,
    interval: i64,
) -> Result<Detail, String> {
    let started = std::time::Instant::now();
    let mut items: Vec<Item> = Vec::new();
    let metadata: Option<Item>;

    #[cfg(feature = "sqlite-kv")]
    {
        let available = state.alert_store.supports_plugin_metadata();
        if !available {
            let row = plugin_catalog_unavailable_row();
            items.push(types::item(&row, 0));
            metadata = Some(types::item(&row, 0));
        } else {
            match plugin_catalog_sources(state).await {
                Err(error) => {
                    let row = json!({
                        "provider": "pluginCatalog",
                        "providerLabel": "原生插件目录",
                        "status": "failed",
                        "changeLabel": "检查失败",
                        "message": error,
                    });
                    items.push(types::item(&row, 0));
                    metadata = Some(types::item(&row, 0));
                }
                Ok(sources) if sources.is_empty() => {
                    let row = json!({
                        "provider": "pluginCatalog",
                        "providerLabel": "原生插件目录",
                        "status": "skipped",
                        "changeLabel": "未配置插件源",
                        "message": "未配置插件源，未执行目录刷新与更新检查",
                    });
                    items.push(types::item(&row, 0));
                    metadata = Some(types::item(&row, 0));
                }
                Ok(sources) => {
                    let mut refreshed_sources = 0usize;
                    let mut failed_sources = 0usize;
                    let mut catalog_entries = 0u64;
                    for (index, source) in sources.iter().enumerate() {
                        let row_started = std::time::Instant::now();
                        let previous_revision =
                            source.snapshot.as_ref().map(|snapshot| snapshot.revision);
                        match refresh_plugin_source(state, &source.id, source.revision).await {
                            Ok(updated) => {
                                refreshed_sources += 1;
                                let entry_count = updated
                                    .snapshot
                                    .as_ref()
                                    .map(|snapshot| snapshot.entries.len() as u64)
                                    .unwrap_or(0);
                                catalog_entries += entry_count;
                                let new_revision =
                                    updated.snapshot.as_ref().map(|snapshot| snapshot.revision);
                                let changed = new_revision != previous_revision;
                                let message = if changed {
                                    format!("目录已刷新（共 {entry_count} 个条目）")
                                } else {
                                    format!("目录无变化（共 {entry_count} 个条目）")
                                };
                                let row = json!({
                                    "provider": source.id,
                                    "providerLabel": source.id,
                                    "accountName": source.url,
                                    "status": "refreshed",
                                    "count": entry_count,
                                    "changeLabel": if changed { "目录已刷新" } else { "目录无变化" },
                                    "message": message,
                                    "durationMs": elapsed_ms(row_started),
                                });
                                items.push(types::item(&row, index));
                            }
                            Err(error) => {
                                failed_sources += 1;
                                let row = json!({
                                    "provider": source.id,
                                    "providerLabel": source.id,
                                    "accountName": source.url,
                                    "status": "failed",
                                    "changeLabel": "目录刷新失败",
                                    "message": error,
                                    "durationMs": elapsed_ms(row_started),
                                });
                                items.push(types::item(&row, index));
                            }
                        }
                    }

                    let mut assessed = 0usize;
                    let mut updatable = 0usize;
                    let mut assess_error = false;
                    let mut auto_upgraded = 0usize;
                    let mut auto_update_manual = 0usize;
                    let mut auto_update_failed = 0usize;
                    let config = state.config_manager.get().await;
                    let allow_prerelease = crate::api::admin::plugin_catalog::a2a_extras::effective_channel_allows_prerelease(state, &config);
                    let auto_update =
                        crate::api::admin::plugin_catalog::a2a_extras::auto_update_enabled(state);
                    match plugin_catalog_assessments(state, allow_prerelease).await {
                        Ok(list) => {
                            assessed = list.len();
                            if list.is_empty() {
                                let row = json!({
                                    "provider": "installedPlugins",
                                    "providerLabel": "已安装插件",
                                    "status": "skipped",
                                    "changeLabel": "无已安装插件",
                                    "message": "没有已安装的原生插件，无需检查更新",
                                });
                                items.push(types::item(&row, items.len()));
                            } else {
                                let revisions = if auto_update {
                                    plugin_catalog_revisions(state).await.unwrap_or_default()
                                } else {
                                    std::collections::BTreeMap::new()
                                };
                                for assessment in &list {
                                    if assessment.update.is_some() {
                                        updatable += 1;
                                    }
                                    let mut row = plugin_assessment_row(assessment);
                                    let auto_candidate = if auto_update {
                                        match (assessment.status, assessment.update.as_ref()) {
                                            (UpdateStatus::Updatable, Some(update)) => Some(update),
                                            _ => None,
                                        }
                                    } else {
                                        None
                                    };
                                    if let Some(update) = auto_candidate {
                                        if !update.already_approved {
                                            // Never auto-approve: an unapproved candidate or
                                            // one with changed permissions waits for a human.
                                            auto_update_manual += 1;
                                            row = plugin_auto_update_row(
                                                    assessment,
                                                    "skipped",
                                                    format!("待人工确认 {}", update.candidate_version),
                                                    format!(
                                                        "自动更新已开启，但候选 {} 尚未批准或权限有变化，不会自动批准，请前往安装管理确认",
                                                        update.candidate_version
                                                    ),
                                                );
                                        } else if let Some(revision) =
                                            revisions.get(&assessment.plugin_id).copied()
                                        {
                                            match crate::api::admin::plugin_catalog::center::auto_upgrade_install(
                                                    state,
                                                    assessment.plugin_id.clone(),
                                                    revision,
                                                    update.candidate_version.clone(),
                                                    "maintenance-auto-update".to_owned(),
                                                )
                                                .await
                                                {
                                                    Ok(_) => {
                                                        auto_upgraded += 1;
                                                        row = plugin_auto_update_row(
                                                            assessment,
                                                            "refreshed",
                                                            format!("已自动升级 {}", update.candidate_version),
                                                            format!(
                                                                "已自动升级到 {}（当前 {}，来源 {}）",
                                                                update.candidate_version,
                                                                update.current_version,
                                                                update.source_id
                                                            ),
                                                        );
                                                    }
                                                    Err(error) => {
                                                        auto_update_failed += 1;
                                                        row = plugin_auto_update_row(
                                                            assessment,
                                                            "failed",
                                                            format!("自动升级失败 {}", update.candidate_version),
                                                            format!(
                                                                "自动升级到 {} 失败：{error}",
                                                                update.candidate_version
                                                            ),
                                                        );
                                                    }
                                                }
                                        } else {
                                            auto_update_failed += 1;
                                            row = plugin_auto_update_row(
                                                assessment,
                                                "failed",
                                                "缺少安装记录".to_string(),
                                                "读取安装记录失败，未执行自动升级".to_string(),
                                            );
                                        }
                                    }
                                    items.push(types::item(&row, items.len()));
                                }
                            }
                        }
                        Err(error) => {
                            assess_error = true;
                            let row = json!({
                                "provider": "pluginAssessments",
                                "providerLabel": "已安装插件更新检查",
                                "status": "failed",
                                "changeLabel": "检查失败",
                                "message": error,
                            });
                            items.push(types::item(&row, items.len()));
                        }
                    }

                    let metadata_failed = failed_sources > 0 || assess_error;
                    let mut message = format!("已刷新 {refreshed_sources} 个目录源");
                    if failed_sources > 0 {
                        message.push_str(&format!("，{failed_sources} 个失败"));
                    }
                    if !assess_error {
                        if auto_update {
                            message.push_str(&format!(
                                "；检查 {assessed} 个已安装插件，可更新 {updatable} 个；自动更新已开启：已升级 {auto_upgraded} 个，待人工确认 {auto_update_manual} 个，失败 {auto_update_failed} 个"
                            ));
                        } else {
                            message.push_str(&format!(
                                "；检查 {assessed} 个已安装插件，可更新 {updatable} 个（仅报告，不自动升级）"
                            ));
                        }
                    }
                    metadata = Some(types::item(
                        &json!({
                            "provider": "pluginCatalog",
                            "providerLabel": "原生插件目录",
                            "status": if metadata_failed { "failed" } else { "refreshed" },
                            "count": catalog_entries,
                            "changeLabel": if metadata_failed { "检查失败" } else { "检查完成" },
                            "message": message,
                            "durationMs": elapsed_ms(started),
                        }),
                        0,
                    ));
                }
            }
        }
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = started;
        let row = plugin_catalog_unavailable_row();
        items.push(types::item(&row, 0));
        metadata = Some(types::item(&row, 0));
    }

    let (refreshed, _, hard_failed) = types::summary(&items);
    let success = hard_failed == 0 || refreshed > 0;
    let detail_result = recorder.finish(items, metadata);
    let note = match &detail_result {
        Ok(detail) => summary(detail),
        Err(error) => error.clone(),
    };
    let run_value = detail_result
        .as_ref()
        .ok()
        .map(|detail| json!({ "runId": detail.run.id }));
    let schedule = guard.finish(success, note.clone(), run_value, 0, interval);
    if detail_result.is_err() {
        tracing::error!("[Maintenance] 插件目录检查：{note}");
    } else {
        tracing::info!("[Maintenance] 插件目录检查：{note}");
    }
    let detail = detail_result?;
    if let Err(error) = schedule {
        return Err(format!("维护结果已保存，但排期更新失败：{error}"));
    }
    Ok(detail)
}

/// 喜鹊（Magpie）清单刷新：同步刷新官网聚合清单快照并报告数量。
///
/// 只刷新清单（官方 / 推荐 / 社区条目与数量），不安装、不启用、不运行脚本插件；
/// 清单拉取/解析失败会保留既有快照并标记失败。已安装脚本的版本检查已拆分到独立的
/// `installedScriptCheck` 任务，二者各自成行、各有排期与历史。
async fn complete_magpie_plugin_check(
    state: &AppState,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: storage::Recorder,
    interval: i64,
) -> Result<Detail, String> {
    let started = std::time::Instant::now();
    let outcome =
        crate::api::admin::plugin_catalog::magpie_catalog::refresh_snapshot_now(&state.alert_store)
            .await;
    let elapsed_ms = started.elapsed().as_millis().min(i64::MAX as u128) as i64;
    let (status, change_label, message, count) = match &outcome {
        Ok(snapshot) => {
            let total = snapshot.counts.total;
            (
                "refreshed",
                format!("共 {total} 个"),
                format!(
                    "官方 {} 个，推荐 {} 个，社区 {} 个（AIGX 仅同步清单，不安装脚本插件）",
                    snapshot.counts.official,
                    snapshot.counts.recommended,
                    snapshot.counts.community
                ),
                Some(total),
            )
        }
        Err(error) => ("failed", "拉取失败".to_string(), error.clone(), None),
    };
    let mut row = json!({
        "provider": "magpieCatalog",
        "providerLabel": "Magpie 插件清单",
        "accountName": "官网聚合清单",
        "status": status,
        "changeLabel": change_label,
        "message": message,
        "durationMs": elapsed_ms,
    });
    if let Some(total) = count {
        row["count"] = json!(total);
    }
    let items = vec![types::item(&row, 0)];
    // 与 A2A `complete_magpie_plugin` 同形：清单刷新只记一条明细，不带 metadata 块。
    let metadata = None;
    let (refreshed, _, hard_failed) = types::summary(&items);
    let success = hard_failed == 0 || refreshed > 0;
    let detail_result = recorder.finish(items, metadata);
    let note = match &detail_result {
        Ok(detail) => summary(detail),
        Err(error) => error.clone(),
    };
    let run_value = detail_result
        .as_ref()
        .ok()
        .map(|detail| json!({ "runId": detail.run.id }));
    let schedule = guard.finish(success, note.clone(), run_value, 0, interval);
    if detail_result.is_err() {
        tracing::error!("[Maintenance] 喜鹊清单刷新：{note}");
    } else {
        tracing::info!("[Maintenance] 喜鹊清单刷新：{note}");
    }
    let detail = detail_result?;
    if let Err(error) = schedule {
        return Err(format!("维护结果已保存，但排期更新失败：{error}"));
    }
    Ok(detail)
}

/// 已安装脚本更新检查的明细行（纯函数：便于单测未接入/空/成功/失败各态）。
///
/// - `NotConnected` → 一条 skipped 明细（「未接入」），不伪造条目；
/// - `Ready([])` → 一条 skipped 明细（「无已安装脚本」）；
/// - `Ready(outcomes)` → 每个已安装脚本一条（可更新 = skipped + 可更新 x.y.z，
///   检查失败 = failed + 原因，已是最新 = skipped + 已是最新）；
/// - `Err` → 一条 failed 明细（「检查失败」）。
fn installed_script_rows(
    outcome: Result<crate::plugin_package::installed_script_check::ScriptCheckAvailability, String>,
    elapsed_ms: i64,
) -> Vec<Item> {
    use crate::plugin_package::installed_script_check::ScriptCheckAvailability;
    let skipped_row = |change_label: &str, message: &str| {
        json!({
            "provider": "installedScripts",
            "providerLabel": "已安装脚本插件",
            "accountName": "脚本注册表",
            "status": "skipped",
            "changeLabel": change_label,
            "message": message,
            "durationMs": elapsed_ms,
        })
    };
    match outcome {
        Ok(ScriptCheckAvailability::NotConnected) => vec![types::item(
            &skipped_row(
                "未接入",
                "尚未接入脚本安装清单（等待插件中心运行时提供真实安装数据）",
            ),
            0,
        )],
        Ok(ScriptCheckAvailability::Ready(outcomes)) => {
            if outcomes.is_empty() {
                return vec![types::item(
                    &skipped_row("无已安装脚本", "当前没有已安装的脚本插件"),
                    0,
                )];
            }
            outcomes
                .iter()
                .enumerate()
                .map(|(index, outcome)| {
                    types::item(&script_outcome_row(outcome, elapsed_ms), index)
                })
                .collect()
        }
        Err(error) => vec![types::item(
            &json!({
                "provider": "installedScripts",
                "providerLabel": "已安装脚本插件",
                "accountName": "脚本注册表",
                "status": "failed",
                "changeLabel": "检查失败",
                "message": error,
                "durationMs": elapsed_ms,
            }),
            0,
        )],
    }
}

/// 单个已安装脚本插件的明细行（对齐 A2A `complete_magpie_plugin` 的 outcome 映射）。
fn script_outcome_row(
    outcome: &crate::plugin_package::installed_script_check::ScriptUpdateOutcome,
    elapsed_ms: i64,
) -> Value {
    let (status, change_label, message) = if let Some(error) = &outcome.error {
        // 插件中心更新评估的未决状态码（来自 script_inventory）→ 本地化结论，绝不冒充「已是最新」。
        let (label, text) = match error.as_str() {
            "untrusted_source" => ("来源不可信", "来源不可信，未评估更新"),
            "snapshot_missing" => ("缺少快照", "缺少目录快照，未评估更新"),
            "snapshot_stale" => ("快照过期", "目录快照已过期，未评估更新"),
            "identity_mismatch" => ("身份不匹配", "插件身份不匹配，未评估更新"),
            "current_unverified" | "unverified_candidate" => {
                ("待核验", "版本尚未核验，无法判定是否可更新")
            }
            "undetermined" => ("无法判定", "无法判定是否有更新"),
            code if code.starts_with("GitHub 仓库不存在")
                || code.starts_with("GitHub 仓库或对应分支不存在")
                || code.contains("已隐藏或不存在") =>
            {
                ("仓库不可访问", code)
            }
            _ => ("检查失败", error.as_str()),
        };
        ("failed", label.to_string(), text.to_string())
    } else if outcome.available {
        (
            "skipped",
            format!("可更新 {}", outcome.latest),
            format!("发现新版本 {}（可前往插件页更新）", outcome.latest),
        )
    } else {
        (
            "skipped",
            "已是最新".to_string(),
            "已经是最新版本".to_string(),
        )
    };
    json!({
        "provider": outcome.id,
        "providerLabel": outcome.name,
        "accountName": format!("{} · {}", outcome.current, outcome.source_label),
        "status": status,
        "currentVersion": outcome.current,
        "latestVersion": (!outcome.latest.is_empty()).then_some(outcome.latest.as_str()),
        "changeLabel": change_label,
        "message": message,
        "durationMs": elapsed_ms,
    })
}

/// 已安装脚本更新检查：对照真实安装清单检查脚本插件新版本（只报告，不自动升级）。
///
/// 真实安装清单由插件中心运行时提供（见 `plugin_package::installed_script_check`）；
/// 尚未接入时记一条「未接入」的 skipped 明细，绝不伪造条目或版本。
async fn complete_installed_script_check(
    state: &AppState,
    guard: crate::scheduled_tasks::task_state::RunGuard,
    recorder: storage::Recorder,
    interval: i64,
) -> Result<Detail, String> {
    let started = std::time::Instant::now();
    let outcome =
        crate::plugin_package::installed_script_check::check_installed_scripts(state).await;
    let elapsed_ms = started.elapsed().as_millis().min(i64::MAX as u128) as i64;
    let items = installed_script_rows(outcome, elapsed_ms);
    let (refreshed, _, hard_failed) = types::summary(&items);
    let success = hard_failed == 0 || refreshed > 0;
    let detail_result = recorder.finish(items, None);
    let note = match &detail_result {
        Ok(detail) => summary(detail),
        Err(error) => error.clone(),
    };
    let run_value = detail_result
        .as_ref()
        .ok()
        .map(|detail| json!({ "runId": detail.run.id }));
    let schedule = guard.finish(success, note.clone(), run_value, 0, interval);
    if detail_result.is_err() {
        tracing::error!("[Maintenance] 已安装脚本更新检查：{note}");
    } else {
        tracing::info!("[Maintenance] 已安装脚本更新检查：{note}");
    }
    let detail = detail_result?;
    if let Err(error) = schedule {
        return Err(format!("维护结果已保存，但排期更新失败：{error}"));
    }
    Ok(detail)
}

async fn complete_prepared(
    state: &AppState,
    request: Request,
    prepared: Prepared,
) -> Result<Detail, String> {
    let Prepared {
        guard,
        recorder,
        interval,
    } = prepared;
    // 软件版本检查：排期由更新管理器负责（它已 claim / finish 同一个键）。
    if request.task_id == UPDATE_CHECK {
        return complete_update_check(state, request, recorder).await;
    }
    // 喜鹊清单刷新：只刷新清单快照并报告数量（不安装 / 不运行脚本插件）。
    if request.task_id == MAGPIE_PLUGIN_CHECK {
        let Some(guard) = guard else {
            return Err("喜鹊清单刷新缺少维护租约".to_string());
        };
        return complete_magpie_plugin_check(state, guard, recorder, interval).await;
    }
    // 已安装脚本更新检查：依赖插件中心运行时的真实安装清单，未接入时如实报未接入。
    if request.task_id == INSTALLED_SCRIPT_CHECK {
        let Some(guard) = guard else {
            return Err("已安装脚本更新检查缺少维护租约".to_string());
        };
        return complete_installed_script_check(state, guard, recorder, interval).await;
    }
    // 原生目录检查：刷新目录快照 + 复用 updatable 判定，只检查不升级。
    if request.task_id == PLUGIN_CATALOG_CHECK {
        let Some(guard) = guard else {
            return Err("插件检查缺少维护租约".to_string());
        };
        return complete_plugin_catalog_check(state, request, guard, recorder, interval).await;
    }
    // 凭证维护：只刷新已过期或临期的插件账号凭证，逐项明细落盘。
    if request.task_id == CREDENTIAL {
        let Some(guard) = guard else {
            return Err("凭证维护缺少维护租约".to_string());
        };
        return credential::run(state, &request, guard, recorder, interval).await;
    }
    let Some(guard) = guard else {
        return Err("维护任务缺少租约".to_string());
    };
    let mut items: Vec<Item> = Vec::new();

    let work = crate::scheduled_tasks::model_refresh_work(
        state,
        request.providers.as_deref(),
        request.metadata,
    )
    .await;
    // 逐启用渠道一条明细（成功 / 跳过 / 失败 + 条数）：模型目录刷新此前只留
    // 一条 models.dev 汇总，某家渠道连续 401 时界面上看不出是谁坏了。
    for (index, raw) in work.results.iter().enumerate() {
        items.push(types::item(raw, index));
    }
    let metadata = if request.metadata {
        Some(types::item(
            &json!({
                "provider": "models.dev",
                "providerLabel": "models.dev",
                "status": if work.ok { "refreshed" } else { "failed" },
                "message": if work.ok { Value::Null } else { json!(&work.summary) },
                "count": work.count,
            }),
            0,
        ))
    } else {
        None
    };
    // 明细计数 + models.dev 汇总共同决定这一轮成败：任一渠道失败仍是部分
    // 成功（不退避），全失败或元数据失败才退避。
    let (refreshed, hard_failed) = {
        let (item_refreshed, _, item_failed) = types::summary(&items);
        let metadata_failed = if request.metadata && !work.ok { 1 } else { 0 };
        (item_refreshed, item_failed + metadata_failed)
    };
    tracing::info!("[Maintenance] 模型目录更新：{}", work.summary);

    // 与上游同一口径：部分成功不退避，全失败（不含 invalid）才退避。
    let success = hard_failed == 0 || refreshed > 0;
    let detail_result = recorder.finish(items, metadata);
    let note = match &detail_result {
        Ok(detail) => summary(detail),
        Err(error) => error.clone(),
    };
    let run_value = detail_result
        .as_ref()
        .ok()
        .map(|detail| json!({ "runId": detail.run.id }));
    let schedule = guard.finish(success, note.clone(), run_value, 0, interval);
    if detail_result.is_err() {
        tracing::error!("[Maintenance] {note}");
    } else {
        tracing::info!("[Maintenance] {note}");
    }
    let detail = detail_result?;
    if let Err(error) = schedule {
        return Err(format!("维护结果已保存，但排期更新失败：{error}"));
    }
    Ok(detail)
}

/// 按上一轮记录重建重试请求（纯函数，便于单测）。
///
/// `item_id` = 明细的序号 id（前端传回）；`None` = 重试全部失败项。
/// `invalid` 项不进重试集合：重试无意义。
fn build_retry_request(previous: &Detail, item_id: Option<&str>) -> Result<Request, String> {
    if previous.run.status == "running" {
        return Err("该次维护尚未结束".to_string());
    }
    let mut request = Request::full(&previous.run.task_id, true);
    request.retry_of = Some(previous.run.id.clone());
    request.metadata = previous
        .run
        .metadata
        .as_ref()
        .is_some_and(|item| item.status == "failed")
        && item_id.is_none();
    let failed: Vec<Item> = previous
        .results
        .iter()
        .filter(|item| {
            item.status == "failed" && !item.invalid && item_id.is_none_or(|id| item.id == id)
        })
        .cloned()
        .collect();
    if failed.is_empty() && !request.metadata {
        return Err("没有可重试的失败项".to_string());
    }
    // 与 A2A `maintenance::retry` 一致：只点名重跑选中的失败对象，不再整轮重跑。
    if request.task_id == CREDENTIAL {
        request.account_ids = Some(
            failed
                .iter()
                .filter_map(|item| item.account_id.clone())
                .collect(),
        );
        request.forced_account_ids = failed
            .iter()
            .filter(|item| item.forced)
            .filter_map(|item| item.account_id.clone())
            .collect();
    } else if request.task_id == MODEL {
        request.providers = Some(failed.iter().map(|item| item.provider.clone()).collect());
    }
    Ok(request)
}

/// 异步重试（管理面 handler 调用）。
pub async fn retry_async(
    state: AppState,
    run_id: &str,
    item_id: Option<&str>,
) -> Result<Detail, String> {
    let previous = storage::detail(&state.maintenance.store, run_id)?;
    let request = build_retry_request(&previous, item_id)?;
    // 凭证维护按失败账号点名重跑；模型目录按失败渠道（及失败的元数据）重跑；
    // 插件检查类属目录快照整体刷新，按整轮复查（与 A2A 一致）。
    launch_async(state, request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_constants_match_scheduled_tasks() {
        assert_eq!(CREDENTIAL, "credentialMaintenance");
        assert_eq!(MODEL, "modelRefresh");
        assert_eq!(UPDATE_CHECK, "updateCheck");
        assert_eq!(PLUGIN_CATALOG_CHECK, "pluginCatalogCheck");
        assert_eq!(MAGPIE_PLUGIN_CHECK, "magpiePluginCheck");
        assert_eq!(INSTALLED_SCRIPT_CHECK, "installedScriptCheck");
        // AIGX 自有 6 项（非 A2A 集合的子集：缺 A2A 的 accountWarmup，多出自有 installedScriptCheck）
        assert_eq!(
            ALL_TASKS,
            [
                CREDENTIAL,
                MODEL,
                UPDATE_CHECK,
                PLUGIN_CATALOG_CHECK,
                MAGPIE_PLUGIN_CHECK,
                INSTALLED_SCRIPT_CHECK
            ]
        );
        assert_eq!(ALL_TASKS.len(), 6);
        assert_eq!(ALL_TASKS[0], CREDENTIAL);
        // 三类插件检查各自独立成任务（原生目录 / 喜鹊清单刷新 / 已安装脚本更新）
        assert_eq!(
            &ALL_TASKS[3..],
            &[
                PLUGIN_CATALOG_CHECK,
                MAGPIE_PLUGIN_CHECK,
                INSTALLED_SCRIPT_CHECK
            ]
        );
        for task in ALL_TASKS {
            assert!(is_maintenance_task(task), "{task} 应属维护任务");
        }
        assert!(!is_maintenance_task("logsAutoRefresh"));
        assert!(!is_maintenance_task("pluginCatalog"));
        assert!(!is_maintenance_task("unknown"));
    }

    /// 确认预热专用入口不能被通用运行、重试或已安装脚本检查替代。
    #[test]
    fn account_warmup_requires_its_own_confirmed_entrypoint() {
        assert!(!ALL_TASKS.contains(&"accountWarmup"));
        assert!(!is_maintenance_task("accountWarmup"));
        assert!(ALL_TASKS.contains(&INSTALLED_SCRIPT_CHECK));
        assert_ne!(INSTALLED_SCRIPT_CHECK, "accountWarmup");
        // A2A v3.7.6 的其余 5 项仍在（顺序与 A2A 一致的前缀子集核对）。
        let shared: Vec<&str> = ALL_TASKS
            .into_iter()
            .filter(|id| *id != INSTALLED_SCRIPT_CHECK)
            .collect();
        assert_eq!(
            shared,
            [
                "credentialMaintenance",
                "modelRefresh",
                "updateCheck",
                "pluginCatalogCheck",
                "magpiePluginCheck"
            ]
        );
    }

    /// 未接入脚本安装清单：明确报「未接入」的 skipped 明细，不伪造条目。
    #[test]
    fn installed_script_check_not_connected_is_skipped_not_fabricated() {
        use crate::plugin_package::installed_script_check::ScriptCheckAvailability;
        let items = installed_script_rows(Ok(ScriptCheckAvailability::NotConnected), 12);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].status, "skipped");
        assert_eq!(items[0].change_label.as_deref(), Some("未接入"));
        assert_eq!(items[0].count, None);
        assert!(items[0].message.is_some());
        assert_eq!(types::status(0, 0, None), "skipped");
    }

    #[test]
    fn installed_script_rows_map_update_and_failure_outcomes() {
        use crate::plugin_package::installed_script_check::{
            ScriptCheckAvailability, ScriptUpdateOutcome,
        };
        let outcome =
            |id: &str, available: bool, error: Option<&str>, latest: &str| ScriptUpdateOutcome {
                id: id.into(),
                name: id.into(),
                current: "1.0.0".into(),
                latest: latest.into(),
                source_label: "官网".into(),
                available,
                error: error.map(str::to_string),
            };
        let items = installed_script_rows(
            Ok(ScriptCheckAvailability::Ready(vec![
                outcome("up", true, None, "2.0.0"),
                outcome("ok", false, None, ""),
                outcome("err", false, Some("HTTP 500"), ""),
                outcome("stale", false, Some("snapshot_stale"), ""),
                outcome("trust", false, Some("untrusted_source"), ""),
                outcome("undecided", false, Some("undetermined"), ""),
            ])),
            34,
        );
        assert_eq!(items.len(), 6);
        assert_eq!(items[0].status, "skipped");
        assert_eq!(items[0].change_label.as_deref(), Some("可更新 2.0.0"));
        assert_eq!(items[0].latest_version.as_deref(), Some("2.0.0"));
        assert_eq!(items[1].status, "skipped");
        assert_eq!(items[1].change_label.as_deref(), Some("已是最新"));
        assert_eq!(items[2].status, "failed");
        assert_eq!(items[2].change_label.as_deref(), Some("检查失败"));
        // 插件中心未决状态码 → 本地化结论（failed，不冒充「已是最新」）
        assert_eq!(items[3].status, "failed");
        assert_eq!(items[3].change_label.as_deref(), Some("快照过期"));
        assert_eq!(items[4].change_label.as_deref(), Some("来源不可信"));
        assert_eq!(items[5].change_label.as_deref(), Some("无法判定"));
        // 有一条失败、无成功 → 整轮 failed（不是 completed）
        assert_eq!(types::status(0, 1, None), "failed");
        // 已接入但确实没有安装脚本 → skipped（不是 completed）
        let empty = installed_script_rows(Ok(ScriptCheckAvailability::Ready(vec![])), 5);
        assert_eq!(empty.len(), 1);
        assert_eq!(empty[0].status, "skipped");
        assert_eq!(empty[0].change_label.as_deref(), Some("无已安装脚本"));
        // 清单读取失败 → failed
        let failed = installed_script_rows(Err("清单读取失败".to_string()), 5);
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].status, "failed");
    }

    #[cfg(feature = "sqlite-kv")]
    fn assessment(
        plugin_id: &str,
        status: UpdateStatus,
        candidate: Option<(&str, &str, &str, bool)>,
    ) -> PluginUpdateAssessment {
        use crate::plugin_package::center::updatable::PluginUpdateCandidate;
        PluginUpdateAssessment {
            plugin_id: plugin_id.to_string(),
            status,
            update: candidate.map(
                |(current, candidate, source, approved)| PluginUpdateCandidate {
                    current_version: current.to_string(),
                    candidate_version: candidate.to_string(),
                    source_id: source.to_string(),
                    archive_sha256: "a".repeat(64),
                    archive_bytes: 123,
                    already_approved: approved,
                },
            ),
        }
    }

    /// 可更新候选只报告、不升级：明细为 skipped + 「可更新 x」+ 版本与来源，
    /// 消息里明确「仅检查，未自动升级」。
    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn plugin_assessment_row_reports_update_without_upgrading() {
        let row = plugin_assessment_row(&assessment(
            "fixture",
            UpdateStatus::Updatable,
            Some(("1.0.0", "1.1.0", "custom", false)),
        ));
        let item = types::item(&row, 0);
        assert_eq!(item.provider, "fixture");
        assert_eq!(item.provider_label, "fixture");
        assert_eq!(item.status, "skipped");
        assert_eq!(item.change_label.as_deref(), Some("可更新 1.1.0"));
        assert_eq!(item.current_version.as_deref(), Some("1.0.0"));
        assert_eq!(item.latest_version.as_deref(), Some("1.1.0"));
        let message = item.message.unwrap_or_default();
        assert!(message.contains("1.1.0"));
        assert!(message.contains("custom"));
        assert!(message.contains("未自动升级"));
    }

    /// 非可更新状态各自有真实文案，绝不报成成功更新；均无版本候选字段。
    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn plugin_assessment_row_marks_non_updatable_states_honestly() {
        let cases = [
            (UpdateStatus::UpToDate, "已是最新"),
            (UpdateStatus::NotEnabled, "未启用"),
            (UpdateStatus::NotInCatalog, "未在目录中"),
            (UpdateStatus::UnverifiedCandidate, "待核验"),
            (UpdateStatus::UntrustedSource, "来源不可信"),
            (UpdateStatus::SnapshotMissing, "缺少快照"),
            (UpdateStatus::SnapshotStale, "快照过期"),
            (UpdateStatus::IdentityMismatch, "身份不匹配"),
            (UpdateStatus::CurrentUnverified, "需复核"),
            (UpdateStatus::Undetermined, "无法判定"),
        ];
        for (status, expected_label) in cases {
            let row = plugin_assessment_row(&assessment("fixture", status, None));
            let item = types::item(&row, 0);
            assert_eq!(item.status, "skipped", "{expected_label} 不应标成成功");
            assert_eq!(
                item.change_label.as_deref(),
                Some(expected_label),
                "状态 {status:?} 的结论标签"
            );
            assert!(item.message.is_some(), "{expected_label} 应带原因说明");
            assert!(item.latest_version.is_none());
        }
    }

    #[test]
    fn plugin_summary_uses_plugin_unit_and_metadata_message() {
        let metadata = types::item(
            &json!({
                "provider": "pluginCatalog",
                "providerLabel": "原生插件目录",
                "status": "refreshed",
                "message": "已刷新 1 个目录源；检查 1 个已安装插件，可更新 1 个（仅报告，不自动升级）",
            }),
            0,
        );
        let detail = Detail {
            run: types::Run {
                id: "r".into(),
                task_id: PLUGIN_CATALOG_CHECK.into(),
                source: "manual".into(),
                retry_of: None,
                started_at: 1,
                finished_at: Some(2),
                duration_ms: Some(1),
                status: "completed".into(),
                refreshed: 1,
                skipped: 1,
                failed: 0,
                total: 2,
                error: None,
                metadata: Some(metadata),
            },
            results: Vec::new(),
        };
        let text = summary(&detail);
        assert!(text.contains("成功 1 个插件，跳过 1，失败 0"));
        assert!(text.contains("仅报告，不自动升级"));
    }

    #[test]
    fn request_full_shapes() {
        let auto = Request::full(MODEL, false);
        assert_eq!(auto.source, "automatic");
        assert!(auto.metadata);
        let manual = Request::full(UPDATE_CHECK, true);
        assert_eq!(manual.source, "manual");
        assert!(!manual.metadata);
        let plugin = Request::full(PLUGIN_CATALOG_CHECK, true);
        assert_eq!(plugin.source, "manual");
        assert!(!plugin.metadata);
    }

    fn make_item(
        provider: &str,
        provider_label: &str,
        status: &str,
        message: Option<&str>,
    ) -> Item {
        types::item(
            &json!({
                "provider": provider,
                "providerLabel": provider_label,
                "status": status,
                "message": message,
            }),
            0,
        )
    }

    fn make_failure_detail(task_id: &str, results: Vec<Item>) -> Detail {
        let (refreshed, skipped, failed) = types::summary(&results);
        Detail {
            run: types::Run {
                id: "run-1".to_string(),
                task_id: task_id.to_string(),
                source: "automatic".to_string(),
                retry_of: None,
                started_at: 0,
                finished_at: Some(10),
                duration_ms: Some(10),
                status: types::status(refreshed, failed, None).to_string(),
                refreshed,
                skipped,
                failed,
                total: results.len(),
                error: None,
                metadata: None,
            },
            results,
        }
    }

    /// 失败详情只列前 3 项 + 总失败数，单行化且脱敏（对齐 A2A summary 行为）。
    #[test]
    fn summary_lists_up_to_three_failures_and_total_count() {
        let detail = make_failure_detail(
            MODEL,
            vec![
                make_item("p1", "OpenAI", "refreshed", None),
                make_item("p2", "", "failed", Some("HTTP 502")),
                make_item("p3", "Gemini", "failed", Some("   ")),
                make_item("p4", "Kiro", "failed", None),
                make_item("p5", "Qwen", "failed", Some("请求超时")),
            ],
        );
        let text = summary(&detail);
        assert!(text.starts_with("成功 1 家提供商，跳过 0，失败 4；失败详情："));
        assert!(text.contains("p2: HTTP 502"));
        assert!(text.contains("Gemini: 未知原因"));
        assert!(text.contains("Kiro: 未知原因"));
        // 第 4 个只体现在总数里
        assert!(!text.contains("Qwen"));
        assert!(text.ends_with("等共 4 项"));
    }

    #[test]
    fn summary_compacts_multiline_and_masks_credentials() {
        let long_reason = format!(
            "第一行报错\n   {}\n末尾",
            "上游网关返回异常状态码；".repeat(12)
        );
        let detail = make_failure_detail(
            MODEL,
            vec![
                make_item("p1", "ProviderA", "failed", Some(&long_reason)),
                make_item(
                    "p2",
                    "ProviderB",
                    "failed",
                    Some("Bearer secret-token-value\n连接重置"),
                ),
            ],
        );
        let text = summary(&detail);
        assert!(!text.contains('\n'));
        assert!(!text.contains("secret-token-value"));
        assert!(!text.contains("末尾"));
        assert!(text.contains("ProviderA: 第一行报错 上游网关返回异常状态码"));
        assert!(text.contains("ProviderB: [已隐藏凭证] 连接重置"));
    }

    #[test]
    fn summary_compacts_models_dev_metadata_failure() {
        let mut detail = make_failure_detail(MODEL, Vec::new());
        detail.run.metadata = Some(types::item(
            &json!({
                "provider": "models.dev",
                "providerLabel": "models.dev",
                "status": "failed",
                "message": format!("第一行\n{}", "元数据同步超时 ".repeat(20)),
            }),
            0,
        ));
        let text = summary(&detail);
        assert!(!text.contains('\n'));
        assert!(text.starts_with("成功 0 家提供商，跳过 0，失败 0；models.dev 更新失败：第一行 "));
        assert!(text.ends_with('…'));
    }

    /// 插件目录检查：有 metadata.message 时直接带出汇总（不重复拼计数）。
    #[test]
    fn summary_includes_account_for_plugin_failures() {
        let mut detail = make_failure_detail(
            PLUGIN_CATALOG_CHECK,
            vec![types::item(
                &json!({
                    "provider": "installedPlugins",
                    "providerLabel": "已安装插件更新检查",
                    "accountName": "catalog",
                    "status": "failed",
                    "message": "来源不可信，未评估更新",
                }),
                0,
            )],
        );
        detail.run.metadata = Some(types::item(
            &json!({
                "provider": "installedPlugins",
                "status": "refreshed",
                "count": 1,
                "message": "已安装插件更新检查（catalog）: 来源不可信，未评估更新",
            }),
            0,
        ));
        let text = summary(&detail);
        assert!(text.contains("失败 1"));
        assert!(text.contains("；已安装插件更新检查（catalog）: 来源不可信，未评估更新"));
    }

    #[test]
    fn summary_text_includes_metadata_failure() {
        let metadata = types::item(
            &json!({
                "provider": "models.dev",
                "status": "failed",
                "message": "HTTP 503",
            }),
            0,
        );
        let detail = Detail {
            run: types::Run {
                id: "r".into(),
                task_id: MODEL.into(),
                source: "manual".into(),
                retry_of: None,
                started_at: 1,
                finished_at: Some(2),
                duration_ms: Some(1),
                status: "failed".into(),
                refreshed: 0,
                skipped: 0,
                failed: 1,
                total: 1,
                error: None,
                metadata: Some(metadata),
            },
            results: Vec::new(),
        };
        let text = summary(&detail);
        assert!(text.contains("失败 1"));
        assert!(text.contains("models.dev 更新失败"));
    }

    fn failed_item(id: &str, invalid: bool, forced: bool) -> Item {
        let mut item = types::item(
            &json!({
                "provider": "openai_compatible",
                "accountId": id,
                "accountName": id,
                "status": "failed",
                "message": "boom",
                "invalid": invalid,
                "forced": forced,
            }),
            0,
        );
        item.id = id.to_string();
        item
    }

    fn detail_with(run_status: &str, results: Vec<Item>, metadata: Option<Item>) -> Detail {
        Detail {
            run: types::Run {
                id: "run-1".into(),
                task_id: MODEL.into(),
                source: "manual".into(),
                retry_of: None,
                started_at: 1,
                finished_at: Some(2),
                duration_ms: Some(1),
                status: run_status.into(),
                refreshed: 0,
                skipped: 0,
                failed: results.len(),
                total: results.len(),
                error: None,
                metadata,
            },
            results,
        }
    }

    #[test]
    fn retry_request_selects_failed_non_invalid_items() {
        let detail = detail_with(
            "partial",
            vec![
                failed_item("0", false, true),
                failed_item("1", true, false), // invalid 不重试
                failed_item("2", false, false),
            ],
            None,
        );
        let request = build_retry_request(&detail, None).unwrap();
        assert_eq!(request.retry_of.as_deref(), Some("run-1"));
        // 单条重试：只点名 itemId=2
        let request = build_retry_request(&detail, Some("2")).unwrap();
        assert_eq!(request.retry_of.as_deref(), Some("run-1"));
        // 只选中 invalid 项 → 无可重试
        assert!(build_retry_request(&detail, Some("1")).is_err());
        // 运行中的轮次拒绝重试
        assert!(build_retry_request(
            &detail_with("running", vec![failed_item("0", false, false)], None),
            None
        )
        .is_err());
    }

    #[test]
    fn retry_request_for_model_uses_metadata() {
        let metadata = types::item(
            &json!({ "provider": "models.dev", "status": "failed", "message": "HTTP 503" }),
            0,
        );
        let mut detail = detail_with("failed", Vec::new(), Some(metadata));
        detail.run.task_id = MODEL.into();
        let request = build_retry_request(&detail, None).unwrap();
        assert!(request.metadata);
        // 有 itemId 时不重试元数据（且没有失败明细 → 无可重试）
        assert!(build_retry_request(&detail, Some("0")).is_err());
        assert_eq!(request.providers, Some(Vec::new()));
    }

    #[test]
    fn retry_request_scopes_credential_and_model_targets() {
        let mut cred_a = failed_item("a1", false, false);
        cred_a.account_id = Some("acc-a1".into());
        let mut cred_invalid = failed_item("i1", true, false);
        cred_invalid.account_id = Some("acc-invalid".into());
        let mut cred_forced = failed_item("f1", false, true);
        cred_forced.account_id = Some("acc-f1".into());
        let mut detail = detail_with("failed", vec![cred_a, cred_invalid, cred_forced], None);
        detail.run.task_id = CREDENTIAL.into();

        let request = build_retry_request(&detail, None).unwrap();
        assert_eq!(
            request.account_ids,
            Some(vec!["acc-a1".to_string(), "acc-f1".to_string()])
        );
        assert_eq!(request.forced_account_ids, vec!["acc-f1".to_string()]);

        let single = build_retry_request(&detail, Some("f1")).unwrap();
        assert_eq!(single.account_ids, Some(vec!["acc-f1".to_string()]));
        assert_eq!(single.forced_account_ids, vec!["acc-f1".to_string()]);

        // 模型目录按失败渠道名收窄，且不连带刷新未失败的 models.dev 元数据
        let ch_a = types::item(&json!({ "provider": "chan-a", "status": "failed" }), 0);
        let ch_b = types::item(&json!({ "provider": "chan-b", "status": "failed" }), 1);
        let mut model_detail = detail_with("partial", vec![ch_a, ch_b], None);
        model_detail.run.task_id = MODEL.into();
        model_detail.run.metadata = Some(types::item(
            &json!({ "provider": "models.dev", "status": "refreshed" }),
            0,
        ));
        let model_retry = build_retry_request(&model_detail, Some("1")).unwrap();
        assert_eq!(model_retry.providers, Some(vec!["chan-b".to_string()]));
        assert!(!model_retry.metadata);
    }

    /// 版本检查的明细行经 `types::item` 归一后带上版本与变化摘要。
    #[test]
    fn update_check_item_carries_version_fields() {
        let item = types::item(
            &json!({
                "provider": "update",
                "providerLabel": "软件版本检查",
                "status": "refreshed",
                "currentVersion": "1.0.80",
                "latestVersion": "1.0.81",
                "changeLabel": "发现新版本",
            }),
            0,
        );
        assert_eq!(item.current_version.as_deref(), Some("1.0.80"));
        assert_eq!(item.latest_version.as_deref(), Some("1.0.81"));
        assert_eq!(item.status, "refreshed");
    }
}
