//! 模型广场真实性能指标聚合（对照 new-api `pkg/perf_metrics`）。
//!
//! ── 数据来源只有一处：AIGX 真实请求日志 ─────────────────────────────
//! 每条样本来自 `RequestLog`（`status_code` / `latency_ms` / `first_response_ms` /
//! `output_tokens`），不引入任何估算、模拟或外部探针数据。口径：
//! - **只统计有终态状态码的日志**（`status_code > 0`）：老日志/未知终态不是证据；
//! - **成功** = `200 <= status_code < 400`（与日聚合 `status_code < 400` 同族，
//!   但把 0 排除在样本外）；
//! - `avg_latency_ms` = Σ latency_ms / request_count（毫秒）；
//! - `avg_ttft_ms` = Σ first_response_ms / 已捕获条数；**没有一条捕获到就是
//!   `None`**（不写 0 冒充）；
//! - `avg_tps` = Σ output_tokens / (Σ latency_ms / 1000)，仅统计「有输出 token 且
//!   有延迟」的请求。AIGX 日志只记端到端延迟、不单记解码时长，因此这是**端到端
//!   平均输出速率**，不是纯解码 TPS —— 字段语义在响应里同名暴露，不夸大；
//! - **样本不足**（`request_count < MIN_PERF_SAMPLES`）：`summary` 返回 `None`
//!   （JSON `null`）并带 `sufficient:false`，绝不拿 1~2 条样本算「平均」。
//!
//! 新-api 的 per-group 维度在 AIGX 请求日志里没有落用户分组（`RequestLog` 无
//! group 字段），因此本模块只提供全局维度；不伪造分组。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::log::RequestLog;

/// 汇总指标的最小样本数：少于它一律不输出 `summary`。
pub const MIN_PERF_SAMPLES: u64 = 5;
/// 查询窗口上限（小时）：30 天，与 new-api `queryWindow` 的 `24*30` 一致。
pub const MAX_PERF_HOURS: u32 = 24 * 30;
/// 缺省查询窗口（小时）。
pub const DEFAULT_PERF_HOURS: u32 = 24;

/// 性能聚合用的轻量样本（从 `RequestLog` 投影，测试直接构造）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PerfRecord {
    pub model: String,
    pub created_at: i64,
    pub latency_ms: u64,
    pub first_response_ms: Option<u64>,
    pub status_code: u16,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

impl PerfRecord {
    pub fn from_log(log: &RequestLog) -> Self {
        Self {
            model: log.model.clone(),
            created_at: log.created_at,
            latency_ms: log.latency_ms,
            first_response_ms: log.first_response_ms,
            status_code: log.status_code,
            input_tokens: log.input_tokens,
            output_tokens: log.output_tokens,
        }
    }

    /// 有终态状态码才算有效样本（0 = 未知/老日志，不参与任何统计）。
    pub fn has_terminal_status(&self) -> bool {
        self.status_code > 0
    }

    pub fn is_success(&self) -> bool {
        (200..400).contains(&self.status_code)
    }
}

/// 请求加权汇总（`request_count` 是样本数）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PerfSummary {
    pub avg_latency_ms: u64,
    /// 无 TTFT 样本时为 `None`（JSON null）。
    pub avg_ttft_ms: Option<u64>,
    /// 成功率（0–100，保留 2 位小数）。
    pub success_rate: f64,
    /// 端到端平均输出速率（token/s）；无可用样本时为 `None`。
    pub avg_tps: Option<f64>,
    pub request_count: u64,
}

/// 小时桶数据点（只输出有样本的桶，按 `ts` 升序）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PerfPoint {
    /// 桶起点（unix 秒，整点小时）。
    pub ts: i64,
    pub avg_latency_ms: u64,
    pub avg_ttft_ms: Option<u64>,
    pub success_rate: f64,
    pub avg_tps: Option<f64>,
    pub request_count: u64,
}

/// 汇总列表里的一行（只含样本充足的模型）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelPerfRow {
    pub model_name: String,
    pub request_count: u64,
    pub avg_latency_ms: u64,
    pub avg_ttft_ms: Option<u64>,
    pub success_rate: f64,
    pub avg_tps: Option<f64>,
}

