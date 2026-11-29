//! 两阶段限流器 — 借鉴 aisix-ratelimit/src/limiter.rs
//!
//! 阶段 1 — **预提交**，在上游请求发出前调用：
//! - 检查并发（获取槽位或失败）
//! - 检查并递增 RPS/RPM/RPH/RPD 计数器
//! - *仅检查* TPM/TPD（此时还不知道 token 消耗）
//!
//! 阶段 2 — **事后扣费**，在上游响应完成后调用：
//! - 将实际 token 数加到 TPM/TPD
//! - 保留本次请求计数（提交即视为请求成功）
//!
//! 返回的 Reservation 句柄在未调用 commit_tokens 就 drop 时自动回滚
//! 本次请求计数并释放并发槽位，确保错误路径不会泄漏。

#![allow(dead_code)] // 限流辅助读数（预留）
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;

use crate::ratelimit::clock::Clock;
use crate::ratelimit::error::RateLimitError;
use crate::ratelimit::store::local::LocalStore;
use crate::ratelimit::store::{RateLimit, RateStore, RequestCounts};

/// 单个 key 的当前窗口状态，由 Limiter::peek 返回。
/// 用于注入 x-ratelimit-* 响应头。
#[derive(Debug, Clone)]
pub struct RateLimitStatus {
    pub rpm_limit: Option<u64>,
    pub rpm_used: u64,
    pub rpm_reset_secs: u64,
    pub tpm_limit: Option<u64>,
    pub tpm_used: u64,
    pub tpm_reset_secs: u64,
    pub concurrency_limit: Option<u32>,
    pub in_flight: u32,
}

impl RateLimitStatus {
    pub fn rpm_remaining(&self) -> Option<u64> {
        self.rpm_limit.map(|lim| lim.saturating_sub(self.rpm_used))
    }
    pub fn tpm_remaining(&self) -> Option<u64> {
        self.tpm_limit.map(|lim| lim.saturating_sub(self.tpm_used))
    }
}

/// 两阶段限流器，基于共享或本地 RateStore。
pub struct Limiter {
    store: Arc<dyn RateStore>,
    /// 进程唯一预留 ID 前缀（`<uuid>:`），使并发 member 在多副本的
    /// 共享存储中全局唯一。
    member_prefix: String,
    seq: AtomicU64,
}

impl Limiter {
    /// 默认进程内限流器（内存 LocalStore）。
    pub fn new() -> Self {
        Self::with_store(Arc::new(LocalStore::new()))
    }

    /// 基于特定存储构建。
    pub fn with_store(store: Arc<dyn RateStore>) -> Self {
        Self {
            store,
            member_prefix: format!("{}:", uuid::Uuid::new_v4().simple()),
            seq: AtomicU64::new(0),
        }
    }

    /// 测试辅助：由可注入时钟驱动的本地存储。
    pub fn local_with_clock<C: Clock>(clock: C) -> Self {
        Self::with_store(Arc::new(LocalStore::with_clock(clock)))
    }

    fn next_member(&self) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("{}{n}", self.member_prefix)
    }

    /// 预提交阶段。返回 Reservation，必须通过 commit_tokens 完成
    /// 或 drop 以自动释放并发槽位。
    pub async fn pre_commit(
        &self,
        key: &str,
        limits: &RateLimit,
    ) -> Result<Reservation, RateLimitError> {
        let member = self.next_member();
        let counts = self.store.acquire(key, limits, &member).await?;
        Ok(Reservation {
            shared: Arc::new(ReservationShared {
                store: Arc::clone(&self.store),
                key: key.to_string(),
                member,
                counts,
                state: AtomicU8::new(STATE_RESERVED),
            }),
        })
    }

    /// 流式路径事后 token 记账：不经过 Reservation，直接加到 tpm/tpd。
    /// 当 tokens 为 0 时是空操作。
    pub fn add_tokens_post_stream(&self, key: &str, tokens: u64) {
        if tokens == 0 {
            return;
        }
        self.store.add_tokens(key, tokens);
    }

    /// 某 key 当前限流状态快照，用于注入 x-ratelimit-* 响应头。
    /// 返回 None 表示无有意义数据。只读 — 不影响任何计数器。
    pub async fn peek(&self, key: &str, limits: &RateLimit) -> Option<RateLimitStatus> {
        self.store.peek(key, limits).await
    }
}

