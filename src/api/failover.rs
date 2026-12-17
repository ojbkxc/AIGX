//! failover 的总预算与候选数上限（连接稳定性）。
//!
//! 数据面 failover 循环会按优先级依次尝试候选渠道；每个流式尝试最多等
//! `sse_first_event_deadline()`（默认 30s）才判上游挂起。候选多且都挂时，
//! 单个用户请求会在多个渠道上串行挂住数分钟，客户端体感为「卡死」。
//!
//! 本模块给出统一的判据：**最多尝试 N 个候选** + **总时间预算**。
//! Anthropic（`api/anthropic.rs`）与 OpenAI（`api/openai/chat.rs`、
//! `api/openai/responses.rs`）两侧 failover 循环共用，口径一致。

use std::{
    future::Future,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        OnceLock,
    },
    time::Duration,
};
use tokio::{
    sync::{Semaphore, SemaphorePermit},
    time::Instant,
};

/// 单次请求的 failover 最多尝试几个候选渠道（含第一个）。
///
/// 只尝试按 priority/weight 排序后的前 N 个；其余候选本轮不尝试。
/// 取 5：覆盖多渠道路由的常见冗余度，同时把最坏等待收敛到 5 个首事件窗口内。
pub const FAILOVER_MAX_ATTEMPTS: usize = 5;

/// failover 循环的总时间预算（从循环开始计）的**地板值**。
///
/// 取 90s：覆盖「前几个候选各撞一次首事件超时」的常见情况，又不至于让单个
/// 请求无限期挂住。所有接入点在尝试新候选前检查预算；Responses 同时约束
/// 正在等待首个可用响应的候选。已经交付的流不受影响（流空闲由 bridge 层负责）。
///
/// **它不是实际预算**：实际预算见 [`default_total_budget`]——首个候选的等待
/// 窗口是可配的（`sse_first_event_deadline`，默认 30s），固定 90s 会在
/// 「5 个候选 × 30s = 150s」的情况下于第 3 个候选后提前截断，让
/// [`FAILOVER_MAX_ATTEMPTS`] 这个「5」名不副实。
pub const FAILOVER_TOTAL_BUDGET: Duration = Duration::from_secs(90);

/// 实际总预算：`max(地板 90s, 候选上限 × 当前最大首事件窗口)`。
///
/// 两个上限（候选数 / 总时长）必须**同源**，否则会互相掩盖：配置把首事件
/// 窗口调到 60s 时，固定 90s 预算只够试 1 个候选就耗尽，用户在面板上改的
/// 「最多尝试 5 个」不可能生效，而且现场只看到「预算耗尽」，看不出是被谁截断。
///
/// provider 级窗口（Gemini/Vertex）调大时按**最大**候选窗口重算：否则部分
/// 候选的窗口被固定预算提前截断（`bridge::max_first_event_deadline`）。
pub fn default_total_budget() -> Duration {
    total_budget_for(crate::bridge::max_first_event_deadline())
}

/// 预算算术的纯函数（单测钉住；`default_total_budget` 只负责取快照）。
pub(crate) fn total_budget_for(per_attempt: Duration) -> Duration {
    let needed = per_attempt.saturating_mul(FAILOVER_MAX_ATTEMPTS as u32);
    FAILOVER_TOTAL_BUDGET.max(needed)
}

/// Reserve a small, bounded opportunity for a compatible backup after a
/// full non-streaming attempt. Do not multiply the entire body timeout by
/// the number of candidates.
fn nonstream_total_budget(body_window: Duration, startup_window: Duration) -> Duration {
    let backup_headroom = body_window.min(startup_window).min(Duration::from_secs(30));
    total_budget_for(startup_window).max(body_window.saturating_add(backup_headroom))
}

type StartupWindows = std::collections::HashMap<String, std::collections::HashMap<String, u64>>;

fn first_event_windows() -> &'static StartupWindows {
    static WINDOWS: OnceLock<StartupWindows> = OnceLock::new();
    WINDOWS.get_or_init(|| {
        std::env::var("AIGX_FAILOVER_FIRST_EVENT_MS")
            .ok()
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default()
    })
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ManagedGatewayWindow {
    stream: Option<u64>,
    nonstream: Option<u64>,
}

type ManagedGatewayWindows = std::collections::HashMap<String, ManagedGatewayWindow>;