/// 查询窗口 `[window_start, window_end]`（unix 秒，含两端）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PerfWindow {
    pub window_start: i64,
    pub window_end: i64,
}

/// 由 `now` 与 `hours`（钳到 1..=MAX_PERF_HOURS）算窗口。
pub fn perf_window(now: i64, hours: u32) -> PerfWindow {
    let hours = hours.clamp(1, MAX_PERF_HOURS);
    PerfWindow {
        window_start: now.saturating_sub(i64::from(hours) * 3600),
        window_end: now,
    }
}

#[derive(Debug, Clone, Default)]
struct PerfCounters {
    request_count: u64,
    success_count: u64,
    latency_sum_ms: u64,
    ttft_sum_ms: u64,
    ttft_count: u64,
    output_tokens: u64,
    generation_ms: u64,
}

impl PerfCounters {
    fn add(&mut self, record: &PerfRecord) {
        self.request_count += 1;
        if record.is_success() {
            self.success_count += 1;
        }
        self.latency_sum_ms = self.latency_sum_ms.saturating_add(record.latency_ms);
        if let Some(ttft) = record.first_response_ms {
            self.ttft_sum_ms = self.ttft_sum_ms.saturating_add(ttft);
            self.ttft_count += 1;
        }
        if record.output_tokens > 0 && record.latency_ms > 0 {
            self.output_tokens = self.output_tokens.saturating_add(record.output_tokens);
            self.generation_ms = self.generation_ms.saturating_add(record.latency_ms);
        }
    }

    /// 样本数达到 `min_samples` 才返回汇总；不足返回 `None`。
    fn to_summary(&self, min_samples: u64) -> Option<PerfSummary> {
        if self.request_count == 0 || self.request_count < min_samples {
            return None;
        }
        let avg_latency_ms = self.latency_sum_ms / self.request_count;
        let success_rate = round2(self.success_count as f64 / self.request_count as f64 * 100.0);
        let avg_ttft_ms = if self.ttft_count > 0 {
            Some(self.ttft_sum_ms / self.ttft_count)
        } else {
            None
        };
        let avg_tps = if self.generation_ms > 0 {
            Some(round2(
                self.output_tokens as f64 / (self.generation_ms as f64 / 1000.0),
            ))
        } else {
            None
        };
        Some(PerfSummary {
            avg_latency_ms,
            avg_ttft_ms,
            success_rate,
            avg_tps,
            request_count: self.request_count,
        })
    }