impl Default for Limiter {
    fn default() -> Self {
        Self::new()
    }
}

/// 预留句柄。不调用 commit_tokens 就 drop 是安全的 — 并发槽位会释放，
/// 且本次 acquire 递增过的 RPM/RPH/RPD 计数会回滚（请求未成功，不该
/// 计入请求数）；commit_tokens / retain_counts 之后 drop 则只释放并发
/// 槽位、保留计数。
///
/// Clone 语义：克隆体共享同一份状态（`Arc<ReservationShared>`）。任一克隆
/// 进入 FINAL 即锁定请求计数，此后**任何**克隆 Drop 都不回滚；并发槽位由
/// 共享状态自身析构（恰好一次）时归还，不依赖哪个克隆最后 Drop。
///
/// 这样设计是因为流式路径会把 bundle 克隆进计费守卫（兜底提交走
/// `spawn`，可能在响应流 Drop 之后才跑）：若按「每个克隆各自回滚」，
/// 守卫抢先 Drop 会把已成功的请求计数退掉。
#[derive(Clone)]
pub struct Reservation {
    shared: Arc<ReservationShared>,
}

/// 预留状态：acquire 成功 → RESERVED；commit_tokens/retain_counts 后 → FINAL。
const STATE_RESERVED: u8 = 0;
const STATE_FINAL: u8 = 1;

struct ReservationShared {
    store: Arc<dyn RateStore>,
    key: String,
    member: String,
    /// acquire 实际递增的请求窗口（未 FINAL 时析构回滚）。
    counts: RequestCounts,
    /// FINAL = 本次请求已确定计入：commit 过（成功）或已交给流式守卫
    /// （请求已打到上游，计数不能再退）。非 FINAL 时析构回滚计数。
    state: AtomicU8,
}

impl Drop for ReservationShared {
    fn drop(&mut self) {
        // Arc 内层析构恰好发生一次，等价于「最后一个句柄 Drop」，
        // 且不受 drop 与 arc 计数读取之间的并发竞态影响（用
        // Arc::strong_count 判断会漏释放）。
        if self.state.load(Ordering::Acquire) == STATE_FINAL {
            // 已提交/已锁定：请求算成功，计数保留；只归还并发槽位。
            self.store.release(&self.key, &self.member);
        } else {
            // 未提交：请求在 commit 之前早退了，回滚请求计数并归还槽位。
            self.store.rollback_request_counts(&self.key, self.counts);
            self.store.release(&self.key, &self.member);
        }
    }
}

impl std::fmt::Debug for Reservation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reservation")
            .field("key", &self.shared.key)
            .field(
                "final",
                &(self.shared.state.load(Ordering::Relaxed) == STATE_FINAL),
            )
            .finish()
    }
}

impl Reservation {
    /// 事后扣费阶段。记录实际 token 消耗到 TPM/TPD；请求计数的去留由
    /// 本次 commit 决定（提交后 Drop 不再回滚）。
    pub async fn commit_tokens(self, tokens: u64) {
        // 先置位再记账：即使 commit 的 async 调用中途被取消，状态已是
        // FINAL，析构时不会把已成功请求的计数退掉（宁可多计不可少计）。
        self.shared.state.store(STATE_FINAL, Ordering::Release);
        self.shared
            .store
            .commit(&self.shared.key, tokens, &self.shared.member)
            .await;
    }

