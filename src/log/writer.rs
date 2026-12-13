//! **日志写入旁路**：把「请求明细 + 按天聚合」的落盘从请求线程的同步
//! `put` 里摘出来，丢进一个有界队列，由后台任务批量合并写。
//!
//! ── 为什么 ────────────────────────────────────────────────
//! 改造前 `LogStore::record_request` 在请求返回路径上同步做 3 次
//! 独立写（reqlog 一条 + 聚合主档一条 + 用户行一条），每次都是一次
//! SQLite 事务/锁。请求线程因此被磁盘 IO 拖住。旁路把这些写攒成一批
//! （每 100ms 或 512 条），折叠后**一次 `write_batch`**（单事务）落库。
//!
//! ── 语义取舍 ──────────────────────────────────────────────
//! - 生产者 `try_send`：**队列满即丢弃并 warn，绝不阻塞请求线程**。
//!   丢一条日志只是报表少一个数，远好过拖慢在途请求（对齐
//!   `daily_agg` 模块头「丢统计不丢计费」的取舍）。
//! - 无 tokio runtime（单测/启动早期）时**降级为同步写**，语义与改造前
//!   逐字一致——测试里 `record_request` 后立刻读到聚合行。
//! - 优雅关闭异步等待队列排空；`Drop` 亦会尽力
//!   刷盘（panic/进程退出路径上后台消费者未必来得及冲完队列）。
//! - 事务失败可以回队；JSON 部分写入时重试未完成的尾部，避免重复累加已写聚合。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::{mpsc, Notify};

use super::daily_agg::{
    date_key, fold_request, fold_user_row, master_key, user_key, DailyAgg, UserDailyRow,
};
use super::RequestLog;
use crate::storage::{FileStore, JsonBatchWriteError};

/// 队列容量：有界，满即丢（见模块头）。
pub const DEFAULT_CAPACITY: usize = 8192;
/// 单批条数上限：攒够即提前 flush，不必等满周期。
const BATCH_MAX: usize = 512;
/// 后台 flush 周期（毫秒）。
const FLUSH_INTERVAL_MS: u64 = 100;
const SHUTDOWN_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// reqlog 容量兜底检查频率（与 `RequestLogStore::PURGE_CHECK_EVERY` 对齐）。
const PURGE_CHECK_EVERY: u64 = 1000;
/// 批量写失败回队后的退避时长：避免持久故障下消费者空转（回队成功 →
/// 队列立即又有数据 → 无限循环重试）。
const REQUEUE_BACKOFF_MS: u64 = 500;

/// 一条待落库的日志操作。
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub enum LogOp {
    /// 请求明细：落 `reqlog` 行，并折进按天聚合（记账主路径）。
    Request(RequestLog),
    /// 仅聚合、不回写明细：供只想要统计的调用方（热路径暂未使用）。
    Daily(RequestLog),
}

/// 异步批量写器。挂在 `LogStore` 内，`record_request` 的生产端。
pub struct LogWriter {
    store: Arc<FileStore>,
    /// 与 `DailyAggStore` 共享的聚合写锁（锁序：聚合锁 → 连接锁）。
    lock: Arc<Mutex<()>>,
    /// 异步模式的发送端；`None` = 无 runtime 的同步降级。
    tx: Option<mpsc::Sender<LogOp>>,
    /// 仅「无消费者」测试模式使用（手工持有接收端以保持通道存活）。
    #[allow(dead_code)]
    rx: Option<mpsc::Receiver<LogOp>>,
    /// 已入队未落库条数（`flush` 排空判定；increment 先于 send，避免下溢）。
    pending: Arc<AtomicUsize>,
    /// 唤醒后台任务立即 flush（`try_flush` / `flush` 用）。
    flush_now: Arc<Notify>,
    /// 已写入的 reqlog 条数（摊薄容量兜底检查）。
    writes: Arc<AtomicU64>,
    /// 队列容量（仅用于满队列告警文案）。
    capacity: usize,
}

impl LogWriter {
    /// 生产构造：有 runtime 时起后台批量任务，否则同步降级。
    pub fn new(store: Arc<FileStore>, daily_lock: Arc<Mutex<()>>) -> Self {
        let pending = Arc::new(AtomicUsize::new(0));
        let flush_now = Arc::new(Notify::new());
        let writes = Arc::new(AtomicU64::new(0));
        if tokio::runtime::Handle::try_current().is_err() {
            // 同步降级：send 直接落库，无队列、无后台任务。
            return Self {
                store,
                lock: daily_lock,
                tx: None,
                rx: None,
                pending,
                flush_now,
                writes,
                capacity: DEFAULT_CAPACITY,
            };
        }
        let (tx, rx) = mpsc::channel::<LogOp>(DEFAULT_CAPACITY);
        // A retry handle must not keep the channel alive after all producers have gone.
        let consumer_tx = tx.downgrade();
        tokio::spawn(run_consumer(
            store.clone(),
            daily_lock.clone(),
            rx,
            consumer_tx,
            pending.clone(),
            flush_now.clone(),
            writes.clone(),
        ));
        Self {
            store,
            lock: daily_lock,
            tx: Some(tx),
            rx: None,
            pending,
            flush_now,
            writes,
            capacity: DEFAULT_CAPACITY,
        }
    }