    fn to_point(&self, ts: i64) -> Option<PerfPoint> {
        self.to_summary(1).map(|summary| PerfPoint {
            ts,
            avg_latency_ms: summary.avg_latency_ms,
            avg_ttft_ms: summary.avg_ttft_ms,
            success_rate: summary.success_rate,
            avg_tps: summary.avg_tps,
            request_count: summary.request_count,
        })
    }
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/// 单模型详情聚合结果。
#[derive(Debug, Clone, PartialEq)]
pub struct ModelPerfResult {
    pub sample_size: u64,
    /// 样本不足（`sample_size < MIN_PERF_SAMPLES`）时为 `None`。
    pub summary: Option<PerfSummary>,
    pub series: Vec<PerfPoint>,
}

/// 聚合某模型在窗口内的真实性能（模型名大小写不敏感）。
pub fn model_perf(
    records: &[PerfRecord],
    model: &str,
    window_start: i64,
    window_end: i64,
) -> ModelPerfResult {
    let target = model.trim();
    let mut total = PerfCounters::default();
    let mut buckets: HashMap<i64, PerfCounters> = HashMap::new();
    if !target.is_empty() {
        for record in records {
            if !record.has_terminal_status() {
                continue;
            }
            if record.created_at < window_start || record.created_at > window_end {
                continue;
            }
            if !record.model.eq_ignore_ascii_case(target) {
                continue;
            }
            total.add(record);
            let bucket_ts = record.created_at - record.created_at.rem_euclid(3600);
            buckets.entry(bucket_ts).or_default().add(record);
        }
    }
    let mut series: Vec<PerfPoint> = buckets
        .into_iter()
        .filter_map(|(ts, counters)| counters.to_point(ts))
        .collect();
    series.sort_by_key(|point| point.ts);
    ModelPerfResult {
        sample_size: total.request_count,
        summary: total.to_summary(MIN_PERF_SAMPLES),
        series,
    }
}

/// 窗口内所有模型的汇总（只保留样本数 ≥ `min_samples` 的模型），按样本数降序、
/// 同数按模型名升序。
pub fn summary_all(
    records: &[PerfRecord],
    window_start: i64,
    window_end: i64,
    min_samples: u64,
) -> Vec<ModelPerfRow> {
    let mut groups: HashMap<String, (String, PerfCounters)> = HashMap::new();
    for record in records {
        if !record.has_terminal_status() {
            continue;
        }
        if record.created_at < window_start || record.created_at > window_end {
            continue;
        }
        let key = record.model.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        let entry = groups
            .entry(key)
            .or_insert_with(|| (record.model.trim().to_string(), PerfCounters::default()));
        entry.1.add(record);
    }
    let mut rows: Vec<ModelPerfRow> = groups
        .into_values()
        .filter_map(|(model_name, counters)| {
            counters
                .to_summary(min_samples)
                .map(|summary| ModelPerfRow {
                    model_name,
                    request_count: summary.request_count,
                    avg_latency_ms: summary.avg_latency_ms,
                    avg_ttft_ms: summary.avg_ttft_ms,
                    success_rate: summary.success_rate,
                    avg_tps: summary.avg_tps,
                })
        })
        .collect();
    rows.sort_by(|a, b| {
        b.request_count
            .cmp(&a.request_count)
            .then_with(|| a.model_name.cmp(&b.model_name))
    });
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(
        model: &str,
        created_at: i64,
        latency_ms: u64,
        ttft: Option<u64>,
        status: u16,
        output: u64,
    ) -> PerfRecord {
        PerfRecord {
            model: model.to_string(),
            created_at,
            latency_ms,
            first_response_ms: ttft,
            status_code: status,
            input_tokens: 10,
            output_tokens: output,
        }
    }

    #[test]
    fn insufficient_samples_never_fabricate_a_summary() {
        let records = vec![
            rec("m", 1_000, 100, Some(20), 200, 10),
            rec("m", 1_100, 200, Some(30), 500, 0),
        ];
        let result = model_perf(&records, "m", 0, 10_000);
        assert_eq!(result.sample_size, 2);
        assert!(
            result.summary.is_none(),
            "少于 5 条样本必须返回 null summary"
        );
        // 明细桶仍可看原始计数，但前端以 request_count 判定可信度。
        assert_eq!(result.series.len(), 1);
        assert_eq!(result.series[0].request_count, 2);
        assert_eq!(result.series[0].success_rate, 50.0);
    }

    #[test]
    fn summary_computes_real_metrics_and_omits_missing_ttft_tps() {
        let mut records = Vec::new();
        // 5 条样本：3 成功 2 失败；延迟 100..=500 → 平均 300；TTFT 只捕获 2 条 → 平均 25；
        // 输出 token 只在成功且有延迟的请求上算端到端速率。
        records.push(rec("M", 100, 100, Some(20), 200, 100));
        records.push(rec("m", 200, 200, Some(30), 200, 100));
        records.push(rec("M", 300, 300, None, 200, 100));
        records.push(rec("m", 400, 400, None, 500, 0));
        records.push(rec("M", 500, 500, None, 429, 0));
        let result = model_perf(&records, "m", 0, 1_000);
        assert_eq!(result.sample_size, 5);
        let summary = result.summary.expect("5 条样本应产出 summary");
        assert_eq!(summary.avg_latency_ms, 300);
        assert_eq!(summary.avg_ttft_ms, Some(25));
        assert_eq!(summary.success_rate, 60.0);
        // 300 tokens / ((100+200+300)ms/1000) = 500 tps（仅计有输出 token 的请求）
        assert_eq!(summary.avg_tps, Some(500.0));
        assert_eq!(summary.request_count, 5);
    }

    #[test]
    fn unknown_status_zero_is_excluded_from_samples() {
        let mut records: Vec<PerfRecord> = (0..5)
            .map(|i| rec("m", 1_000 + i, 100, None, 200, 10))
            .collect();
        records.push(rec("m", 2_000, 9_999, Some(9_999), 0, 99));
        let result = model_perf(&records, "m", 0, 10_000);
        assert_eq!(result.sample_size, 5, "status_code=0 的日志不得计入样本");
        assert_eq!(result.summary.unwrap().avg_latency_ms, 100);
    }

    #[test]
    fn missing_ttft_and_output_are_none_not_zero() {
        let records: Vec<PerfRecord> = (0..5)
            .map(|i| rec("m", 1_000 + i, 100, None, 200, 0))
            .collect();
        let summary = model_perf(&records, "m", 0, 10_000).summary.unwrap();
        assert_eq!(summary.avg_ttft_ms, None);
        assert_eq!(summary.avg_tps, None);
        assert_eq!(summary.success_rate, 100.0);
    }

    #[test]
    fn window_and_model_filters_apply() {
        let records = vec![
            rec("m", 100, 100, None, 200, 0),
            rec("m", 10_000, 100, None, 200, 0),
            rec("other", 500, 100, None, 200, 0),
        ];
        let result = model_perf(&records, "M", 0, 1_000);
        assert_eq!(result.sample_size, 1, "窗口外与其他模型不得计入");
    }

    #[test]
    fn series_buckets_by_hour_and_sorts_ascending() {
        let records = vec![
            rec("m", 3_700, 100, None, 200, 0),
            rec("m", 3_800, 200, None, 200, 0),
            rec("m", 100, 300, None, 200, 0),
        ];
        let result = model_perf(&records, "m", 0, 10_000);
        assert_eq!(result.series.len(), 2);
        assert_eq!(result.series[0].ts, 0);
        assert_eq!(result.series[0].avg_latency_ms, 300);
        assert_eq!(result.series[1].ts, 3600);
        assert_eq!(result.series[1].avg_latency_ms, 150);
        assert_eq!(result.series[1].request_count, 2);
    }

    #[test]
    fn summary_all_omits_models_below_min_samples_and_sorts() {
        let mut records: Vec<PerfRecord> = (0..5)
            .map(|i| rec("alpha", 1_000 + i, 100, None, 200, 0))
            .collect();
        records.extend((0..7).map(|i| rec("BETA", 1_000 + i, 200, None, 500, 0)));
        records.extend((0..2).map(|i| rec("tiny", 1_000 + i, 50, None, 200, 0)));
        let rows = summary_all(&records, 0, 10_000, MIN_PERF_SAMPLES);
        assert_eq!(rows.len(), 2, "tiny 样本不足必须被省略");
        assert_eq!(rows[0].model_name, "BETA");
        assert_eq!(rows[0].request_count, 7);
        assert_eq!(rows[0].success_rate, 0.0);
        assert_eq!(rows[1].model_name, "alpha");
        assert_eq!(rows[1].success_rate, 100.0);
    }

    #[test]
    fn perf_window_clamps_hours() {
        let window = perf_window(100_000, 0);
        assert_eq!(window.window_start, 100_000 - 3600);
        assert_eq!(window.window_end, 100_000);
        let window = perf_window(100_000, MAX_PERF_HOURS + 100);
        assert_eq!(
            window.window_start,
            100_000 - i64::from(MAX_PERF_HOURS) * 3600
        );
    }

    #[test]
    fn from_log_projects_real_fields() {
        let mut log = RequestLog::new();
        log.model = "gpt-x".to_string();
        log.latency_ms = 250;
        log.first_response_ms = Some(40);
        log.status_code = 200;
        log.input_tokens = 12;
        log.output_tokens = 34;
        let record = PerfRecord::from_log(&log);
        assert_eq!(record.model, "gpt-x");
        assert_eq!(record.latency_ms, 250);
        assert_eq!(record.first_response_ms, Some(40));
        assert_eq!(record.status_code, 200);
        assert_eq!(record.input_tokens, 12);
        assert_eq!(record.output_tokens, 34);
        assert!(record.is_success());
    }
}
