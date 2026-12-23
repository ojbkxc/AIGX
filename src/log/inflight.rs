//! 在途请求登记表。
//!
//! Agent2API 的请求日志能「看到正在跑的请求并终止它」。AIGX 的 `RequestLog`
//! 只在请求**结束后**落一条，过程中完全不可见 —— 卡住的长流只能等超时。
//!
//! 这里维护一份进程内的「正在进行的请求」快照：
//! - 请求开始 → [`InflightRegistry::begin`] 拿到一个 `id` 与取消句柄
//! - 请求结束（成功/失败/客户端断连）→ guard 的 Drop 自动注销
//! - 管理员调 `POST /api/logs/requests/:id/terminate` → 触发取消，上游流被 drop
//!
//! ## 为什么用进程内表而不是持久化
//!
//! 在途请求本来就是「此刻活着」的概念：进程重启后它们全都不存在了。
//! 落库反而会留下永远清不掉的幽灵行。
//!
//! ## 取消语义
//!
//! 取消通过 [`CancelSignal`] 传递，数据面在流式循环里 select 它。
//! 客户端断连（`GuardedStream` 被 drop）也走同一条注销路径。

use dashmap::DashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

/// 一条在途请求的公开信息（列表用）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct InflightEntry {
    pub id: String,
    pub user_id: Option<String>,
    pub key_id: Option<String>,
    pub model: String,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    /// 本次在途请求实际派发到的上游供应账号 id（仅插件账号路由非空）。
    ///
    /// 数据面选路把插件账号压成合成渠道 id `plugin-route:<route_version>:<account_id>`
    /// （`crate::bridge::PLUGIN_ROUTE_CHANNEL_PREFIX`）；这里存的是其中**拆出来的
    /// 账号 id**，供管理面「账号级活跃连接数」按账号统计。渠道型候选没有账号
    /// 归属时为 `None`——**不猜**，绝不把渠道 id 当成账号 id。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// 来源标记：区分数据面 / 用户聊天 / 管理调试。
    ///
    /// 值约定：`"data_plane"`（/v1/* 正式流量）、`"user_chat"`（普通用户聊天页
    /// 走 chat_test 旁路）、`"admin_chat_test"`（管理员渠道调试）。
    /// 管理面「在途请求」列表据此区分，避免普通用户聊天污染管理员的调试视图。
    pub source: String,
    /// 开始时刻（unix 秒）
    pub started_at: i64,
    /// 已运行毫秒
    pub elapsed_ms: u64,
    /// 是否流式
    pub stream: bool,
}

/// 取消信号：`AtomicBool` 供轮询，`Notify` 供阻塞等待，`Waker` 供流式 poll 唤醒。
///
/// 不用 `tokio_util::sync::CancellationToken` 是为了不新增依赖 —— 数据面本来
/// 就在 `select!` 里同时等流与信号，`Notify::notified()` 直接可用。
///
/// `waker` 槽是为 [`GuardedStream`](crate::api::openai::GuardedStream) 的
/// `poll_next` 准备的：流被 poll 时登记 waker，`cancel()` 时唤醒 —— 这样管理端
/// 「终止在途请求」在上游空闲（长时间无 chunk、`poll_next` 已返回 Pending）时
/// 也能**立即**生效，而不是等下一个 chunk 到达（B-10）。
#[derive(Clone, Default)]
pub struct CancelSignal {
    flag: Arc<std::sync::atomic::AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
    waker: Arc<futures::task::AtomicWaker>,
}

impl CancelSignal {
    pub fn new() -> Self {
        Self::default()
    }

    /// 触发取消（幂等）。
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
        // 唤醒正在 poll 的流（若有），让「终止」在空闲期也立即生效。
        self.waker.wake();
    }

    /// 是否已取消（非阻塞）。
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// 流式 `poll_next` 用：登记当前 waker，并返回「是否已取消」。
    ///
    /// 返回 `true` 时调用方应立即收尾（返回 `Ready(None)`）。登记后再复查一次
    /// 取消位，避免「登记前一刻 cancel()」与「登记后 waker 未被 wake」之间的
    /// 竞态：cancel() 要么先置位（复查即命中），要么后置位并 wake 到我们刚存的
    /// waker 把我们唤醒，两种情况都不会漏。
    pub fn register_waker(&self, cx: &mut std::task::Context<'_>) -> bool {
        if self.is_cancelled() {
            return true;
        }
        self.waker.register(cx.waker());
        self.is_cancelled()
    }

    /// 等待取消（可放进 `tokio::select!`）。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        self.notify.notified().await;
    }
}

