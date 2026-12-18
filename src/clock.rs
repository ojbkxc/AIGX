//! 共享时钟辅助。
//!
//! 全仓多处曾各自定义 `now_ms()` / `now_ts()`（`altcha`、`dreamland`、
//! `model::catalog`、`maintenance::storage`、`guardrail::degrade`、
//! `scheduled_tasks::task_state`、`tool_services::image_jobs`、`update`、
//! `api::admin::system_info`、`agent::session`、`chat_session`、`storage::postgres`
//! 等）。它们语义一致：返回 Unix 纪元起的毫秒 / 秒数，系统时钟早于纪元时回落 0。
//! 统一收在此处，避免各模块重复实现、口径漂移。

use std::time::{SystemTime, UNIX_EPOCH};

/// 当前 Unix 毫秒时间戳（系统时钟异常时回落 0）。
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 当前 Unix 秒时间戳（系统时钟异常时回落 0）。
pub(crate) fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_are_positive_and_millis_consistent() {
        let ms = now_ms();
        let ts = now_ts();
        assert!(ts > 1_000_000_000, "now_ts should be after 2001, got {ts}");
        assert!(
            ms >= ts * 1000,
            "millis must dominate seconds: {ms} vs {ts}"
        );
    }
}
