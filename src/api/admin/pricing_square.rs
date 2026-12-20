//! 模型广场：排序配置（`GET/PUT /api/pricing/model-square`）与真实性能指标
//! （`GET /api/pricing/perf-metrics`、`GET /api/pricing/perf-metrics/summary`）。
//!
//! 对照 new-api：
//! - `model_square_setting` + `service/model_square_order.go` → 排序设置与
//!   `model_order`（本文件 + [`crate::pricing::square`]）；
//! - `controller/perf_metrics.go` + `pkg/perf_metrics` → 延迟 / 成功率 / 吞吐
//!   （本文件 + [`crate::pricing::perf`]）。
//!
//! 诚实边界：
//! - 性能指标只从 AIGX 真实请求日志聚合；样本不足（< 5）时 `summary` 为 `null`
//!   并标 `sufficient:false`，汇总列表直接省略样本不足的模型；
//! - 排序用量优先读日聚合（`dailyagg`），聚合不可用时回退扫描请求日志窗口，
//!   超过扫描护栏时标 `sampled:true`；用量数值不随公开定价下发；
//! - 公开接口（登录可见）只返回调用者**客户可见**的模型（与 `/api/pricing/public`
//!   同一判据 `customer_visible`）；管理员看全集。

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

use super::super::openai::AppState;
use super::common::{error_response, update_admin_config, verify_admin, verify_user};
use crate::pricing::perf::{
    model_perf, perf_window, summary_all, PerfRecord, DEFAULT_PERF_HOURS, MAX_PERF_HOURS,
    MIN_PERF_SAMPLES,
};
use crate::pricing::square::{
    build_model_square_order, usage_from_daily, usage_from_logs, validate_model_square_setting,
    ModelSquareSetting, ModelUsageTotal, ALLOWED_SORT_DAYS,
};

/// 日志扫描护栏（与 `dashboard::cache_rates` 同款 2 万条上限）。
const LOG_SCAN_CAP: usize = 20_000;

/// 排序用量读取结果。
pub(crate) struct SquareUsage {
    pub totals: Vec<ModelUsageTotal>,
    /// 日志扫描触发护栏（只拿到最近 `LOG_SCAN_CAP` 条）：排序可能不完整。
    pub sampled: bool,
}

/// 读取最近 `days` 个报表日的真实用量（优先日聚合；不可用时扫日志窗口）。
pub(crate) fn load_model_square_usage(state: &AppState, days: u32) -> SquareUsage {
    let days = if ALLOWED_SORT_DAYS.contains(&days) {
        days
    } else {
        7
    };
    if state.log_store.daily.agg_available() {
        let today = crate::log::daily_agg::today_key();
        let from = crate::log::daily_agg::day_key_back(i64::from(days) - 1);
        let rows = state.log_store.daily.load_range(&from, &today);
        return SquareUsage {
            totals: usage_from_daily(&rows),
            sampled: false,
        };
    }
    let now = chrono::Utc::now().timestamp();
    let from_ts = now.saturating_sub(i64::from(days) * 86_400);
    let requests = &state.log_store.requests;
    let total = requests.count_window(from_ts, now).unwrap_or(0);
    let sampled = total > LOG_SCAN_CAP;
    let keys = requests
        .list_range_desc(from_ts, now, LOG_SCAN_CAP)
        .unwrap_or_default();
    let logs = requests.logs_by_keys(&keys);
    SquareUsage {
        totals: usage_from_logs(&logs),
        sampled,
    }
}

fn scan_perf_records(state: &AppState, from_ts: i64, to_ts: i64) -> (Vec<PerfRecord>, bool) {
    let requests = &state.log_store.requests;
    let total = requests.count_window(from_ts, to_ts).unwrap_or(0);
    let sampled = total > LOG_SCAN_CAP;
    let keys = requests
        .list_range_desc(from_ts, to_ts, LOG_SCAN_CAP)
        .unwrap_or_default();
    let logs = requests.logs_by_keys(&keys);
    let records = logs.iter().map(PerfRecord::from_log).collect();
    (records, sampled)
}

#[derive(Debug, Deserialize)]
pub struct PerfQuery {
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub hours: Option<String>,
}

/// 解析 `hours`：缺省 24；显式值必须是 1..=720 的整数，否则 400。
fn resolve_hours(raw: Option<&str>) -> Result<u32, String> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_PERF_HOURS);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_PERF_HOURS);
    }
    let parsed: u32 = trimmed
        .parse()
        .map_err(|_| format!("hours 必须是 1..={MAX_PERF_HOURS} 的整数"))?;
    if !(1..=MAX_PERF_HOURS).contains(&parsed) {
        return Err(format!("hours 必须在 1..={MAX_PERF_HOURS} 之间"));
    }
    Ok(parsed)
}