struct Entry {
    user_id: Option<String>,
    key_id: Option<String>,
    model: String,
    channel_id: Option<String>,
    channel_name: Option<String>,
    account_id: Option<String>,
    source: String,
    started_at: std::time::Instant,
    started_unix: i64,
    stream: bool,
    cancel: CancelSignal,
}

/// 在途请求登记表（进程内）。
#[derive(Default)]
pub struct InflightRegistry {
    entries: DashMap<String, Entry>,
    seq: AtomicU64,
}

impl InflightRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// 登记一条在途请求，返回 (id, guard)。
    ///
    /// guard 被 drop 时自动注销 —— 无论请求是正常完成、报错还是客户端断连。
    ///
    /// 数据面（/v1/*）沿用本签名，来源固定为 `"data_plane"`；需要区分来源的
    /// 调用点（chat_test 旁路）用 [`begin_with_source`](Self::begin_with_source)。
    pub fn begin(
        self: &Arc<Self>,
        model: impl Into<String>,
        stream: bool,
        user_id: Option<String>,
        key_id: Option<String>,
    ) -> (String, InflightGuard) {
        self.begin_with_source(model, stream, user_id, key_id, "data_plane")
    }

    /// 同 [`begin`](Self::begin)，但显式指定来源标记（供管理面在途列表区分）。
    ///
    /// 数据面正式流量用 `"data_plane"`；普通用户聊天 `"user_chat"`；
    /// 管理员渠道调试 `"admin_chat_test"`。
    pub fn begin_with_source(
        self: &Arc<Self>,
        model: impl Into<String>,
        stream: bool,
        user_id: Option<String>,
        key_id: Option<String>,
        source: impl Into<String>,
    ) -> (String, InflightGuard) {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("req-{}-{}", chrono::Utc::now().timestamp_millis(), n);
        let cancel = CancelSignal::new();
        self.entries.insert(
            id.clone(),
            Entry {
                user_id,
                key_id,
                model: model.into(),
                channel_id: None,
                channel_name: None,
                account_id: None,
                source: source.into(),
                started_at: std::time::Instant::now(),
                started_unix: chrono::Utc::now().timestamp(),
                stream,
                cancel: cancel.clone(),
            },
        );
        (
            id.clone(),
            InflightGuard {
                registry: self.clone(),
                id,
                cancel,
            },
        )
    }

    /// 当前在途请求快照（按开始时间升序 = 最早的在前）。
    ///
    /// 排序键用 `Instant`（纳秒精度）而不是公开字段 `started_at`（unix 秒）：
    /// 同一秒内创建的多条请求，用秒做键顺序不确定，列表会随机抖动。
    pub fn list(&self) -> Vec<InflightEntry> {
        let mut pairs: Vec<(std::time::Instant, InflightEntry)> = self
            .entries
            .iter()
            .map(|kv| {
                let e = kv.value();
                (
                    e.started_at,
                    InflightEntry {
                        id: kv.key().clone(),
                        user_id: e.user_id.clone(),
                        key_id: e.key_id.clone(),
                        model: e.model.clone(),
                        channel_id: e.channel_id.clone(),
                        channel_name: e.channel_name.clone(),
                        account_id: e.account_id.clone(),
                        source: e.source.clone(),
                        started_at: e.started_unix,
                        elapsed_ms: e.started_at.elapsed().as_millis() as u64,
                        stream: e.stream,
                    },
                )
            })
            .collect();
        pairs.sort_by_key(|(at, _)| *at);
        pairs.into_iter().map(|(_, e)| e).collect()
    }

    /// 按上游供应账号聚合当前在途请求数（`account_id` → 计数）。
    ///
    /// 只统计**已回填账号归属**的条目；没有账号归属的渠道型在途请求不进结果，
    /// 调用方也不要给它们编一个"未知账号"的桶。返回的计数恒 `> 0`。
    pub fn active_by_account(&self) -> std::collections::BTreeMap<String, u32> {
        let mut counts: std::collections::BTreeMap<String, u32> = std::collections::BTreeMap::new();
        for kv in self.entries.iter() {
            if let Some(account_id) = kv.value().account_id.as_deref() {
                let counter = counts.entry(account_id.to_owned()).or_insert(0);
                *counter = counter.saturating_add(1);
            }
        }
        counts
    }

    /// 终止一条在途请求。返回是否找到。
    pub fn terminate(&self, id: &str) -> bool {
        match self.entries.get(id) {
            Some(e) => {
                e.cancel.cancel();
                true
            }
            None => false,
        }
    }

    /// 当前在途数量。
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn remove(&self, id: &str) {
        self.entries.remove(id);
    }
}

