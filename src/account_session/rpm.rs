//! 账号级内存滑动窗口请求速率限制器（RPM，对齐 Agent2API beta `9fca1fc2`
//! `core/upstream/rate_limiter.rs` 的 `AccountRateLimiter`）。
//!
//! ── 设计要点 ──────────────────────────────────────────────────
//! - **60 秒滑动窗口**：每个账号只保留最近 60 秒内已准入发出的请求单调
//!   时间戳（`VecDeque<Instant>`），避免固定整分钟窗口在 00 秒边界出现双倍突发；
//! - **发出前原子占位**：选号「检查 + 写入」在同一次持锁内完成（[`try_acquire`]），
//!   并发请求不会同时读到未满而瞬间超发；
//! - **无需显式释放**：占位是时间戳而非租约，窗口滑过后自动失效（[`prune`]），
//!   客户端取消/请求失败都不会「漏还」或永久锁死账号；
//! - **纯内存自动回收**：无 SQLite 写放大；空闲键在快照/查询时顺带清理。
//!
//! 线程安全：内部 `Arc<Mutex<HashMap<..>>>`，`clone` 廉价（与 store 共享同一份表）。

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// 默认滑动窗口长度（60 秒 = 1 分钟）。
pub const DEFAULT_RPM_WINDOW: Duration = Duration::from_secs(60);

/// 账号 id → 滑窗内已发请求的单调时间戳队列。
#[derive(Clone)]
pub struct AccountRateLimiter {
    inner: Arc<Mutex<HashMap<String, VecDeque<Instant>>>>,
    window: Duration,
}

impl AccountRateLimiter {
    pub fn new() -> Self {
        Self::with_window(DEFAULT_RPM_WINDOW)
    }

    /// 自定义窗口（测试用短窗口；也可用于未来按策略调整窗口长度）。
    #[allow(dead_code)] // 仅测试用（生产恒为 60s 默认窗口）
    pub fn with_window(window: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            // 窗口至少 1ms：0 窗口会让 `try_acquire` 永远先入队再立即过期，
            // 语义上等价于不限，不如显式夹住。
            window: window.max(Duration::from_millis(1)),
        }
    }

    /// 尝试为指定账号占用 1 个 RPM 滑窗配额。
    ///
    /// - `max_rpm == 0` 或 `account_id` 为空：视为不限制，立即返回 `Ok(())`；
    /// - 滑窗内计数小于 `max_rpm`：原子记入当前时刻并返回 `Ok(())`；
    /// - 已达上限：不写入任何记录，返回 `Err(next_available_at)`（最早释放
    ///   1 个槽位的时刻）。
    pub fn try_acquire(&self, account_id: &str, max_rpm: u32) -> Result<(), Instant> {
        if account_id.is_empty() || max_rpm == 0 {
            return Ok(());
        }
        let now = Instant::now();
        let mut table = lock_table(&self.inner);
        let queue = table.entry(account_id.to_string()).or_default();
        prune_queue(queue, now, self.window);
        if queue.len() < max_rpm as usize {
            queue.push_back(now);
            return Ok(());
        }
        let next_available = queue
            .front()
            .copied()
            .map(|oldest| oldest + self.window)
            .unwrap_or(now);
        Err(next_available)
    }

    /// 导出一份当前各活跃账号的滑窗已用计数快照（管理面列表/链路诊断用）。
    /// 顺带清理所有过期条目与空队列，避免长期运行残留空键。
    pub fn used_snapshot(&self) -> HashMap<String, usize> {
        self.snapshot_with_expiry()
            .into_iter()
            .map(|(id, (used, _))| (id, used))
            .collect()
    }

    /// 单个账号当前滑窗已用计数（读不到 = 0；顺带清理该账号的过期条目）。
    pub fn used_of(&self, account_id: &str) -> usize {
        if account_id.is_empty() {
            return 0;
        }
        let now = Instant::now();
        let mut table = lock_table(&self.inner);
        let Some(queue) = table.get_mut(account_id) else {
            return 0;
        };
        prune_queue(queue, now, self.window);
        if queue.is_empty() {
            table.remove(account_id);
            return 0;
        }
        queue.len()
    }

    /// 查询单个账号在 `max_rpm` 限制下最早可释放配额的时刻；未满或未设限时
    /// 返回 `None`。
    #[allow(dead_code)] // 预留：队列诊断/等待语义（当前选号走即时兜底，不排队等）
    pub fn next_available_for(&self, account_id: &str, max_rpm: u32) -> Option<Instant> {
        if account_id.is_empty() || max_rpm == 0 {
            return None;
        }
        let now = Instant::now();
        let mut table = lock_table(&self.inner);
        let queue = table.get_mut(account_id)?;
        prune_queue(queue, now, self.window);
        if queue.is_empty() {
            table.remove(account_id);
            return None;
        }
        if queue.len() < max_rpm as usize {
            return None;
        }
        queue.front().copied().map(|oldest| oldest + self.window)
    }

    /// 批量快照每个活跃账号的 `(当前窗口已用数, 最早一条记录过期时刻)`。
    pub fn snapshot_with_expiry(&self) -> HashMap<String, (usize, Instant)> {
        let now = Instant::now();
        let mut table = lock_table(&self.inner);
        let mut out = HashMap::new();
        table.retain(|id, queue| {
            prune_queue(queue, now, self.window);
            if let Some(&oldest) = queue.front() {
                out.insert(id.clone(), (queue.len(), oldest + self.window));
                true
            } else {
                false
            }
        });
        out
    }
}

impl Default for AccountRateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

fn prune_queue(queue: &mut VecDeque<Instant>, now: Instant, window: Duration) {
    while let Some(&front) = queue.front() {
        if now.saturating_duration_since(front) >= window {
            queue.pop_front();
        } else {
            break;
        }
    }
}