/// GET /api/pricing/perf-metrics?model=<name>&hours=24 —— 单模型真实性能详情（登录可见）。
pub async fn handle_pricing_perf_metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PerfQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let model = query
        .model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| error_response("缺少 model 查询参数", StatusCode::BAD_REQUEST))?;
    let hours = resolve_hours(query.hours.as_deref())
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    if !user.is_admin() && !super::super::openai::customer_visible(&state, &user.group, model) {
        return Err(error_response(
            "模型不存在或未对当前用户开放",
            StatusCode::NOT_FOUND,
        ));
    }
    let now = chrono::Utc::now().timestamp();
    let window = perf_window(now, hours);
    let (records, sampled) = scan_perf_records(&state, window.window_start, window.window_end);
    let result = model_perf(&records, model, window.window_start, window.window_end);
    Ok(Json(json!({
        "success": true,
        "data": {
            "model_name": model,
            "hours": hours,
            "window_start": window.window_start,
            "window_end": window.window_end,
            "min_samples": MIN_PERF_SAMPLES,
            "sample_size": result.sample_size,
            "sufficient": result.summary.is_some(),
            "sampled": sampled,
            "summary": result.summary,
            "series": result.series,
        }
    })))
}

/// GET /api/pricing/perf-metrics/summary?hours=24 —— 全部（客户可见）模型真实性能汇总。
pub async fn handle_pricing_perf_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<PerfQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let hours = resolve_hours(query.hours.as_deref())
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    let now = chrono::Utc::now().timestamp();
    let window = perf_window(now, hours);
    let (records, sampled) = scan_perf_records(&state, window.window_start, window.window_end);
    let mut rows = summary_all(
        &records,
        window.window_start,
        window.window_end,
        MIN_PERF_SAMPLES,
    );
    if !user.is_admin() {
        rows.retain(|row| {
            super::super::openai::customer_visible(&state, &user.group, &row.model_name)
        });
    }
    Ok(Json(json!({
        "success": true,
        "data": {
            "hours": hours,
            "window_start": window.window_start,
            "window_end": window.window_end,
            "min_samples": MIN_PERF_SAMPLES,
            "sampled": sampled,
            "models": rows,
        }
    })))
}

#[derive(Debug, Deserialize)]
pub struct ModelSquareUpdateRequest {
    #[serde(default)]
    pub sort_mode: Option<String>,
    #[serde(default)]
    pub sort_metric: Option<String>,
    #[serde(default)]
    pub sort_days: Option<u32>,
    #[serde(default)]
    pub sort_models: Option<Vec<String>>,
}

/// 管理端模型广场排序响应（设置 + 用量 + 排序结果）。
async fn square_payload(state: &AppState, setting: &ModelSquareSetting) -> Value {
    let available = super::super::openai::collect_available_models(state).await;
    let listed: HashSet<String> = available.into_iter().map(|(name, _)| name).collect();
    let usage = load_model_square_usage(state, setting.sort_days);
    let order = build_model_square_order(setting, &usage.totals, &listed);
    json!({
        "success": true,
        "data": {
            "setting": setting,
            "order": {
                "recommended": order.recommended,
                "requests": order.requests,
                "tokens": order.tokens,
            },
            "usage": usage.totals,
            "days": setting.sort_days,
            "sampled": usage.sampled,
        }
    })
}

/// GET /api/pricing/model-square —— 管理员读取模型广场排序设置、真实用量与排序预览。
pub async fn handle_get_model_square(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let config = state.config_manager.get().await;
    Ok(Json(square_payload(&state, &config.model_square).await))
}

/// PUT /api/pricing/model-square —— 管理员更新排序设置（支持部分字段；非法值 400 不落盘）。
pub async fn handle_put_model_square(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ModelSquareUpdateRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let updated = update_admin_config(&state, &headers, move |config| {
        let mut next = config.model_square.clone();
        if let Some(mode) = body.sort_mode {
            next.sort_mode = mode;
        }
        if let Some(metric) = body.sort_metric {
            next.sort_metric = metric;
        }
        if let Some(days) = body.sort_days {
            next.sort_days = days;
        }
        if let Some(models) = body.sort_models {
            next.sort_models = models;
        }
        let next = next.normalized();
        validate_model_square_setting(&next)?;
        config.model_square = next;
        Ok(())
    })
    .await?;
    Ok(Json(square_payload(&state, &updated.model_square).await))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hours_defaults_and_validates_range() {
        assert_eq!(resolve_hours(None), Ok(24));
        assert_eq!(resolve_hours(Some("")), Ok(24));
        assert_eq!(resolve_hours(Some(" 1 ")), Ok(1));
        assert_eq!(resolve_hours(Some("720")), Ok(720));
        assert!(resolve_hours(Some("0")).is_err());
        assert!(resolve_hours(Some("721")).is_err());
        assert!(resolve_hours(Some("-5")).is_err());
        assert!(resolve_hours(Some("abc")).is_err());
        assert!(resolve_hours(Some("24.5")).is_err());
    }
}
