//! 5 段 Cron 定时计划与 IANA 时区校验、下次执行时间计算。
//!
//! 对齐 Agent2API `core/task_plugins/cron_schedule.rs`：`validate_cron` 只接受
//! 标准 5 段（分 时 日 月 周），`validate_timezone` 用 chrono-tz 校验 IANA 名称，
//! `next_run_ms` 按任务时区计算下一次触发的 UTC 毫秒时间戳。

use std::str::FromStr;

use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use croner::Cron;

/// 默认时区（与上游一致）。
pub const DEFAULT_TIMEZONE: &str = "Asia/Shanghai";

/// 校验并归一 IANA 时区名（空串 → 默认时区）。
pub fn validate_timezone(raw: &str) -> Result<String, String> {
    let tz_name = raw.trim();
    let tz_name = if tz_name.is_empty() {
        DEFAULT_TIMEZONE
    } else {
        tz_name
    };
    tz_name
        .parse::<Tz>()
        .map(|_| tz_name.to_string())
        .map_err(|_| format!("无效时区：{tz_name}"))
}

/// 校验并归一 5 段 Cron 表达式（空白折叠为单空格）。
pub fn validate_cron(raw: &str) -> Result<String, String> {
    let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let parts: Vec<&str> = normalized.split(' ').filter(|s| !s.is_empty()).collect();
    if parts.len() != 5 {
        return Err("定时计划必须是 5 段 Cron 表达式（分 时 日 月 周）".to_string());
    }
    Cron::from_str(&normalized).map_err(|error| format!("定时计划格式无效：{error}"))?;
    Ok(normalized)
}

/// 计算 `after_ms` 之后的下一次触发时间（UTC 毫秒时间戳）。
pub fn next_run_ms(cron_expr: &str, timezone: &str, after_ms: i64) -> Result<i64, String> {
    let expr = validate_cron(cron_expr)?;
    let tz_name = validate_timezone(timezone)?;
    let tz: Tz = tz_name
        .parse()
        .map_err(|_| format!("无效时区：{tz_name}"))?;
    let cron = Cron::from_str(&expr).map_err(|error| format!("定时计划格式无效：{error}"))?;
    let base_utc = DateTime::<Utc>::from_timestamp_millis(after_ms).unwrap_or_else(Utc::now);
    let base_tz = base_utc.with_timezone(&tz);
    let next = cron
        .find_next_occurrence(&base_tz, false)
        .map_err(|error| format!("无法计算下次执行时间：{error}"))?;
    Ok(next.timestamp_millis())
}

/// 预览接下来 `count` 次执行时间（上限 10 次）。
pub fn preview_next_runs(
    cron_expr: &str,
    timezone: &str,
    count: usize,
) -> Result<Vec<i64>, String> {
    let mut cursor = crate::task_plugins::now_ms();
    let mut list = Vec::with_capacity(count.min(10));
    for _ in 0..count.min(10) {
        let next = next_run_ms(cron_expr, timezone, cursor)?;
        list.push(next);
        cursor = next;
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_five_field_cron() {
        assert!(validate_cron("*/15 * * * *").is_ok());
        assert!(validate_cron("bad cron").is_err());
        assert_eq!(validate_cron("0   9  *  *  *").unwrap(), "0 9 * * *");
    }

    #[test]
    fn validates_timezone() {
        assert_eq!(validate_timezone("").unwrap(), DEFAULT_TIMEZONE);
        assert_eq!(validate_timezone("UTC").unwrap(), "UTC");
        assert!(validate_timezone("Mars/Olympus").is_err());
    }

    #[test]
    fn next_run_is_after_base() {
        let base = 1_700_000_000_000;
        let next = next_run_ms("0 9 * * *", "Asia/Shanghai", base).expect("next run");
        assert!(next > base);
    }

    #[test]
    fn preview_returns_monotonic_sequence() {
        let runs = preview_next_runs("0 9 * * *", "UTC", 3).expect("preview");
        assert_eq!(runs.len(), 3);
        assert!(runs[1] > runs[0] && runs[2] > runs[1]);
    }
}