fn lock_table(
    inner: &Mutex<HashMap<String, VecDeque<Instant>>>,
) -> MutexGuard<'_, HashMap<String, VecDeque<Instant>>> {
    match inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 0 = 不限：永远放行，且不留下任何记录（快照为空）。
    #[test]
    fn zero_limit_always_allows_without_recording() {
        let limiter = AccountRateLimiter::new();
        assert!(limiter.try_acquire("acc-1", 0).is_ok());
        assert!(limiter.try_acquire("acc-1", 0).is_ok());
        assert!(limiter.used_snapshot().is_empty());
        assert_eq!(limiter.used_of("acc-1"), 0);
        assert!(limiter.next_available_for("acc-1", 0).is_none());
    }

    /// 滑窗边界（不涉及时钟）：满额拒绝 + 计数快照 + 释放时刻。
    ///
    /// 用默认 60 秒窗口：连续几次 `try_acquire` 之间即使 CI 负载抖动也不会
    /// 跨窗，断言不受机器快慢影响（过期语义单独用短窗口 + sleep 的用例覆盖）。
    #[test]
    fn sliding_window_blocks_at_limit() {
        let limiter = AccountRateLimiter::new();
        assert!(limiter.try_acquire("acc-1", 2).is_ok());
        assert!(limiter.try_acquire("acc-1", 2).is_ok());
        let err = limiter
            .try_acquire("acc-1", 2)
            .expect_err("第 3 次应触发滑窗上限");
        assert!(err > Instant::now(), "拒绝时应给出未来释放时刻");
        assert_eq!(limiter.used_snapshot().get("acc-1").copied(), Some(2));
        assert_eq!(limiter.used_of("acc-1"), 2);
        assert!(limiter.next_available_for("acc-1", 2).is_some());
    }

    /// 窗口滑过后自动放行（唯一依赖真实时钟的用例：300ms 窗口 + 500ms 等待，
    /// 余量 200ms，CI 慢机上仍稳定；「满额拒绝」由无 sleep 的用例覆盖，
    /// 这里即使两次占位间发生 >窗口 的停顿也不影响 sleep 后的断言）。
    #[test]
    fn sliding_window_releases_after_expiry() {
        let limiter = AccountRateLimiter::with_window(Duration::from_millis(300));
        assert!(limiter.try_acquire("acc-1", 2).is_ok());
        assert!(limiter.try_acquire("acc-1", 2).is_ok());

        std::thread::sleep(Duration::from_millis(500));
        assert!(
            limiter.next_available_for("acc-1", 2).is_none(),
            "窗口滑过后应不再受限"
        );
        assert_eq!(limiter.used_of("acc-1"), 0, "过期条目应被清理");
        assert!(limiter.try_acquire("acc-1", 2).is_ok());
        assert_eq!(limiter.used_snapshot().get("acc-1").copied(), Some(1));
    }

    /// 账号之间互不影响。
    #[test]
    fn accounts_are_isolated_from_each_other() {
        let limiter = AccountRateLimiter::new();
        assert!(limiter.try_acquire("acc-a", 1).is_ok());
        assert!(limiter.try_acquire("acc-a", 1).is_err());
        assert!(limiter.try_acquire("acc-b", 1).is_ok());
        assert_eq!(limiter.used_snapshot().len(), 2);
    }

    /// 并发占位不超发：N 个线程同时抢 M 个配额，成功数恒 = M。
    #[test]
    fn concurrent_claims_never_exceed_limit() {
        let limiter = AccountRateLimiter::new();
        let max_rpm = 5u32;
        let threads = 32usize;
        let barrier = Arc::new(std::sync::Barrier::new(threads));
        let mut handles = Vec::with_capacity(threads);
        for _ in 0..threads {
            let limiter = limiter.clone();
            let barrier = barrier.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                limiter.try_acquire("hot-account", max_rpm).is_ok()
            }));
        }
        let granted = handles
            .into_iter()
            .map(|h| h.join().expect("线程不应 panic"))
            .filter(|ok| *ok)
            .count();
        assert_eq!(
            granted, max_rpm as usize,
            "并发抢占成功数必须恰好等于上限（不得超发）"
        );
        assert_eq!(limiter.used_of("hot-account"), max_rpm as usize);
        assert_eq!(
            limiter.used_snapshot().get("hot-account").copied(),
            Some(max_rpm as usize)
        );
    }

    /// 快照计数：多账号 × 各自计数（默认 60s 窗口，不涉及时钟）。
    #[test]
    fn snapshot_counts_per_account() {
        let limiter = AccountRateLimiter::new();
        assert!(limiter.try_acquire("a", 10).is_ok());
        assert!(limiter.try_acquire("a", 10).is_ok());
        assert!(limiter.try_acquire("b", 10).is_ok());
        let snap = limiter.used_snapshot();
        assert_eq!(snap.get("a").copied(), Some(2));
        assert_eq!(snap.get("b").copied(), Some(1));
    }

    /// 全部记录过期后快照为空、`used_of` 归零（300ms 窗口 + 500ms 等待）。
    #[test]
    fn snapshot_drops_expired_accounts() {
        let limiter = AccountRateLimiter::with_window(Duration::from_millis(300));
        assert!(limiter.try_acquire("a", 10).is_ok());
        assert!(limiter.try_acquire("b", 10).is_ok());

        std::thread::sleep(Duration::from_millis(500));
        assert!(limiter.used_snapshot().is_empty(), "全部过期后快照应为空");
        assert_eq!(limiter.used_of("a"), 0);
        assert_eq!(limiter.used_of("b"), 0);
    }
}
