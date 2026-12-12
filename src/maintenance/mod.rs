// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 维护（模型目录刷新 / 软件版本检查）执行记录与排期。
//!
//! ── 分工 ────────────────────────────────────────────────────
//! `scheduled_tasks` 只决定「何时做」；本模块负责「做一次并留下完整记录」：
//!   · 模型目录刷新：调用 `scheduled_tasks::model_refresh_work`（models.dev +
//!     渠道清单 + 目录对账），逐启用渠道一条明细（成功 / 跳过 / 失败 + 条数），
//!     models.dev 汇总另记在 `run.metadata` 一条；
//!   · 软件版本检查：动作与排期都委托更新管理器，本模块只把结果写成一条记录。
//!
//! 排期状态仍委托 `scheduled_tasks::task_state`（租约 / 所有者 / 心跳 /
//! 失败退避）；执行记录落在 [`storage`]（FileStore KV，有界保留）。
//!
//! ── 手动执行与重试 ──────────────────────────────────────────
//! `/api/maintenance/run/{task}` 与自动任务走同一 `execute`；手动执行
//! **越过失败冷却**（Bypass）但不越过在途租约与最短请求间隔。重试按记录里
//! 的失败项点名重跑（`forced`）。

pub mod storage;
pub mod types;

use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::openai::AppState;
use crate::storage::FileStore;

use self::types::{Detail, Item};

pub const MODEL: &str = crate::scheduled_tasks::TASK_MODEL_REFRESH;
pub const UPDATE_CHECK: &str = crate::scheduled_tasks::TASK_UPDATE_CHECK;

/// 所有维护任务 id（`storage::latest()` / 维护总览遍历用）。
pub const ALL_TASKS: [&str; 2] = [MODEL, UPDATE_CHECK];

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
}

impl Request {
    pub fn full(task_id: &str, manual: bool) -> Self {
        Self {
            task_id: task_id.to_string(),
            source: if manual { "manual" } else { "automatic" },
            metadata: task_id == MODEL,
            retry_of: None,
        }
    }
}

pub fn is_maintenance_task(task_id: &str) -> bool {
    matches!(task_id, MODEL | UPDATE_CHECK)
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
    let mut text = format!(
        "成功 {} 项，跳过 {}，失败 {}",
        run.refreshed, run.skipped, run.failed
    );
    if let Some(metadata) = &run.metadata {
        match metadata.status.as_str() {
            "refreshed" => text.push_str(&format!(
                "；models.dev 已更新 {} 条",
                metadata.count.unwrap_or(0)
            )),
            "failed" => text.push_str(&format!(
                "；models.dev 更新失败：{}",
                metadata.message.as_deref().unwrap_or("未知原因")
            )),
            _ => (),
        }
    }
    text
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
    let Some(guard) = guard else {
        return Err("维护任务缺少租约".to_string());
    };
    let mut items: Vec<Item> = Vec::new();

    let work = crate::scheduled_tasks::model_refresh_work(state).await;
    // 逐启用渠道一条明细（成功 / 跳过 / 失败 + 条数）：模型目录刷新此前只留
    // 一条 models.dev 汇总，某家渠道连续 401 时界面上看不出是谁坏了。
    for (index, raw) in work.results.iter().enumerate() {
        items.push(types::item(raw, index));
    }
    let metadata = Some(types::item(
        &json!({
            "provider": "models.dev",
            "providerLabel": "models.dev",
            "status": if work.ok { "refreshed" } else { "failed" },
            "message": if work.ok { Value::Null } else { json!(&work.summary) },
            "count": work.count,
        }),
        0,
    ));
    // 明细计数 + models.dev 汇总共同决定这一轮成败：任一渠道失败仍是部分
    // 成功（不退避），全失败或元数据失败才退避。
    let (refreshed, hard_failed) = {
        let (item_refreshed, _, item_failed) = types::summary(&items);
        (item_refreshed, item_failed + if work.ok { 0 } else { 1 })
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
    // 模型刷新按整轮重跑（AIGX 的渠道级结果不是独立明细项）。
    launch_async(state, request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_constants_match_scheduled_tasks() {
        assert_eq!(MODEL, "modelRefresh");
        assert_eq!(UPDATE_CHECK, "updateCheck");
        assert_eq!(ALL_TASKS.len(), 2);
        for task in ALL_TASKS {
            assert!(is_maintenance_task(task), "{task} 应属维护任务");
        }
        assert!(!is_maintenance_task("logsAutoRefresh"));
        assert!(!is_maintenance_task("unknown"));
    }

    #[test]
    fn request_full_shapes() {
        let auto = Request::full(MODEL, false);
        assert_eq!(auto.source, "automatic");
        assert!(auto.metadata);
        let manual = Request::full(UPDATE_CHECK, true);
        assert_eq!(manual.source, "manual");
        assert!(!manual.metadata);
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