    /// 测试用：起通道但**不起消费者**，让队列可被填满以验证满队列丢弃路径。
    #[cfg(test)]
    pub(crate) fn new_without_consumer(
        store: Arc<FileStore>,
        daily_lock: Arc<Mutex<()>>,
        capacity: usize,
    ) -> Self {
        let (tx, rx) = mpsc::channel::<LogOp>(capacity);
        Self {
            store,
            lock: daily_lock,
            tx: Some(tx),
            rx: Some(rx),
            pending: Arc::new(AtomicUsize::new(0)),
            flush_now: Arc::new(Notify::new()),
            writes: Arc::new(AtomicU64::new(0)),
            capacity,
        }
    }

    /// 入队一条日志操作。队列满/通道关闭时丢弃并告警，**绝不阻塞调用线程**。
    pub fn send(&self, mut op: LogOp) {
        normalize(&mut op);
        match &self.tx {
            None => {
                // 同步降级：立即落库，语义与改造前一致。
                // 无队列可回队——失败只能丢弃并记 error（调用方 record_request 本就忽略错误）。
                let n = apply_ops(&self.store, &self.lock, &[op]).unwrap_or_else(|e| {
                    tracing::error!("同步降级模式日志落库失败，丢弃该条：{e}");
                    0
                });
                bump_writes(&self.store, &self.writes, n);
            }
            Some(tx) => {
                // 先计数再投递：消费者先收到并 decrement 也不会让计数下溢。
                self.pending.fetch_add(1, Ordering::AcqRel);
                match tx.try_send(op) {
                    Ok(()) => {}
                    Err(mpsc::error::TrySendError::Full(_)) => {
                        self.pending.fetch_sub(1, Ordering::AcqRel);
                        tracing::warn!(
                            "日志写入队列已满（容量 {}），丢弃本条日志，不阻塞请求线程",
                            self.capacity
                        );
                    }
                    Err(mpsc::error::TrySendError::Closed(_)) => {
                        self.pending.fetch_sub(1, Ordering::AcqRel);
                        tracing::warn!("日志写入通道已关闭，丢弃本条日志");
                    }
                }
            }
        }
    }