/// Cap pre-commit work on a deliberately configured gateway. This does not
/// promise cancellation of a remote gateway's internal work.
pub(crate) fn managed_gateway_window(
    channel: Option<&crate::channel::Channel>,
    stream: bool,
    nominal: Duration,
) -> Duration {
    let Some(channel) = channel.filter(|channel| {
        channel.failure_policy == crate::channel::ChannelFailurePolicy::UpstreamManaged
    }) else {
        return nominal;
    };
    static WINDOWS: OnceLock<ManagedGatewayWindows> = OnceLock::new();
    let windows = WINDOWS.get_or_init(|| {
        std::env::var("AIGX_MANAGED_GATEWAY_WINDOW_MS")
            .ok()
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default()
    });
    limit_managed_gateway_window(windows, &channel.id, stream, nominal)
}

fn limit_managed_gateway_window(
    windows: &ManagedGatewayWindows,
    channel_id: &str,
    stream: bool,
    nominal: Duration,
) -> Duration {
    let Some(window) = windows.get(channel_id) else {
        return nominal;
    };
    let configured = if stream {
        window.stream
    } else {
        window.nonstream
    };
    configured
        .filter(|ms| (500..=300_000).contains(ms))
        .map_or(nominal, |ms| nominal.min(Duration::from_millis(ms)))
}

fn recovery_pool() -> Option<&'static Semaphore> {
    static POOL: OnceLock<Option<Semaphore>> = OnceLock::new();
    POOL.get_or_init(|| {
        std::env::var("AIGX_FAILOVER_RECOVERY_CONCURRENCY")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|limit| (1..=4096).contains(limit))
            .map(Semaphore::new)
    })
    .as_ref()
}

/// A gateway deadline is not necessarily evidence that an upstream is unhealthy:
/// the last candidate may have inherited only a sliver of the request budget.
#[derive(Debug)]
pub(crate) struct CandidateDeadline {
    pub(crate) request_budget_exhausted: bool,
    pub(crate) early_cutover: bool,
    wait: Duration,
}

impl CandidateDeadline {
    pub(crate) fn into_bridge_error(self) -> crate::bridge::BridgeError {
        crate::bridge::BridgeError::Timeout {
            elapsed_ms: self.wait.as_millis() as u64,
            cause: if self.request_budget_exhausted {
                "gateway failover deadline reached before the response"
            } else if self.early_cutover {
                "gateway moved to an eligible backup after the configured first-event window"
            } else {
                "upstream did not produce a response within its initial window"
            }
            .into(),
        }
    }
}

/// failover 预算状态：记录循环起点与已尝试次数。
#[derive(Debug)]
pub struct FailoverBudget {
    started: Instant,
    attempts: usize,
    // run_candidate borrows the deadline while its future reserves retries.
    recoveries: AtomicUsize,
    retried_same_channel: AtomicBool,
    recovery_lease: parking_lot::Mutex<Option<SemaphorePermit<'static>>>,
    max_attempts: usize,
    total_budget: Duration,
}

impl FailoverBudget {
    /// 用默认口径（[`FAILOVER_MAX_ATTEMPTS`] / [`default_total_budget`]）新建。
    pub fn new() -> Self {
        Self::with_limits(FAILOVER_MAX_ATTEMPTS, default_total_budget())
    }

    /// Snapshot the overall deadline and per-candidate non-streaming window together.
    pub(crate) fn for_nonstream() -> (Self, Duration) {
        let window = crate::bridge::nonstream_request_timeout();
        (Self::for_complete_response(window), window)
    }

    /// Preserve one caller-supplied response window and leave bounded backup headroom.
    pub(crate) fn for_complete_response(window: Duration) -> Self {
        let total = nonstream_total_budget(window, crate::bridge::max_first_event_deadline());
        Self::with_limits(FAILOVER_MAX_ATTEMPTS, total)
    }

    /// 显式指定上限（单测 / 未来可配置化用）。
    pub fn with_limits(max_attempts: usize, total_budget: Duration) -> Self {
        Self {
            started: Instant::now(),
            attempts: 0,
            recoveries: AtomicUsize::new(0),
            retried_same_channel: AtomicBool::new(false),
            recovery_lease: parking_lot::Mutex::new(None),
            max_attempts: max_attempts.max(1),
            total_budget,
        }
    }

    /// 是否还允许再尝试一个候选渠道。
    ///
    /// 调用方在进入每次候选尝试前判断；返回 false 时应停止 failover，
    /// 把 `last_error` 按既有失败路径返回。
    pub fn can_attempt(&self) -> bool {
        self.attempts() < self.max_attempts && self.started.elapsed() < self.total_budget
    }