    /// 提前锁定请求计数（不记账 token）。
    ///
    /// 用于「请求已成功打到上游并开始出流，但 token 记账要等流结束」的
    /// 流式路径：此时 handler 持有的原件会先于流守卫释放，若不先置 FINAL，
    /// 原件析构会即时回滚计数，而后来的守卫兜底提交已经救不回来。
    pub fn retain_counts(&self) {
        self.shared.state.store(STATE_FINAL, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ratelimit::clock::TestClock;

    fn limits(rpm: Option<u64>, tpm: Option<u64>, concurrency: Option<u32>) -> RateLimit {
        RateLimit {
            rps: None,
            rpm,
            rph: None,
            rpd: None,
            tpm,
            tpd: None,
            concurrency,
        }
    }

    #[tokio::test]
    async fn rpm_caps_request_count_in_window() {
        let clock = TestClock::new(100);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(Some(2), None, None);

        let _r1 = limiter.pre_commit("k1", &l).await.unwrap();
        let _r2 = limiter.pre_commit("k1", &l).await.unwrap();
        let err = limiter.pre_commit("k1", &l).await.unwrap_err();
        match err {
            RateLimitError::Requests {
                retry_after_secs, ..
            } => {
                assert!(retry_after_secs > 0);
            }
            other => panic!("expected Requests, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn rpm_resets_after_window_rollover() {
        let clock = TestClock::new(100);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(Some(1), None, None);

        let _r1 = limiter.pre_commit("k1", &l).await.unwrap();
        assert!(limiter.pre_commit("k1", &l).await.is_err());

        // 跳到分钟边界之后
        clock.advance(61);
        let _r2 = limiter.pre_commit("k1", &l).await.unwrap();
    }

    #[tokio::test]
    async fn concurrency_limit_blocks_new_reservations() {
        let clock = TestClock::new(0);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(None, None, Some(2));

        let r1 = limiter.pre_commit("k1", &l).await.unwrap();
        let r2 = limiter.pre_commit("k1", &l).await.unwrap();
        assert!(matches!(
            limiter.pre_commit("k1", &l).await.unwrap_err(),
            RateLimitError::Concurrency,
        ));

        drop(r1);
        drop(r2);
    }

    #[tokio::test]
    async fn reservation_drop_releases_concurrency() {
        let clock = TestClock::new(0);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(None, None, Some(1));

        let r = limiter.pre_commit("k1", &l).await.unwrap();
        drop(r);
        let _r2 = limiter.pre_commit("k1", &l).await.unwrap();
    }

    /// 早退（未 commit 即 drop）必须回滚请求计数：反复被拒的流量不能吃光 RPM。
    #[tokio::test]
    async fn uncommitted_drop_rolls_back_request_counts() {
        let clock = TestClock::new(100);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(Some(2), None, None);

        // 一次「acquire 后早退」不占额度
        drop(limiter.pre_commit("k1", &l).await.unwrap());
        let _r1 = limiter.pre_commit("k1", &l).await.unwrap();
        let _r2 = limiter.pre_commit("k1", &l).await.unwrap();
        assert!(limiter.pre_commit("k1", &l).await.is_err());
    }

    /// commit 必须保留请求计数（成功请求仍计入），且完成后并发槽位仍释放。
    #[tokio::test]
    async fn committed_request_still_counts_after_drop() {
        let clock = TestClock::new(100);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(Some(1), Some(100), Some(1));

        limiter
            .pre_commit("k1", &l)
            .await
            .unwrap()
            .commit_tokens(0)
            .await;
        assert!(limiter.pre_commit("k1", &l).await.is_err());
    }

    /// 流式语义：先 retain_counts 再让原件先于守卫 drop，计数不能被退掉。
    #[tokio::test]
    async fn retain_counts_survives_earlier_drop() {
        let clock = TestClock::new(100);
        let limiter = Limiter::local_with_clock(clock.clone());
        let l = limits(Some(1), Some(100), None);

        let original = limiter.pre_commit("k1", &l).await.unwrap();
        // 守卫持有一份克隆，随后补交 token
        let guard = original.clone();
        // handler 在开始出流时锁定计数
        original.retain_counts();
        drop(original);

        // 计数已锁定：新请求被 RPM 拒
        assert!(limiter.pre_commit("k1", &l).await.is_err());
        guard.commit_tokens(7).await;
        // 守卫提交不改变「本次已计入」的事实
        assert!(limiter.pre_commit("k1", &l).await.is_err());
    }
}
