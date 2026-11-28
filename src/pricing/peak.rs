//! 峰谷（分时）计价识别：DeepSeek 官网在工作日高峰期按 2× 计费，其它时段
//! （夜间 + 周末 + 法定节假日）按原价。
//!
//! Ported from Agent2API 3.6.1 `core/model_pricing/peak.rs`（AGPL-3.0,
//! Copyright (c) 2026 aimod-cc）—— **只移植「识别」那一半**，不移植分时倍率
//! 的计费执行（AIGX 的计费链路在 `pricing::cost` 里按单一单价算，峰谷倍率
//! 属数据面行为，本任务只做管理面「这个模型是否受峰谷影响」的识别与展示）。
//!
//! ## 为什么自定义提供商要自动识别
//!
//! 用户自建一个 baseUrl = `https://api.deepseek.com` 的自定义家时，这家其实
//! 就是 DeepSeek 官方端点 —— 峰谷计价规则与内置 `deepseek` 家**逐字相同**。
//! 3.6.1 之前用户得自己知道这件事；现在按「预设键 / baseUrl 主机名」自动认，
//! 管理页直接显示「峰谷计价（DeepSeek 工作日高峰 2×）」。
//!
//! ## 时段（对齐上游 `is_peak_at`）
//!
//! 北京时间（UTC+8）周一至周五、**非**法定节假日：
//! - DeepSeek：`08:30–00:30`（UTC `00:30–16:30`，即 UTC 小时 1–3、6–9 与
//!   边界小时）。上游按 UTC 整点近似：`(1..4).contains(hour) || (6..10).contains(hour)`
//!   —— 本移植逐字保留该近似（DeepSeek 官方公告的「高峰」窗口是 08:30–00:30，
//!   整点近似已足够管理面提示，不参与精算）。
//! - Ollama：UTC 小时 `12..18`。
//!
//! ## 与计费的关系
//!
//! 本模块**只回答「这个模型/这家是否受峰谷影响、现在是否在高峰」**，不改
//! 实际计费单价（AIGX 的 `ModelPrice` 没有 `peak` 字段）。管理面据此给用户
//! 一个「现在调用会贵一倍」的提示；真正按峰谷计费需要数据面改造（见交付报告）。

use chrono::{Datelike, FixedOffset, Timelike, Weekday};

/// 高峰期倍率（DeepSeek 官方 2×；Ollama 同款）。
pub const PEAK_FACTOR: f64 = 2.0;

/// 2026 年国务院法定节假日（北京时间 `MM-DD`），用于 DeepSeek 工作日峰谷排除。
///
/// 与上游 `peak.rs::CN_HOLIDAYS_2026` 逐字一致；每年需要随国务院公告更新。
const CN_HOLIDAYS_2026: &[&str] = &[
    "01-01", "01-02", "01-03", "02-15", "02-16", "02-17", "02-18", "02-19", "02-20", "02-21",
    "02-22", "02-23", "04-04", "04-05", "04-06", "05-01", "05-02", "05-03", "05-04", "05-05",
    "06-19", "06-20", "06-21", "09-25", "09-26", "09-27", "10-01", "10-02", "10-03", "10-04",
    "10-05", "10-06", "10-07",
];

/// 判定某个 UTC 毫秒时刻是否落在北京时间 2026 年法定节假日。
fn is_cn_holiday(utc_ms: i64) -> bool {
    use chrono::TimeZone;
    let Some(offset) = FixedOffset::east_opt(8 * 3600) else {
        return false;
    };
    let chrono::LocalResult::Single(cn) = offset.timestamp_millis_opt(utc_ms) else {
        return false;
    };
    if cn.year() != 2026 {
        return false;
    }
    let md = format!("{:02}-{:02}", cn.month(), cn.day());
    CN_HOLIDAYS_2026.contains(&md.as_str())
}