    /// 已入队但尚未落库的条数（测试与健康检查用）。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn pending(&self) -> usize {
        self.pending.load(Ordering::Acquire)
    }

    /// 非阻塞尽力 flush：只唤醒后台任务立即处理，不等待。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn try_flush(&self) {
        if self.tx.is_some() {
            self.flush_now.notify_one();
        }
    }

    /// Drain without occupying a runtime worker that the consumer may need.
    pub async fn flush_async(&self) {
        if self.tx.is_none() {
            return;
        }
        let drained = tokio::time::timeout(SHUTDOWN_FLUSH_TIMEOUT, async {
            while self.pending.load(Ordering::Acquire) != 0 {
                self.flush_now.notify_one();
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await;
        if drained.is_err() {
            let left = self.pending.load(Ordering::Acquire);
            tracing::warn!("LogWriter shutdown drain timed out with {left} entries pending");
        }
    }

    /// 同步阻塞直到队列排空（供优雅关闭调用）。
    ///
    /// 无 runtime（同步降级）时立即返回——`send` 本就同步落库，
    /// 不存在未落库数据。有超时兜底（10s），避免消费者卡死时永久阻塞关闭。
    pub fn flush(&self) {
        if self.tx.is_none() {
            return;
        }
        let deadline = std::time::Instant::now() + SHUTDOWN_FLUSH_TIMEOUT;
        loop {
            let left = self.pending.load(Ordering::Acquire);
            if left == 0 {
                return;
            }
            self.flush_now.notify_one();
            if std::time::Instant::now() >= deadline {
                tracing::warn!("LogWriter::flush 超时，仍有 {left} 条日志未落库");
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }
}

impl Drop for LogWriter {
    fn drop(&mut self) {
        // panic/进程退出路径上后台消费者未必来得及冲完队列——Drop 里同步
        // 阻塞刷盘，尽最大努力不丢日志。
        //
        // 仅「异步模式且有消费者」才等待：tx 存在且 rx 不存在（rx 只挂在
        // 无消费者测试模式）；同步降级（tx=None）与无消费者测试模式都不
        // 阻塞（后者队列永远不会排空，等待只会空耗 10s）。
        if self.tx.is_some() && self.rx.is_none() {
            if tokio::runtime::Handle::try_current().is_ok() {
                // Dropping inside the executor cannot block it. Dropping the
                // last sender closes the channel after the queued items drain.
                self.try_flush();
            } else {
                self.flush();
            }
        }
    }
}

/// 补 id / created_at 默认值（与原 `RequestLogStore::add` 的规整逐字一致）。
fn normalize(op: &mut LogOp) {
    let l = match op {
        LogOp::Request(l) | LogOp::Daily(l) => l,
    };
    if l.id.is_empty() {
        l.id = uuid::Uuid::new_v4().to_string();
    }
    if l.created_at == 0 {
        l.created_at = chrono::Utc::now().timestamp();
    }
}

/// 后台消费者：每 100ms 或攒够 512 条 flush 一批；通道关闭时冲刷剩余并退出。
async fn run_consumer(
    store: Arc<FileStore>,
    lock: Arc<Mutex<()>>,
    mut rx: mpsc::Receiver<LogOp>,
    tx: mpsc::WeakSender<LogOp>,
    pending: Arc<AtomicUsize>,
    flush_now: Arc<Notify>,
    writes: Arc<AtomicU64>,
) {
    let mut buf: Vec<LogOp> = Vec::with_capacity(BATCH_MAX);
    loop {
        let Some(first) = rx.recv().await else {
            break;
        };
        buf.push(first);
        let timer = tokio::time::sleep(std::time::Duration::from_millis(FLUSH_INTERVAL_MS));
        tokio::pin!(timer);
        let mut closed = false;
        while buf.len() < BATCH_MAX {
            tokio::select! {
                maybe = rx.recv() => match maybe {
                    Some(op) => buf.push(op),
                    None => { closed = true; break; }
                },
                _ = &mut timer => break,
                _ = flush_now.notified() => break,
            }
        }
        let n = buf.len();
        let ops = std::mem::take(&mut buf);
        match apply_ops(&store, &lock, &ops) {
            Ok(written) => {
                // 此批明细已落库；JSON 聚合可能部分降级，需要按告警核对。
                pending.fetch_sub(n, Ordering::AcqRel);
                bump_writes(&store, &writes, written);
            }
            Err(e) => {
                // SQL 已回滚，或 JSON 没有提交聚合值：整批回队重试，
                // 回队失败的条（队列满/通道关）只能丢弃。
                tracing::error!("日志批量写失败（{n} 条，含聚合），回队重试：{e}");
                let dropped = tx.upgrade().map_or(n, |sender| requeue_ops(&sender, ops));
                if dropped > 0 {
                    tracing::error!(
                        "日志批量写失败后回队失败，丢弃 {dropped} 条（队列已满/通道已关）"
                    );
                }
                // 回队成功的条仍在 pending 计数里，不递减；只有丢弃的条
                // 真正出队。回队后退避再轮询，避免持久故障下空转。
                if dropped < n {
                    tokio::time::sleep(std::time::Duration::from_millis(REQUEUE_BACKOFF_MS)).await;
                }
            }
        }
        if closed {
            break;
        }
        buf = Vec::with_capacity(BATCH_MAX);
    }
}

/// 批量写失败后把 ops 回队重试；返回未能回队的条数（只能丢弃）。
///
/// 回队成功的条已经在 `pending` 计数里（发送端入队时计入过一次），
/// 消费者随后会再次处理它们；因此调用方只对返回的丢弃条数递减计数。
fn requeue_ops(tx: &mpsc::Sender<LogOp>, ops: Vec<LogOp>) -> usize {
    let mut dropped = 0;
    for op in ops {
        if tx.try_send(op).is_err() {
            dropped += 1;
        }
    }
    dropped
}

/// Reuse the original absolute values rather than folding the same events
/// again. The caller holds the aggregate lock throughout both write attempts.
fn write_log_entries(
    entries: &[(&str, Value)],
    detail_end: usize,
    mut write: impl FnMut(&[(&str, Value)]) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let error = match write(entries) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    let prefix = match error.downcast_ref::<JsonBatchWriteError>() {
        Some(progress) if progress.written > 0 && progress.written < entries.len() => {
            progress.written
        }
        // Atomic failures (or JSON failures before the first write) may be requeued.
        _ => return Err(error),
    };

    let retry_error = match write(&entries[prefix..]) {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };
    let tail_written = retry_error
        .downcast_ref::<JsonBatchWriteError>()
        .map_or(0, |progress| progress.written.min(entries.len() - prefix));
    let committed = prefix + tail_written;
    if committed <= detail_end {
        // Only idempotent detail/index replacements were attempted successfully.
        return Err(retry_error);
    }
    // All details are present. Requeueing would fold committed aggregates twice.
    // Preserve the known-good prefix and report the gap; key usage below still runs.
    let remaining = entries.len() - committed;
    if remaining > 0 {
        tracing::error!(
            "JSON 日志聚合部分写入：请求明细已落盘，{remaining} 条聚合待核对；不重复回队：{retry_error:#}"
        );
    }
    Ok(())
}

/// 把一批操作落库：
/// - `Request` 写 `reqlog` 明细，并（与 `Daily` 一样）折进按天聚合；
/// - 聚合主档按 `date` 分组、用户行按 `(uid, date)` 分组——每组只 `get`
///   一次、fold 完只 `put` 一次；
/// - 明细 + 全部聚合行合并成**一次 `write_batch`**（SQLite 单事务）。
///
/// 返回已写入的 reqlog 明细条数。只有未提交任何聚合行时才允许整批回队。
fn apply_ops(store: &FileStore, lock: &Mutex<()>, ops: &[LogOp]) -> Result<u64, anyhow::Error> {
    if ops.is_empty() {
        return Ok(0);
    }
    // 锁序：聚合锁 → 连接锁（与 DailyAggStore/回填一致，无反向持锁）。
    let _guard = lock.lock();

    // 每条 Request 除主档外还会扩出 2-3 条索引 / 聚合行，按 3 倍预留减少 realloc。
    let mut entries: Vec<(String, Value)> = Vec::with_capacity(ops.len().saturating_mul(3));
    let mut by_day: BTreeMap<String, Vec<&RequestLog>> = BTreeMap::new();
    let mut by_uid_day: BTreeMap<(String, String), Vec<&RequestLog>> = BTreeMap::new();
    let mut reqlog_count = 0u64;
    // 待记账的 Key 用量事件（本批落库后统一写，见循环内注释）。
    let mut key_usage_events: Vec<(String, String, i64, u64, u16)> = Vec::new();

    for op in ops {
        match op {
            LogOp::Request(l) => {
                let primary = format!("reqlog:{}:{}", l.created_at, l.id);
                match serde_json::to_value(l) {
                    Ok(v) => entries.push((primary.clone(), v)),
                    Err(e) => tracing::warn!("请求日志序列化失败，丢弃：{e}"),
                }
                // 二级索引（`reqlog_id:{id}={主键}`）必须与主键同批写：
                // 数据面真实流量全走这条批量路径，漏写会让
                // `get_by_request_id` 永远走全扫回退（管理面同步 `add()`
                // 是另一条路径，见 `RequestLogStore::index_entries`）。
                entries.extend(super::RequestLogStore::index_entries(l, &primary));
                reqlog_count += 1;
                // API Key 用量独立台账：先收集，待本批落库后再写（避免在聚合锁
                // 内逐行抢 SQLite 连接锁）。表独立于 reqlog——清日志/裁剪不回退
                // 额度；按请求 id 幂等，批量回队重试不会双计。
                if l.key_id.as_deref().is_some_and(|id| !id.is_empty()) {
                    key_usage_events.push((
                        l.id.clone(),
                        l.key_id.clone().unwrap_or_default(),
                        l.created_at.saturating_mul(1000),
                        l.input_tokens.saturating_add(l.output_tokens),
                        l.status_code,
                    ));
                }
                group_log(&mut by_day, &mut by_uid_day, l);
            }
            LogOp::Daily(l) => group_log(&mut by_day, &mut by_uid_day, l),
        }
    }

    let detail_end = entries.len();
    for (day, logs) in by_day {
        let key = master_key(&day);
        // **读失败必须跳过这一行聚合，绝不当空的当日主档。**
        //
        // 旧实现是 `.ok().flatten().unwrap_or_else(|| DailyAgg::default())`：
        // KV 这一瞬间读不出来（存储损坏 / 后端超时）时，本批日志会折叠进一个
        // 「从零开始」的主档，随后 `write_batch` 把这一天**此前的全部统计整行
        // 覆盖成只剩本批**——报表数字断崖式归零，且没有任何痕迹（与
        // `plugin:script-packs` 两次事故同一族：读失败被当成空表，再整表写回）。
        //
        // 处置取模块头的原则「丢统计不丢计费」：详情 `reqlog` 照写、这一天的
        // 聚合行**本轮不写**（保持盘上的既有值），并 error 留痕。不选「整批
        // 失败回队重试」是因为坏主档不会自愈：回队会变成无限重试，把整条日志
        // 写入链（含计费详情）永久堵死。
        match store.get::<DailyAgg>(&key) {
            Ok(existing) => {
                let mut agg = existing.unwrap_or_else(|| DailyAgg {
                    date: day.clone(),
                    ..Default::default()
                });
                for l in logs {
                    fold_request(&mut agg, l);
                }
                match serde_json::to_value(&agg) {
                    Ok(v) => entries.push((key, v)),
                    Err(e) => tracing::warn!("聚合主档序列化失败（{day}）：{e}"),
                }
            }
            Err(e) => {
                tracing::error!(
                    "读取日聚合主档失败，本轮跳过 {day} 的聚合（详情照写，避免用空主档覆盖历史统计）：{e:#}"
                );
            }
        }
    }

    for ((uid, day), logs) in by_uid_day {
        let key = user_key(&uid, &day);
        // 同主档：读失败时跳过该用户当天的聚合行，不用空行覆盖。
        match store.get::<UserDailyRow>(&key) {
            Ok(existing) => {
                let mut row = existing.unwrap_or_else(|| UserDailyRow {
                    date: day.clone(),
                    ..Default::default()
                });
                for l in logs {
                    fold_user_row(&mut row, l);
                }
                match serde_json::to_value(&row) {
                    Ok(v) => entries.push((key, v)),
                    Err(e) => tracing::warn!("用户日行序列化失败（{uid} {day}）：{e}"),
                }
            }
            Err(e) => {
                tracing::error!(
                    "读取用户日行失败，本轮跳过 {uid} {day} 的用户聚合（详情照写，避免用空行覆盖历史统计）：{e:#}"
                );
            }
        }
    }

    if !entries.is_empty() {
        // 拆成 key/value 两个 Vec 后把 value **按值移动**进借用切片：`write_batch`
        // 的元素类型是 `(&str, Value)`（Value 按值持有），原先用 `v.clone()` 组装
        // 会对整批（≤512 条 + 索引 + 聚合行）的完整 JSON 树各做一次深拷贝。
        // 这里 unzip + move 消除这次拷贝；序列化次数不变（`to_value` 一次，
        // `put_conn` 内 `to_string` 一次 —— 要再降一次需给 FileStore 增
        // `write_batch_raw`，超出本任务允许改动的文件范围）。
        let (keys, values): (Vec<String>, Vec<Value>) = entries.into_iter().unzip();
        let refs: Vec<(&str, Value)> = keys.iter().map(String::as_str).zip(values).collect();
        write_log_entries(&refs, detail_end, |batch| store.write_batch(batch))?;
    }
    // 本批落库成功后写 Key 用量独立台账（按请求 id 幂等；批量回队重试不双计）。
    // 失败不回滚已落库的 reqlog（丢统计不丢计费），仅告警。
    for (request_id, key_id, ts_ms, tokens, status) in key_usage_events {
        crate::key_usage::record_request_log(&request_id, Some(&key_id), ts_ms, tokens, 0, status);
    }
    Ok(reqlog_count)
}

/// 把一条日志归入「按天」与「按用户天」分组（聚合折叠的上游）。
fn group_log<'a>(
    by_day: &mut BTreeMap<String, Vec<&'a RequestLog>>,
    by_uid_day: &mut BTreeMap<(String, String), Vec<&'a RequestLog>>,
    log: &'a RequestLog,
) {
    let day = date_key(log.created_at);
    if day.is_empty() {
        return;
    }
    by_day.entry(day.clone()).or_default().push(log);
    if let Some(uid) = &log.user_id {
        by_uid_day.entry((uid.clone(), day)).or_default().push(log);
    }
}

/// 累加 reqlog 写入计数；跨过 1000 的整数倍时跑一次容量兜底清理。
fn bump_writes(store: &FileStore, counter: &AtomicU64, n: u64) {
    if n == 0 {
        return;
    }
    let before = counter.fetch_add(n, Ordering::Relaxed);
    let after = before + n;
    if before / PURGE_CHECK_EVERY != after / PURGE_CHECK_EVERY {
        if let Err(e) = super::purge_request_overflow(store) {
            tracing::warn!("request log purge check failed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::daily_agg::{aggregate_logs, aggregate_user_rows};
    use crate::log::RequestLog;
    use tempfile::TempDir;

    fn make_store() -> Arc<FileStore> {
        Arc::new(FileStore::new(TempDir::new().unwrap().path().to_path_buf()))
    }

    fn log(uid: Option<&str>, model: &str, cost: i64, ts: i64) -> RequestLog {
        let mut l = RequestLog::new();
        l.user_id = uid.map(str::to_string);
        l.model = model.to_string();
        l.input_tokens = 10;
        l.output_tokens = 5;
        l.cost = cost;
        l.channel_cost = cost / 2;
        l.status_code = 200;
        l.latency_ms = 100;
        l.created_at = ts;
        l
    }

    const DAY0: i64 = 1_735_689_600; // 2025-01-01T00:00:00Z
    const DAY0_STR: &str = "2025-01-01";
    const DAY1: i64 = DAY0 + 86_400; // 2025-01-02
    const DAY1_STR: &str = "2025-01-02";

    fn interrupted_json_batch(written: usize, total: usize) -> anyhow::Error {
        JsonBatchWriteError {
            written,
            total,
            source: anyhow::anyhow!("injected write failure"),
        }
        .into()
    }

    #[test]
    fn json_partial_aggregate_retry_writes_only_the_uncommitted_absolute_values() {
        let entries = [
            ("detail", serde_json::json!(true)),
            ("day", serde_json::json!({ "requests": 12 })),
            ("user", serde_json::json!({ "count": 5 })),
        ];
        let mut attempts = 0;
        let result = write_log_entries(&entries, 1, |batch| {
            attempts += 1;
            if attempts == 1 {
                assert_eq!(batch, entries.as_slice());
                Err(interrupted_json_batch(2, 3))
            } else {
                assert_eq!(batch, &entries[2..]);
                Ok(())
            }
        });
        assert!(result.is_ok());
        assert_eq!(attempts, 2);
    }

    #[test]
    fn persistent_json_failure_is_requeued_only_if_no_aggregate_committed() {
        let entries = [
            ("detail", serde_json::json!(true)),
            ("day", serde_json::json!(12)),
            ("user", serde_json::json!(5)),
        ];
        for (initial_prefix, should_requeue) in [(1, true), (2, false)] {
            let mut attempts = 0;
            let result = write_log_entries(&entries, 1, |batch| {
                attempts += 1;
                if attempts == 1 {
                    Err(interrupted_json_batch(initial_prefix, batch.len()))
                } else {
                    assert_eq!(batch, &entries[initial_prefix..]);
                    Err(interrupted_json_batch(0, batch.len()))
                }
            });
            assert_eq!(result.is_err(), should_requeue);
            assert_eq!(attempts, 2);
        }
    }

    #[test]
    fn atomic_batch_error_is_returned_for_normal_requeue() {
        let mut calls = 0;
        let result = write_log_entries(&[("detail", serde_json::json!(true))], 1, |_| {
            calls += 1;
            Err(anyhow::anyhow!("transaction rolled back"))
        });
        assert_eq!(calls, 1);
        assert!(result.is_err());
    }

    /// 1) 同一天 N 条 → 主档 requests == N，用户行 count == N（一次批量 flush）。
    #[test]
    fn batch_flush_aggregates_same_day() {
        let store = make_store();
        let lock = Mutex::new(());
        let logs: Vec<RequestLog> = (0..7)
            .map(|i| log(Some("u1"), "gpt", 10, DAY0 + i))
            .collect();
        let ops: Vec<LogOp> = logs.into_iter().map(LogOp::Request).collect();
        let written = apply_ops(&store, &lock, &ops).unwrap();
        assert_eq!(written, 7);

        let master = store
            .get::<DailyAgg>(&master_key(DAY0_STR))
            .unwrap()
            .expect("主档已写");
        assert_eq!(master.requests, 7);
        let row = store
            .get::<UserDailyRow>(&user_key("u1", DAY0_STR))
            .unwrap()
            .expect("用户行已写");
        assert_eq!(row.count, 7);
        // 明细也逐条落库
        assert_eq!(store.list("reqlog:").unwrap().len(), 7);
    }

    /// 1b) 批量路径必须与同步 `add()` 一样写二级索引 —— 数据面真实流量全走
    /// 这条路径，漏写会让 `get_by_request_id` 永远落到全扫回退。
    #[test]
    fn batch_flush_writes_request_id_index() {
        let store = make_store();
        let lock = Mutex::new(());
        let mut l = log(Some("u1"), "gpt", 10, DAY0);
        l.id = "log-1".to_string();
        l.request_id = Some("req-abc".to_string());
        let ops = vec![LogOp::Request(l.clone())];
        apply_ops(&store, &lock, &ops).unwrap();

        let primary = format!("reqlog:{}:{}", DAY0, l.id);
        for candidate in ["log-1", "req-abc"] {
            let idx = crate::log::RequestLogStore::index_key(
                &crate::log::RequestLogStore::escape_index_component(candidate),
                &primary,
            );
            assert_eq!(
                store.get::<bool>(&idx).unwrap(),
                Some(true),
                "批量路径必须写 {candidate} 的索引"
            );
        }
        // 与同步路径等价：同一份日志经 `add()` 走出的索引键集合一致
        // （id / request_id / 用户索引共 3 条）。
        let sync_entries = crate::log::RequestLogStore::index_entries(&l, &primary);
        assert_eq!(sync_entries.len(), 3, "id + request_id + 用户索引各一条");
    }

    /// 2) 队列满时 try_send 失败被吞、不 panic（无消费者模式填满）。
    #[test]
    fn full_queue_drops_without_panic() {
        let store = make_store();
        let lock = Arc::new(Mutex::new(()));
        let writer = LogWriter::new_without_consumer(store, lock, 4);
        for i in 0..4 {
            writer.send(LogOp::Request(log(Some("u"), "m", 1, DAY0 + i)));
        }
        // 第 5 条起队列已满：send 内部 try_send 返回 Full，仅丢弃 + 告警，不 panic。
        for i in 4..10 {
            writer.send(LogOp::Request(log(Some("u"), "m", 1, DAY0 + i)));
        }
        // 满队列丢弃的条目不进入 pending（应在 4 条容量内）。
        assert!(writer.pending() <= 4, "pending 不应超过容量");
    }

    #[tokio::test]
    async fn log_consumer_does_not_keep_an_empty_channel_alive() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let lock = Arc::new(Mutex::new(()));
        let (tx, rx) = mpsc::channel::<LogOp>(1);
        let retry_handle = tx.downgrade();
        drop(tx);
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            run_consumer(
                store,
                lock,
                rx,
                retry_handle,
                Arc::new(AtomicUsize::new(0)),
                Arc::new(Notify::new()),
                Arc::new(AtomicU64::new(0)),
            ),
        )
        .await
        .expect("the consumer should exit once there are no senders");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn graceful_log_drain_keeps_single_thread_executor_running() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let writer = LogWriter::new(store.clone(), Arc::new(Mutex::new(())));
        writer.send(LogOp::Request(log(Some("u1"), "model", 1, DAY0)));
        assert_eq!(writer.pending(), 1);
        tokio::time::timeout(std::time::Duration::from_secs(2), writer.flush_async())
            .await
            .expect("the drain must let the consumer progress on the same executor");
        assert_eq!(writer.pending(), 0);
        assert_eq!(store.list("reqlog:").unwrap().len(), 1);
    }

    /// 3b) 批量写失败回队：队列有空间时全部回队（pending 不递减），
    /// 队列满/通道关时回队失败的条才丢弃（计数递减）。
    #[test]
    fn requeue_ops_only_drops_when_no_room() {
        // 通道容量 2，先占满
        let (tx, mut rx) = mpsc::channel::<LogOp>(2);
        tx.try_send(LogOp::Request(log(Some("u"), "m", 1, DAY0)))
            .unwrap();
        tx.try_send(LogOp::Request(log(Some("u"), "m", 1, DAY0 + 1)))
            .unwrap();

        // 队列已满：回队全部失败，返回丢弃条数
        let ops = vec![
            LogOp::Request(log(Some("u"), "m", 1, DAY0 + 2)),
            LogOp::Request(log(Some("u"), "m", 1, DAY0 + 3)),
        ];
        assert_eq!(requeue_ops(&tx, ops), 2, "队列满时回队全部失败");

        // 腾出空间后回队成功，且 FIFO 保序（重放日志）
        rx.try_recv().unwrap();
        rx.try_recv().unwrap();
        let ops = vec![LogOp::Request(log(Some("u"), "m", 1, DAY0 + 4))];
        assert_eq!(requeue_ops(&tx, ops), 0, "队列有空位时回队成功");
        match rx.try_recv().unwrap() {
            LogOp::Request(l) => assert_eq!(l.created_at, DAY0 + 4),
            LogOp::Daily(_) => panic!("回队条目应为原 Request 日志"),
        }
    }

    /// 3) flush() 调用后队列确实排空且数据落库。
    #[test]
    fn flush_drains_queue() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let store = make_store();
        let lock = Arc::new(Mutex::new(()));
        // 在 runtime 上下文内构造 → 走异步通道 + 起后台消费者。
        let writer = rt.block_on(async { LogWriter::new(store.clone(), lock.clone()) });
        for i in 0..300 {
            writer.send(LogOp::Request(log(Some("u1"), "m", 1, DAY0 + (i % 50))));
        }
        assert!(writer.pending() > 0, "入队后应有未落库计数");
        writer.flush();
        assert_eq!(writer.pending(), 0, "flush 后队列必须排空");
        assert_eq!(store.list("reqlog:").unwrap().len(), 300);
        let master = store
            .get::<DailyAgg>(&master_key(DAY0_STR))
            .unwrap()
            .expect("主档已写");
        assert_eq!(master.requests, 300);
    }

    /// 4) 跨天分组：两天各 2 条 → 两行各 == 2。
    #[test]
    fn cross_day_grouping() {
        let store = make_store();
        let lock = Mutex::new(());
        let ops = vec![
            LogOp::Request(log(Some("u1"), "m", 1, DAY0)),
            LogOp::Request(log(Some("u1"), "m", 1, DAY0 + 10)),
            LogOp::Request(log(Some("u1"), "m", 1, DAY1)),
            LogOp::Request(log(Some("u1"), "m", 1, DAY1 + 10)),
        ];
        apply_ops(&store, &lock, &ops).unwrap();
        let d0 = store
            .get::<DailyAgg>(&master_key(DAY0_STR))
            .unwrap()
            .unwrap();
        let d1 = store
            .get::<DailyAgg>(&master_key(DAY1_STR))
            .unwrap()
            .unwrap();
        assert_eq!(d0.requests, 2);
        assert_eq!(d1.requests, 2);
        let r0 = store
            .get::<UserDailyRow>(&user_key("u1", DAY0_STR))
            .unwrap()
            .unwrap();
        let r1 = store
            .get::<UserDailyRow>(&user_key("u1", DAY1_STR))
            .unwrap()
            .unwrap();
        assert_eq!((r0.count, r1.count), (2, 2));
    }

    /// 5) 回归：批量旁路的聚合结果与 `aggregate_logs`/`aggregate_user_rows`
    ///    现算逐字段一致（同一份 fixture，两条代码路径必须同口径）。
    #[test]
    fn matches_reference_aggregation() {
        let store = make_store();
        let lock = Mutex::new(());
        let mut hit = log(Some("u1"), "gpt-4", 40, DAY0);
        hit.cache_hit = true;
        hit.input_tokens = 1000;
        let fixture = vec![
            hit,
            log(Some("u2"), "claude", 60, DAY0 + 5),
            log(None, "gpt-4", 30, DAY1),
            log(Some("u1"), "claude", 20, DAY1 + 5),
        ];
        let ops: Vec<LogOp> = fixture.clone().into_iter().map(LogOp::Request).collect();
        apply_ops(&store, &lock, &ops).unwrap();

        let expect_master = aggregate_logs(&fixture);
        let expect_users = aggregate_user_rows(&fixture);

        for (day, want) in &expect_master {
            let got = store
                .get::<DailyAgg>(&master_key(day))
                .unwrap()
                .unwrap_or_else(|| panic!("主档缺失 {day}"));
            assert_eq!(
                serde_json::to_value(&got).unwrap(),
                serde_json::to_value(want).unwrap(),
                "主档 {day} 与现算不一致"
            );
        }
        for (uid, days) in &expect_users {
            for (day, want) in days {
                let got = store
                    .get::<UserDailyRow>(&user_key(uid, day))
                    .unwrap()
                    .unwrap_or_else(|| panic!("用户行缺失 {uid} {day}"));
                assert_eq!(
                    serde_json::to_value(&got).unwrap(),
                    serde_json::to_value(want).unwrap(),
                    "用户行 {uid} {day} 与现算不一致"
                );
            }
        }
    }

    /// 读聚合主档失败时**不会用空主档覆盖**既有统计（而是跳过本轮聚合）。
    ///
    /// 旧实现 `.ok().flatten().unwrap_or_else(DailyAgg::default())`：这一瞬间
    /// 读不出来（损坏/后端超时）就把本批日志折进一个从零开始的主档，随后
    /// `write_batch` 把这一天的**全部历史统计整行覆盖成只剩本批**，报表数字
    /// 断崖归零且无痕迹。
    ///
    /// 判据：先写入一条好数据，再往主档键塞一段**无法反序列化**的 JSON，然后
    /// 跑一批新日志 —— 该键的原始内容必须**一字未改**，而详情 `reqlog` 照写
    /// （「丢统计不丢计费」）。
    #[test]
    fn corrupt_master_read_does_not_overwrite_history() {
        let store = make_store();
        let lock = Mutex::new(());
        // 先写一条正常记录，建立主档
        apply_ops(
            &store,
            &lock,
            &[LogOp::Request(log(Some("u1"), "gpt", 10, DAY0))],
        )
        .unwrap();
        let key = master_key(DAY0_STR);
        assert!(store.get::<DailyAgg>(&key).unwrap().is_some());

        // 把主档改成对不上 DailyAgg 结构的 JSON
        store
            .put(&key, &serde_json::json!({ "unexpected": "shape" }))
            .unwrap();

        // 再灌一批：读聚合必须失败 → 该键保持原样
        let res = apply_ops(
            &store,
            &lock,
            &[LogOp::Request(log(Some("u1"), "gpt", 99, DAY0 + 1))],
        );
        assert!(res.is_ok(), "详情应照写（丢统计不丢计费）");
        let raw = store
            .get::<serde_json::Value>(&key)
            .unwrap()
            .expect("键仍在");
        assert_eq!(
            raw,
            serde_json::json!({ "unexpected": "shape" }),
            "坏主档被空主档覆盖了（历史统计已被抹掉）"
        );
        // 明细照写：本批 reqlog 必须存在
        assert_eq!(
            store.list("reqlog:").unwrap().len(),
            2,
            "明细应照写（聚合坏掉不该连累计费详情）"
        );
    }

    /// 读用户日行失败同样不覆盖（同族：读失败当空行再整行覆盖）。
    #[test]
    fn corrupt_user_row_read_does_not_overwrite_history() {
        let store = make_store();
        let lock = Mutex::new(());
        apply_ops(
            &store,
            &lock,
            &[LogOp::Request(log(Some("u1"), "gpt", 10, DAY0))],
        )
        .unwrap();
        let ukey = user_key("u1", DAY0_STR);
        store
            .put(&ukey, &serde_json::json!({ "unexpected": "shape" }))
            .unwrap();
        // 主档保持健康，只让用户行读坏（区分两条路径）
        let res = apply_ops(
            &store,
            &lock,
            &[LogOp::Request(log(Some("u1"), "gpt", 5, DAY0 + 2))],
        );
        assert!(res.is_ok());
        let raw = store.get::<serde_json::Value>(&ukey).unwrap().unwrap();
        assert_eq!(
            raw,
            serde_json::json!({ "unexpected": "shape" }),
            "坏用户行被空行覆盖了"
        );
        // 同一批里主档仍应被正常折叠（证明只有坏的那行被跳过）
        let master = store.get::<DailyAgg>(&master_key(DAY0_STR)).unwrap();
        assert!(master.is_some(), "主档不该因为用户行坏掉而被一起跳过");
    }
}