/// 在途请求的生命周期守卫：drop 即注销。
pub struct InflightGuard {
    registry: Arc<InflightRegistry>,
    id: String,
    cancel: CancelSignal,
}

impl InflightGuard {
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn id(&self) -> &str {
        &self.id
    }

    /// 取消信号（数据面在流式循环里 select 它，收到即中断）。
    pub fn cancel_signal(&self) -> CancelSignal {
        self.cancel.clone()
    }

    /// 选路完成后回填渠道信息（供列表展示）。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn set_channel(
        &self,
        registry: &InflightRegistry,
        channel_id: Option<String>,
        channel_name: Option<String>,
    ) {
        self.set_route(registry, channel_id, channel_name, None);
    }

    /// 兼容旧签名的完整写法：渠道信息与账号归属一起回填。
    ///
    /// `account_id` 只该是数据面选路**真实解析出来的**账号 id；解析不到就传
    /// `None`，不要用渠道 id 顶替（账号级统计据此判真伪）。
    pub fn set_route(
        &self,
        registry: &InflightRegistry,
        channel_id: Option<String>,
        channel_name: Option<String>,
        account_id: Option<String>,
    ) {
        if let Some(mut e) = registry.entries.get_mut(&self.id) {
            e.channel_id = channel_id;
            e.channel_name = channel_name;
            e.account_id = account_id;
        }
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.registry.remove(&self.id);
    }
}

/// 响应产生前客户端断开的终态码。
///
/// AIGX 统一口径 = **499**（client closed before first event），与
/// `AttemptStartGuard`（`src/api/openai/billing.rs`）落的那条一致。**不要**
/// 用 408：在 AIGX 里 408 的语义是「上游超时」，同一个「客户端响应前断开」
/// 事件若落 408 会让统计口径分裂并误导排障。
pub const CLIENT_CLOSED_STATUS: u16 = 499;

/// 客户端在**响应尚未产出**时断开的错误摘要。
///
/// 与 `AttemptStartGuard` 的 499 分支逐字相同（`write_attempt_499_log`
/// 写的就是这句），两条兜底在报表里能一眼归为一类。
pub const CLIENT_CLOSED: &str = "client closed before first event";

/// 响应前断线的**日志兜底守卫**（499）。
///
/// ── 它解决什么 ──────────────────────────────────────────────
/// `InflightGuard` 只管在途列表的注销，**不写日志**；chat / anthropic 的
/// 「响应前断线」由 `AttemptStartGuard` 的 499 兜底覆盖。但原生 Responses
/// 透传端点两样都没有：handler 在写出任何终态日志之前被取消（客户端断连）
/// 时，这条请求在统计里彻底消失。
///
/// 本守卫把「handler 被丢弃」变成第三条收尾路径（与 Agent2API 同义）：
/// Drop 时若未显式 [`disarm`](Self::disarm)，补一条 status=499 的请求日志。
///
/// ── 与 AttemptStartGuard 的关系（不可并存）────────────────────
/// `AttemptStartGuard` 需要一条已建的 `Reservation` 才能在 Drop 里
/// `settle_usage`；本守卫只写日志、不结算，专供**没有两段式预留**的端点
/// （当前仅 responses.rs 的透传/降级链路）。两端点各用各的，**同一条请求
/// 只会武装其中一个**，不会出现 499 双写。
///
/// ── 三条出口 ────────────────────────────────────────────────
///   - 正常记账（非流式 / 转发失败）：写完终态日志后 [`disarm`](Self::disarm)；
///   - 流式：**在返回 Response 之前** `disarm` —— 从这一刻起收尾归流的
///     计费守卫（`ResponsesStreamGuard` / `StreamUsageGuard`），它们随流
///     Drop 落日志；
///   - 什么都不做（Drop）：handler 被取消 → 补 499 终态。
///
/// ── 幂等 ────────────────────────────────────────────────────
/// `pending: Option<_>` + `disarm()` 把「补写」与「正常收尾」互斥：一条
/// 请求至多写一次（`take()` 后 `pending` 为 None，Drop 不再写）。
pub struct DisconnectLogGuard {
    log_store: Arc<super::LogStore>,
    started_at: std::time::Instant,
    /// 待补的日志模板；`None` = 已正常收尾，不再兜底。
    pending: Option<super::RequestLog>,
}