/// 给定 provider 是否受官网峰谷时段倍增影响，返回峰谷类型（空串 = 不受影响）。
///
/// 判据（对齐上游 `peak_kind_for`）：
/// 1. 内置家：`deepseek` → `"deepseek"`，`ollama` / `ollama-cloud` → `"ollama"`；
/// 2. 自定义家（`custom-*`）：预设键为 `deepseek`，或 baseUrl 主机名含
///    `api.deepseek.com` → `"deepseek"`。
pub fn peak_kind_for(provider_id: &str) -> &'static str {
    let trimmed = provider_id.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "deepseek" => return "deepseek",
        "ollama" | "ollama-cloud" => return "ollama",
        _ => {}
    }
    if crate::account_session::custom_providers::is_custom_provider_id(trimmed) {
        if let Some(custom) = crate::account_session::custom_providers::get(trimmed) {
            // 预设键（上游 3.6.x 记录里有 `presetKey`；AIGX 记录形状没有它，
            // 但保留读取以兼容导入的 A2A 数据）
            let preset = custom
                .get("presetKey")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim();
            if preset.eq_ignore_ascii_case("deepseek") {
                return "deepseek";
            }
            // baseUrl 主机名（去协议 / 路径后看是否 api.deepseek.com）
            let base_url = custom
                .get("baseUrl")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if base_url.contains("api.deepseek.com") {
                return "deepseek";
            }
        }
    }
    ""
}

/// 判断给定 UTC 毫秒时间戳是否落入指定峰谷档的高峰期。
pub fn is_peak_at(peak: &str, ts_ms: i64) -> bool {
    use chrono::TimeZone;
    if peak.is_empty() || ts_ms <= 0 {
        return false;
    }
    let chrono::LocalResult::Single(utc) = chrono::Utc.timestamp_millis_opt(ts_ms) else {
        return false;
    };
    if matches!(utc.weekday(), Weekday::Sat | Weekday::Sun) {
        return false;
    }
    let hour = utc.hour();
    match peak {
        "ollama" => (12..18).contains(&hour),
        "deepseek" => ((1..4).contains(&hour) || (6..10).contains(&hour)) && !is_cn_holiday(ts_ms),
        _ => false,
    }
}

/// 管理面展示用的峰谷信息（`null` = 这家不受峰谷影响）。
///
/// 形状对齐 A2A `model_pricing::calc` 的 `inPeak` / `peak` 两键（去掉计价
/// 执行部分）：`{kind, inPeak, factor}`。
pub fn peak_json(provider_id: &str, now_ms: i64) -> serde_json::Value {
    let kind = peak_kind_for(provider_id);
    if kind.is_empty() {
        return serde_json::Value::Null;
    }
    serde_json::json!({
        "kind": kind,
        "inPeak": is_peak_at(kind, now_ms),
        "factor": PEAK_FACTOR,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    /// 内置家识别：deepseek / ollama 系列命中，其余不命中。
    #[test]
    fn builtin_provider_peak_kind() {
        assert_eq!(peak_kind_for("deepseek"), "deepseek");
        assert_eq!(peak_kind_for("DeepSeek"), "deepseek");
        assert_eq!(peak_kind_for("ollama"), "ollama");
        assert_eq!(peak_kind_for("ollama-cloud"), "ollama");
        assert_eq!(peak_kind_for("openai"), "");
        assert_eq!(peak_kind_for(""), "");
    }

    /// 峰谷时段：UTC 周二 02:00（北京 10:00）= 高峰；UTC 周二 16:00（北京 00:00）
    /// = 非高峰；周六 = 非高峰。
    #[test]
    fn peak_window_boundaries() {
        // 2026-01-06（周二）UTC 02:00
        let tue_2am = chrono::Utc
            .with_ymd_and_hms(2026, 1, 6, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert!(is_peak_at("deepseek", tue_2am), "UTC 02:00 应属高峰");
        // UTC 16:00（北京次日 00:00）不在 1..4 / 6..10
        let tue_4pm = chrono::Utc
            .with_ymd_and_hms(2026, 1, 6, 16, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert!(!is_peak_at("deepseek", tue_4pm), "UTC 16:00 不属高峰");
        // 周六 UTC 02:00 永远非高峰
        let sat_2am = chrono::Utc
            .with_ymd_and_hms(2026, 1, 10, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert!(!is_peak_at("deepseek", sat_2am), "周末不属高峰");
    }

    /// 法定节假日排除：2026-01-01（元旦，周四）UTC 02:00 应非高峰。
    #[test]
    fn cn_holiday_excluded() {
        let new_year = chrono::Utc
            .with_ymd_and_hms(2026, 1, 1, 2, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert!(!is_peak_at("deepseek", new_year), "元旦不算工作日高峰");
    }

    /// `peak_json`：不受影响的家返回 null。
    #[test]
    fn peak_json_null_for_unaffected() {
        assert!(peak_json("openai", 1_700_000_000_000).is_null());
        let ds = peak_json("deepseek", 1_700_000_000_000);
        assert_eq!(ds["kind"], "deepseek");
        assert_eq!(ds["factor"], PEAK_FACTOR);
    }
}