    /// 记录一次候选尝试，返回记录后是否还能继续（false = 已达上限）。
    pub fn record_attempt(&mut self) -> bool {
        self.attempts += 1;
        self.can_attempt()
    }

    fn claim_recovery_capacity(&self, pool: Option<&'static Semaphore>) -> bool {
        let Some(pool) = pool else { return true };
        let mut lease = self.recovery_lease.lock();
        if lease.is_some() {
            return true;
        }
        match pool.try_acquire() {
            Ok(permit) => {
                *lease = Some(permit);
                crate::metrics::global().record_recovery_capacity(true);
                true
            }
            Err(_) => {
                crate::metrics::global().record_recovery_capacity(false);
                false
            }
        }
    }

    /// First dispatches remain independent of the optional recovery pool.
    /// A denied recovery does not queue, consume a provider quota, or alter
    /// the classification of the error already received.
    pub(crate) fn try_start_candidate(&mut self) -> bool {
        if !self.can_attempt() {
            return false;
        }
        if self.attempts() > 0 && !self.claim_recovery_capacity(recovery_pool()) {
            tracing::debug!("retry concurrency limit prevented another attempt");
            return false;
        }
        self.record_attempt();
        true
    }

    /// Exact channel/model opt-in. Only shorten once per request and only if
    /// a distinct eligible backup exists and recovery capacity is reserved.
    pub(crate) fn fast_window(
        &self,
        channel: Option<&str>,
        model: &str,
        nominal: Duration,
        eligible: impl FnOnce() -> bool,
    ) -> Option<Duration> {
        self.fast_window_for_route(first_event_windows(), channel, model, nominal, eligible)
    }

    fn fast_window_for_route(
        &self,
        windows: &StartupWindows,
        channel: Option<&str>,
        model: &str,
        nominal: Duration,
        eligible: impl FnOnce() -> bool,
    ) -> Option<Duration> {
        if self.attempts() != 1 || !self.can_attempt() {
            return None;
        }
        let ms = *windows.get(channel?)?.get(model)?;
        if !(500..=30_000).contains(&ms) {
            return None;
        }
        let window = Duration::from_millis(ms);
        (window < nominal
            && self.remaining() > window + Duration::from_millis(500)
            && eligible()
            && self.claim_recovery_capacity(recovery_pool()))
        .then_some(window)
    }

    /// Protected channels share the outer attempt cap and deadline. Never
    /// start a fresh timeout for a new credential or a pre-send retry.
    pub(crate) fn reserve_recovery(&self) -> bool {
        if !self.can_attempt() || !self.claim_recovery_capacity(recovery_pool()) {
            return false;
        }
        self.recoveries
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (self.attempts + n < self.max_attempts
                    && self.started.elapsed() < self.total_budget)
                    .then_some(n + 1)
            })
            .is_ok()
    }

    pub(crate) fn reserve_same_channel_retry(&self) -> bool {
        !self.retried_same_channel.swap(true, Ordering::Relaxed) && self.reserve_recovery()
    }

    pub fn attempts(&self) -> usize {
        self.attempts + self.recoveries.load(Ordering::Relaxed)
    }

    /// 预算剩余时间（耗尽后为 0）。
    pub fn remaining(&self) -> Duration {
        self.total_budget.saturating_sub(self.started.elapsed())
    }

    pub(crate) async fn run_stream_candidate<F, T>(
        &self,
        nominal: Duration,
        fast_window: Option<Duration>,
        attempt: F,
    ) -> Result<T, CandidateDeadline>
    where
        F: Future<Output = T>,
    {
        self.run_candidate(Some(fast_window.unwrap_or(nominal)), attempt)
            .await
            .map_err(|mut deadline| {
                deadline.early_cutover =
                    fast_window.is_some() && !deadline.request_budget_exhausted;
                deadline
            })
    }

    /// Apply both deadlines to pre-response work only; a returned stream is
    /// no longer managed by this timer. None keeps the bridge's own limit,
    /// while still enforcing the remaining overall request budget.
    pub(crate) async fn run_candidate<F, T>(
        &self,
        provider_window: Option<Duration>,
        attempt: F,
    ) -> Result<T, CandidateDeadline>
    where
        F: Future<Output = T>,
    {
        let now = Instant::now();
        let request_end = self.started + self.total_budget;
        let provider_end = provider_window.map(|window| now + window);
        let request_budget_exhausted = provider_end.is_none_or(|end| request_end <= end);
        let end = provider_end.map_or(request_end, |end| request_end.min(end));
        let missed = || CandidateDeadline {
            request_budget_exhausted,
            early_cutover: false,
            wait: if request_budget_exhausted {
                self.total_budget
            } else {
                end.saturating_duration_since(now)
            },
        };
        if now >= end {
            return Err(missed());
        }
        tokio::time::timeout_at(end, attempt)
            .await
            .map_err(|_| missed())
    }

    /// 因预算停止时给日志/错误用的一行说明。
    pub fn exhausted_reason(&self) -> String {
        format!(
            "failover budget exhausted after {} attempt(s) (max {} / {}ms)",
            self.attempts(),
            self.max_attempts,
            self.total_budget.as_millis()
        )
    }
}