impl DisconnectLogGuard {
    /// 在「转发开始前」创建（此刻已知 request_id / 模型 / 用户 / 客户端）。
    pub fn new(
        log_store: Arc<super::LogStore>,
        log: super::RequestLog,
        started_at: std::time::Instant,
    ) -> Self {
        Self {
            log_store,
            started_at,
            pending: Some(log),
        }
    }

    /// 正常收尾：解除兜底，绝不重复写（幂等）。
    pub fn disarm(&mut self) {
        self.pending = None;
    }
}

impl Drop for DisconnectLogGuard {
    fn drop(&mut self) {
        if let Some(mut log) = self.pending.take() {
            log.status_code = CLIENT_CLOSED_STATUS;
            if log.error_msg.is_none() {
                log.error_msg = Some(CLIENT_CLOSED.to_string());
            }
            log.latency_ms = self.started_at.elapsed().as_millis() as u64;
            // 走日志旁路：有 runtime 时 try_send（Drop 里绝不阻塞请求线程），
            // 无 runtime（单测）时同步降级落库。
            self.log_store.record_request(log);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begin_registers_and_drop_removes() {
        let reg = Arc::new(InflightRegistry::new());
        assert!(reg.is_empty());
        {
            let (_id, _guard) = reg.begin("gpt-4o", true, Some("u1".into()), None);
            assert_eq!(reg.len(), 1);
            let list = reg.list();
            assert_eq!(list[0].model, "gpt-4o");
            assert!(list[0].stream);
        }
        // guard 离开作用域 → 自动注销
        assert!(reg.is_empty());
    }

    /// `begin`（旧签名）默认来源是数据面；`begin_with_source` 透传自定义来源。
    #[test]
    fn source_defaults_to_data_plane_and_can_be_overridden() {
        let reg = Arc::new(InflightRegistry::new());
        let (_id1, _g1) = reg.begin("m", true, None, None);
        let (_id2, _g2) = reg.begin_with_source("m", true, None, None, "user_chat");
        let list = reg.list();
        assert_eq!(list.len(), 2);
        // 按开始时间升序：第一条是 begin（data_plane），第二条是 user_chat
        assert_eq!(list[0].source, "data_plane");
        assert_eq!(list[1].source, "user_chat");
    }

    #[test]
    fn terminate_signals_cancel() {
        let reg = Arc::new(InflightRegistry::new());
        let (id, guard) = reg.begin("m", false, None, None);
        assert!(!guard.cancel_signal().is_cancelled());
        assert!(reg.terminate(&id));
        assert!(guard.cancel_signal().is_cancelled());
        // 未知 id 返回 false
        assert!(!reg.terminate("nope"));
    }

    #[test]
    fn list_sorted_by_start_time() {
        let reg = Arc::new(InflightRegistry::new());
        let (_a, _ga) = reg.begin("first", false, None, None);
        std::thread::sleep(std::time::Duration::from_millis(10));
        let (_b, _gb) = reg.begin("second", false, None, None);
        let list = reg.list();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].model, "first");
        assert_eq!(list[1].model, "second");
    }

    /// 取消后 `cancelled()` 立刻返回（供数据面 select! 使用）。
    #[tokio::test]
    async fn cancel_signal_wakes_waiter() {
        let sig = CancelSignal::new();
        let s2 = sig.clone();
        let waiter = tokio::spawn(async move {
            s2.cancelled().await;
            true
        });
        // 让 waiter 先挂到 Notify 上
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        sig.cancel();
        let woke = tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
            .await
            .expect("取消后 waiter 必须在 1s 内被唤醒")
            .expect("waiter 不应 panic");
        assert!(woke);
    }

    /// 已经取消过的信号，再调 `cancelled()` 不挂起（幂等）。
    #[tokio::test]
    async fn cancelled_returns_immediately_when_already_cancelled() {
        let sig = CancelSignal::new();
        sig.cancel();
        tokio::time::timeout(std::time::Duration::from_millis(100), sig.cancelled())
            .await
            .expect("已取消的信号不应挂起");
    }

