//! 可插拔计数器后端 — 借鉴 aisix-ratelimit/src/store/mod.rs
//!
//! Limiter 只关心桶（一个 opaque key）和 RateLimit；计数器实际存在哪里
//! 由 RateStore 决定。
//!
//! - `local::LocalStore`：进程内内存计数器（DashMap + 固定窗口），默认后端。
//!
//! 两阶段对应 Limiter 的契约：
//! - **acquire**（请求路径，异步）：并发门控 + token 预检 + 请求计数递增，
//!   返回本次真正递增了哪些请求窗口（`RequestCounts`）
//! - **commit**（请求成功，异步）：事后扣 token（并发槽位由 Reservation
//!   Drop 统一归还，见下）
//! - **release** / **rollback_request_counts**（事后，同步）：Drop 时归还
//!   并发槽位 / 回滚未提交请求的计数，二者各自恰好生效一次
//! - **add_tokens**（事后，同步）：流式 SSE 完成后的 token 追加

use async_trait::async_trait;

use crate::ratelimit::error::RateLimitError;
use crate::ratelimit::limiter::RateLimitStatus;

pub mod local;

/// 窗口常量
pub(crate) const SECOND_SECS: u64 = 1;
pub(crate) const MINUTE_SECS: u64 = 60;
pub(crate) const HOUR_SECS: u64 = 60 * 60;
pub(crate) const DAY_SECS: u64 = 24 * 60 * 60;

/// 限流配置（简化版，参考 aisix_core::RateLimit）
#[derive(Debug, Clone, Default)]
pub struct RateLimit {
    /// 每秒请求数
    pub rps: Option<u64>,
    /// 每分钟请求数
    pub rpm: Option<u64>,
    /// 每小时请求数
    pub rph: Option<u64>,
    /// 每天请求数
    pub rpd: Option<u64>,
    /// 每分钟 token 数
    pub tpm: Option<u64>,
    /// 每天 token 数
    pub tpd: Option<u64>,
    /// 最大并发数
    pub concurrency: Option<u32>,
}

/// 一次 acquire 真正递增过的请求窗口集合。
///
/// 为什么需要它：`acquire` 成功即消耗窗口槽位，但请求可能在 `commit` 之前
/// 早退（未定价/分组无权/空 messages 等），此时必须把这次计数退还，否则
/// 垃圾流量会把 RPM 吃光。分层检查里「更紧的窗口已递增」也要原样记录，
/// 回滚时逐项对应，不能一刀切。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RequestCounts {
    pub rps: bool,
    pub rpm: bool,
    pub rph: bool,
    pub rpd: bool,
}

/// 持有桶计数器的后端。
///
/// `member` 是进程唯一的预留 ID，用于分布式后端追踪并发集合中的
/// 精确一个槽位；本地后端忽略它（in_flight 是普通计数器）。
///
/// `#[allow(clippy::double_must_use)]`：async_trait 宏生成的 `#[must_use]`
/// 与 Future 自带 must_use 重复（宏生成无法手改）。
#[allow(clippy::double_must_use)]
#[async_trait]
pub trait RateStore: Send + Sync + 'static {
    /// 预提交获取单个桶。原子地（每桶）：
    /// 门控并发、检查（但不递增）token 窗口、然后检查并递增每个请求窗口。
    /// 全有或全无：拒绝时什么都不递增，并发槽位也不占用。
    /// 成功时返回本次递增的窗口集合，供未提交的 Reservation 回滚。
    async fn acquire(
        &self,
        key: &str,
        limits: &RateLimit,
        member: &str,
    ) -> Result<RequestCounts, RateLimitError>;

    /// 事后扣费：将 `tokens` 加到 tpm/tpd 窗口。
    ///
    /// 并发槽位不在此归还——只由 Reservation 的 Drop 负责，保证「恰好释放
    /// 一次」不依赖 async 路径是否真的跑完（流式守卫的兜底提交走 spawn）。
    async fn commit(&self, key: &str, tokens: u64, member: &str);

    /// 释放并发槽位（不记录 token）。同步，可从 Drop 运行。
    fn release(&self, key: &str, member: &str);

    /// 回滚 acquire 时递增的请求窗口计数（请求未走到 commit 即早退）。
    /// 同步，可从 Drop 运行。窗口已滚动时回滚落在新窗口上是有界误差
    /// （固定窗口计数器 `decrement` 天然按当前窗口处理），可接受。
    fn rollback_request_counts(&self, key: &str, counts: RequestCounts);

    /// 流式事后 token 记账：只加 tpm/tpd（不改变并发）。同步，
    /// 可从同步 SSE 完成回调运行。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    fn add_tokens(&self, key: &str, tokens: u64);

    /// 只读快照，用于 x-ratelimit-* 响应头。返回 None 表示无有意义数据。
    async fn peek(&self, key: &str, limits: &RateLimit) -> Option<RateLimitStatus>;
}