impl Default for FailoverBudget {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_shares_attempts_and_deadline() {
        let mut budget = FailoverBudget::with_limits(4, Duration::from_secs(60));
        budget.record_attempt();
        budget.record_attempt();
        assert!(budget.reserve_same_channel_retry());
        assert!(!budget.reserve_same_channel_retry());
        assert!(budget.reserve_recovery());
        assert!(!budget.reserve_recovery());
        assert!(!budget.can_attempt());
        assert_eq!(budget.attempts(), 4);
        let expired = FailoverBudget::with_limits(5, Duration::ZERO);
        assert!(!expired.reserve_recovery());
        assert!(!expired.reserve_same_channel_retry());
    }

    #[test]
    fn concurrent_recoveries_are_bounded_without_charging_initial_dispatch() {
        static POOL: Semaphore = Semaphore::const_new(1);
        let mut first = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let mut second = FailoverBudget::with_limits(5, Duration::from_secs(10));
        assert!(first.try_start_candidate());
        assert!(first.claim_recovery_capacity(Some(&POOL)));
        assert!(first.claim_recovery_capacity(Some(&POOL)));
        assert!(second.try_start_candidate());
        assert!(!second.claim_recovery_capacity(Some(&POOL)));
        drop(first);
        assert!(second.claim_recovery_capacity(Some(&POOL)));
    }