    /// 账号级在途统计：只数**已回填账号归属**的条目，`None` 不进桶，
    /// 同一账号的多条请求累加，注销后立刻归零。
    #[test]
    fn active_by_account_counts_only_attributed_entries() {
        let reg = Arc::new(InflightRegistry::new());
        let (_a, ga) = reg.begin("m", true, None, None);
        // 列表投影同样带上账号归属（管理面「活跃连接」按它聚合）。
        assert!(reg.list()[0].account_id.is_none());
        ga.set_route(
            &reg,
            Some("plugin-route:7:acc-1".into()),
            Some("acc-1-channel".into()),
            Some("acc-1".into()),
        );
        assert_eq!(reg.list()[0].account_id.as_deref(), Some("acc-1"));
        let (_b, gb) = reg.begin("m", true, None, None);
        gb.set_route(
            &reg,
            Some("plugin-route:9:acc-1".into()),
            Some("acc-1-channel".into()),
            Some("acc-1".into()),
        );
        let (_c, gc) = reg.begin("m", true, None, None);
        gc.set_route(
            &reg,
            Some("legacy-channel".into()),
            Some("legacy".into()),
            None,
        );

        let counts = reg.active_by_account();
        assert_eq!(counts.get("acc-1").copied(), Some(2));
        assert_eq!(counts.len(), 1, "没有账号归属的条目不得进任何桶");

        drop(ga);
        assert_eq!(reg.active_by_account().get("acc-1").copied(), Some(1));
        drop(gb);
        assert!(reg.active_by_account().is_empty());
    }

    /// B-10：`register_waker` 登记 waker 后，`cancel()` 必须唤醒它（流式空闲期
    /// 也能立即终止，不必等下一个 chunk）。
    #[test]
    fn register_waker_is_woken_by_cancel() {
        use std::sync::atomic::{AtomicBool, Ordering as AOrd};
        use std::task::{Context, Wake, Waker};

        struct Flag(AtomicBool);
        impl Wake for Flag {
            fn wake(self: std::sync::Arc<Self>) {
                self.0.store(true, AOrd::SeqCst);
            }
        }
        let flag = std::sync::Arc::new(Flag(AtomicBool::new(false)));
        let waker = Waker::from(flag.clone());
        let mut cx = Context::from_waker(&waker);

        let sig = CancelSignal::new();
        // 未取消：登记 waker 返回 false
        assert!(!sig.register_waker(&mut cx));
        // 取消后唤醒登记的 waker
        sig.cancel();
        assert!(
            flag.0.load(AOrd::SeqCst),
            "cancel() 必须唤醒 register_waker 登记的 waker"
        );
        // 再次 poll：已取消直接返回 true
        assert!(sig.register_waker(&mut cx));
    }

    /// terminate 之后，从登记表里仍能找到该条目（等请求自己收尾注销），
    /// 但信号已置位 —— 这是「终止」与「注销」的分工。
    #[test]
    fn terminate_does_not_remove_entry_immediately() {
        let reg = Arc::new(InflightRegistry::new());
        let (id, guard) = reg.begin("m", true, None, None);
        assert!(reg.terminate(&id));
        // 条目仍在（由请求自己的 guard drop 注销，避免与 terminate 竞争）
        assert_eq!(reg.len(), 1);
        assert!(guard.cancel_signal().is_cancelled());
    }

    /// 499 补数：未 disarm 的守卫在 Drop 时补一条 499；已 disarm 的一条不写。
    /// 无 tokio runtime（`#[test]`）时 `LogWriter` 同步降级，drop 后即可读库。
    #[test]
    fn disconnect_guard_writes_499_only_when_armed() {
        let dir = tempfile::TempDir::new().unwrap();
        let store = Arc::new(crate::storage::FileStore::new(dir.path().to_path_buf()));
        let log_store = Arc::new(crate::log::LogStore::new(store.clone()));

        // 1) 断线（未 disarm）→ 补一条 499
        {
            let mut log = crate::log::RequestLog::new();
            log.model = "m".to_string();
            log.request_id = Some("req-drop".to_string());
            let _guard = DisconnectLogGuard::new(log_store.clone(), log, std::time::Instant::now());
            // 离开作用域 = handler 被取消
        }

        // 2) 正常收尾（disarm 后 drop）→ 不补
        {
            let mut log = crate::log::RequestLog::new();
            log.model = "m".to_string();
            log.request_id = Some("req-ok".to_string());
            let mut guard =
                DisconnectLogGuard::new(log_store.clone(), log, std::time::Instant::now());
            guard.disarm();
        }

        let keys = store.list("reqlog:").unwrap();
        assert_eq!(keys.len(), 1, "只有未 disarm 的那条会落库（幂等）");
        let log: crate::log::RequestLog = store.get(&keys[0]).unwrap().expect("日志应可反序列化");
        assert_eq!(log.status_code, CLIENT_CLOSED_STATUS);
        assert_eq!(log.status_code, 499, "统一回 AIGX 既有口径 499，不用 408");
        assert_eq!(log.request_id.as_deref(), Some("req-drop"));
        assert_eq!(log.error_msg.as_deref(), Some(CLIENT_CLOSED));
        assert_eq!(
            log.error_msg.as_deref(),
            Some("client closed before first event")
        );
    }
}