    #[test]
    fn managed_gateway_windows_are_exact_optional_and_only_shorten() {
        let windows: ManagedGatewayWindows = serde_json::from_str(
            r#"{"route":{"stream":1000,"nonstream":8000},"invalid":{"stream":499,"nonstream":300001},"only-stream":{"stream":600}}"#,
        )
        .unwrap();
        let nominal = Duration::from_secs(10);
        assert_eq!(
            limit_managed_gateway_window(&windows, "route", true, nominal),
            Duration::from_secs(1)
        );
        assert_eq!(
            limit_managed_gateway_window(&windows, "route", false, nominal),
            Duration::from_secs(8)
        );
        let short = Duration::from_millis(750);
        assert_eq!(
            limit_managed_gateway_window(&windows, "route", true, short),
            short
        );
        for (channel, stream) in [
            ("other", true),
            ("invalid", true),
            ("invalid", false),
            ("only-stream", false),
        ] {
            assert_eq!(
                limit_managed_gateway_window(&windows, channel, stream, nominal),
                nominal
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn managed_gateway_window_drops_uncommitted_attempt_but_not_committed_body() {
        use futures::StreamExt;

        struct NotifyOnDrop(std::sync::Arc<AtomicBool>);
        impl Drop for NotifyOnDrop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        let windows: ManagedGatewayWindows =
            serde_json::from_str(r#"{"gateway":{"stream":600}}"#).unwrap();
        let window =
            limit_managed_gateway_window(&windows, "gateway", true, Duration::from_secs(30));
        let budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let dropped = std::sync::Arc::new(AtomicBool::new(false));
        let guard = NotifyOnDrop(dropped.clone());
        let miss = budget
            .run_stream_candidate(window, None, async move {
                let _guard = guard;
                std::future::pending::<()>().await;
            })
            .await
            .unwrap_err();
        assert!(!miss.early_cutover);
        assert_eq!(miss.wait, window);
        assert!(dropped.load(Ordering::Relaxed));

        let body = budget
            .run_stream_candidate(window, None, async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                futures::stream::once(async {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    "delivered"
                })
            })
            .await
            .unwrap();
        assert_eq!(body.collect::<Vec<_>>().await, ["delivered"]);
    }

    #[test]
    fn fast_window_is_exact_and_only_with_an_eligible_backup() {
        let windows: StartupWindows =
            serde_json::from_str(r#"{"route-1":{"text":900,"too-short":100,"slower":20000}}"#)
                .unwrap();
        let mut budget = FailoverBudget::with_limits(5, Duration::from_secs(20));
        let nominal = Duration::from_secs(10);
        assert_eq!(
            budget.fast_window_for_route(&windows, Some("route-1"), "text", nominal, || true),
            None
        );
        assert!(budget.try_start_candidate());
        assert_eq!(
            budget.fast_window_for_route(&windows, Some("route-1"), "text", nominal, || true),
            Some(Duration::from_millis(900))
        );
        assert_eq!(
            budget.fast_window_for_route(&windows, Some("route-1"), "text", nominal, || false),
            None
        );
        for (route, model) in [
            (Some("different-route"), "text"),
            (None, "text"),
            (Some("route-1"), "other"),
            (Some("route-1"), "too-short"),
            (Some("route-1"), "slower"),
        ] {
            assert_eq!(
                budget.fast_window_for_route(&windows, route, model, nominal, || true),
                None
            );
        }
        assert!(budget.try_start_candidate());
        assert_eq!(
            budget.fast_window_for_route(&windows, Some("route-1"), "text", nominal, || true),
            None
        );
    }

    #[tokio::test(start_paused = true)]
    async fn soft_first_event_deadline_is_separate_from_total_exhaustion() {
        let budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        let fast = Some(Duration::from_secs(1));
        let idle = std::future::pending::<()>();
        let miss = budget
            .run_stream_candidate(Duration::from_secs(8), fast, idle)
            .await
            .unwrap_err();
        assert!(miss.early_cutover);
        assert!(!miss.request_budget_exhausted);
        let idle = std::future::pending::<()>();
        let miss = budget
            .run_stream_candidate(Duration::from_secs(10), None, idle)
            .await
            .unwrap_err();
        assert!(miss.request_budget_exhausted);
        assert!(!miss.early_cutover);
    }

    #[test]
    fn defaults_allow_expected_attempts() {
        let budget = FailoverBudget::new();
        assert!(budget.can_attempt());
        assert_eq!(budget.attempts(), 0);
    }

    /// 两个上限必须同源：默认预算至少够把「候选上限」次尝试走完。
    #[test]
    fn default_budget_covers_every_candidate_attempt() {
        let per_attempt = crate::bridge::max_first_event_deadline();
        let needed = per_attempt.saturating_mul(FAILOVER_MAX_ATTEMPTS as u32);
        // 注意：format 字符串的参数捕获只支持标识符/路径，函数调用必须先在
        // 语句里求值（`{default_total_budget():?}` 是编译错误）。
        let budget = total_budget_for(per_attempt);
        assert!(
            budget >= needed,
            "预算 {budget:?} 必须 ≥ {FAILOVER_MAX_ATTEMPTS} × {per_attempt:?}",
        );
        assert!(
            default_total_budget() >= FAILOVER_TOTAL_BUDGET,
            "预算不得低于 90s 地板",
        );
    }

    /// F4：provider 级窗口调大后总预算按**最大**窗口重算（5 次尝试），
    /// 90s 地板不变——否则 Gemini 90s 窗口下「5 个候选」名不副实。
    #[test]
    fn total_budget_tracks_provider_deadline() {
        assert_eq!(
            total_budget_for(Duration::from_secs(1)),
            FAILOVER_TOTAL_BUDGET
        );
        assert_eq!(
            total_budget_for(Duration::from_secs(30)),
            Duration::from_secs(150)
        );
        assert_eq!(
            total_budget_for(Duration::from_secs(60)),
            Duration::from_secs(300)
        );
        assert_eq!(
            total_budget_for(Duration::from_secs(90)),
            Duration::from_secs(450)
        );
    }

    #[test]
    fn nonstream_headroom_preserves_body_window_without_multiplying_it() {
        assert_eq!(
            nonstream_total_budget(Duration::from_secs(300), Duration::from_secs(30)),
            Duration::from_secs(330),
        );
        assert_eq!(
            nonstream_total_budget(Duration::from_secs(60), Duration::from_secs(30)),
            Duration::from_secs(150),
        );
        assert_eq!(
            nonstream_total_budget(Duration::from_secs(3600), Duration::from_secs(60)),
            Duration::from_secs(3630),
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_nonstream_body_timeout_leaves_a_bounded_backup_opportunity() {
        let body = Duration::from_secs(300);
        let total = nonstream_total_budget(body, Duration::from_secs(30));
        let mut budget = FailoverBudget::with_limits(5, total);
        budget.record_attempt();
        let timeout = budget
            .run_candidate(Some(body), std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(!timeout.request_budget_exhausted);
        assert_eq!(timeout.wait, body);
        assert!(budget.can_attempt());

        budget.record_attempt();
        let result = budget
            .run_candidate(Some(body), async {
                tokio::time::sleep(Duration::from_secs(2)).await;
                "backup answer"
            })
            .await
            .unwrap();
        assert_eq!(result, "backup answer");

        budget.record_attempt();
        let timeout = budget
            .run_candidate(Some(body), std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(timeout.request_budget_exhausted);
        assert!(!budget.can_attempt());
    }

    #[tokio::test(start_paused = true)]
    async fn an_exact_deadline_tie_does_not_penalize_the_last_provider() {
        let window = Duration::from_secs(3);
        let budget = FailoverBudget::with_limits(2, window);
        let timeout = budget
            .run_candidate(Some(window), std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(timeout.request_budget_exhausted);
    }

    #[tokio::test(start_paused = true)]
    async fn slow_first_candidate_leaves_time_for_the_next_candidate() {
        let mut budget = FailoverBudget::with_limits(5, Duration::from_secs(10));
        budget.record_attempt();
        let first = budget
            .run_candidate(Some(Duration::from_secs(3)), async {
                tokio::time::sleep(Duration::from_secs(2)).await; // headers
                tokio::time::sleep(Duration::from_secs(2)).await; // useful SSE
                "late"
            })
            .await
            .unwrap_err();
        assert!(!first.request_budget_exhausted);
        assert_eq!(first.wait, Duration::from_secs(3));
        assert!(budget.can_attempt());

        budget.record_attempt();
        let second = budget
            .run_candidate(Some(Duration::from_secs(3)), async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                "answer"
            })
            .await
            .unwrap();
        assert_eq!(second, "answer");
        assert!(budget.remaining() >= Duration::from_secs(5));
    }

    #[tokio::test(start_paused = true)]
    async fn last_candidate_cannot_start_a_fresh_request_window() {
        let mut budget = FailoverBudget::with_limits(5, Duration::from_secs(5));
        budget.record_attempt();
        tokio::time::sleep(Duration::from_secs(4)).await;
        let timeout = budget
            .run_candidate(Some(Duration::from_secs(3)), std::future::pending::<()>())
            .await
            .unwrap_err();
        assert!(timeout.request_budget_exhausted);
        assert_eq!(timeout.into_bridge_error().http_status(), 504);
        assert_eq!(budget.remaining(), Duration::ZERO);
        assert!(!budget.can_attempt());
    }

    #[tokio::test(start_paused = true)]
    async fn expired_budget_does_not_poll_candidate() {
        let budget = FailoverBudget::with_limits(5, Duration::ZERO);
        let attempt = std::future::poll_fn(|_| -> std::task::Poll<()> {
            panic!("expired attempt was polled")
        });
        let result = budget.run_candidate(None, attempt).await;
        assert!(result.unwrap_err().request_budget_exhausted);
    }

    #[test]
    fn stops_after_max_attempts() {
        let mut budget = FailoverBudget::with_limits(2, Duration::from_secs(3600));
        assert!(budget.can_attempt());
        assert!(budget.record_attempt(), "第 1 次尝试后仍可继续");
        assert!(budget.can_attempt(), "第 2 次尝试前仍可");
        assert!(!budget.record_attempt(), "第 2 次后达到上限");
        assert!(!budget.can_attempt(), "达到候选上限后不得再尝试");
        assert_eq!(budget.attempts(), 2);
    }

    #[test]
    fn stops_when_total_budget_elapsed() {
        // 预算 0：首次判断即耗尽。
        let budget = FailoverBudget::with_limits(5, Duration::from_millis(0));
        assert!(!budget.can_attempt());
        assert_eq!(budget.remaining(), Duration::ZERO);
    }

    #[test]
    fn max_attempts_is_at_least_one() {
        let budget = FailoverBudget::with_limits(0, Duration::from_secs(1));
        assert!(budget.can_attempt(), "上限 0 按 1 处理，至少尝试一个候选");
    }

    #[test]
    fn exhausted_reason_mentions_limits() {
        let budget = FailoverBudget::with_limits(3, Duration::from_secs(1));
        let reason = budget.exhausted_reason();
        assert!(reason.contains("max 3"), "{reason}");
    }
}
