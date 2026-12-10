//! 余额自动查询巡检 —— 按账号独立间隔定频拉取上游余额。
//!
//! 对照 Agent2API 的 per-account `usageQuery`（`core/usage_query.rs` 的
//! `spawn_sweeper`）：每个账号自定频（[`AccountSession::usage_query_interval_secs`]），
//! 由本模块的巡检按「上次查询时间 + 间隔」判到期后触发。
//!
//! 设计要点：
//! - **失败不清快照**：查失败时保留上一次成功的结果，只更新 `last_balance_error`，
//!   避免上游抖动把界面上本来有数的余额擦成空白；
//! - **写回前重读**：查询期间数据面可能更新了冷却/统计，直接整条覆盖会把它们冲掉，
//!   所以按 id 重读后再补两个字段；
//! - 只处理 `supports_balance` 的家，其余账号即使配了间隔也跳过（不发无意义请求）。

use futures::StreamExt;
use reqwest::Client;

use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

use super::balance::{self, AccountBalance};
use super::model::AccountSession;
use super::store::AccountSessionStore;

/// 一轮巡检里并发查询的账号数（余额接口普遍 20s 超时，并发太高会把上游打疼）。
const CONCURRENCY: usize = 3;

/// 单家限流闸：保证同一 provider 相邻两次查询的**启动**间隔不小于申报值。
///
/// 进程级、按 provider 一实例（见 [`gate_for`]）——**所有**发起余额查询的路径
/// （自动巡检 [`sweep`]、手动 [`query_manual`]、异步任务 `usage_jobs`）共用同一
/// 把闸。此前每轮 `sweep` 内 new 一个：既让手动路径完全绕开限流，也让
/// `min_interval` 只约束「本轮内相邻启动」，跨轮不生效。
///
/// 只锁「取号」这一段（几微秒），请求本身在锁外并发执行 —— 它限制的是启动
/// 间隔与在飞数量，不是串行化整轮查询。`min_interval = 0` 时直接放行（未申报
/// 策略的家零额外开销）。
///
/// `pub(super)`：`usage_jobs` 经 [`gate_for`] 拿到 `Arc<ProviderGate>` 再调
/// `wait_turn`。类型若保持私有，`gate_for` 的返回类型就是 `private type`
///（E0603，且 `private_interfaces` 告警在 `-D warnings` 下同样致命）。
pub(super) struct ProviderGate {
    /// 申报的最小启动间隔（毫秒）。用原子量而非构造期常量：运行中插件重新
    /// 申报策略时，[`gate_for`] 会就地更新，不必重建闸（重建会把排队者丢掉）。
    min_interval_ms: std::sync::atomic::AtomicU64,
    /// 下一次可启动时刻（预占推进）。只存 Instant，不跨 await 持锁。
    next_ready: tokio::sync::Mutex<Option<tokio::time::Instant>>,
}

impl ProviderGate {
    fn new(min_interval_ms: u64) -> Self {
        Self {
            min_interval_ms: std::sync::atomic::AtomicU64::new(min_interval_ms),
            next_ready: tokio::sync::Mutex::new(None),
        }
    }

    fn set_min_interval(&self, min_interval_ms: u64) {
        self.min_interval_ms
            .store(min_interval_ms, std::sync::atomic::Ordering::Relaxed);
    }

    /// 取一个启动号：锁内只推进 `next_ready`，锁外 sleep。
    ///
    /// 之前的实现把 `sleep` 放在持锁段里，等待方全部串行堵在锁上 —— 语义上
    /// 仍是 0/120/240… 的错峰，但每个等待者都要排队拿锁，抖动更大。现在每个
    /// 调用者先把自己要等的时长算出来（并预占下一个窗口），再各自 sleep。
    ///
    /// 可见性 `pub(super)`：`usage_jobs`（同一父模块下的兄弟）也要用同一把闸，
    /// 三条路径（巡检 / 手动 / 异步任务）对同一家上游的启动节奏必须一致。
    pub(super) async fn wait_turn(&self) {
        let interval = self
            .min_interval_ms
            .load(std::sync::atomic::Ordering::Relaxed);
        if interval == 0 {
            return;
        }
        let wait = {
            let mut guard = self.next_ready.lock().await;
            let now = tokio::time::Instant::now();
            let ready = match *guard {
                Some(previous) => (previous + Duration::from_millis(interval)).max(now),
                None => now,
            };
            *guard = Some(ready);
            ready.saturating_duration_since(now)
        };
        if !wait.is_zero() {
            tokio::time::sleep(wait).await;
        }
    }
}

/// 取该 provider 的进程级闸（首次创建，之后复用；顺带刷新申报值）。
///
/// `min_interval_ms` 每次从 `usage_policy` 重读：插件在运行中新装/卸载或改申报
/// 时，闸的行为立刻跟着变，不需要重启进程。
pub(super) fn gate_for(provider: &str) -> Arc<ProviderGate> {
    static GATES: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Arc<ProviderGate>>>,
    > = std::sync::OnceLock::new();
    let declared = crate::plugin_host::usage_policy::for_provider(provider).min_interval_ms;
    let gates = GATES.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = gates.lock().unwrap_or_else(|error| error.into_inner());
    let gate = guard
        .entry(provider.to_string())
        .or_insert_with(|| Arc::new(ProviderGate::new(declared)))
        .clone();
    drop(guard);
    gate.set_min_interval(declared);
    gate
}

/// 该 provider 的并发上限：`min(宿主 CONCURRENCY, 插件申报 concurrency)`。
pub(super) fn provider_cap(provider: &str) -> usize {
    let declared = crate::plugin_host::usage_policy::for_provider(provider).concurrency;
    declared
        .map_or(CONCURRENCY, |value| value.min(CONCURRENCY))
        .max(1)
}

/// 单账号查询（带「每账号」的超时 + 重试；口径与 `usage_jobs` 的
/// `query_with_retries` 一致，任一次成功即收口）。
///
/// 巡检（[`sweep`]）与手动查询（[`query_manual`]）都走这里：`usageQuery`
/// 的 `retries` / `timeoutSeconds` 对所有查询路径同源生效（上游同义）。
async fn query_with_settings(
    client: &Client,
    session: &AccountSession,
    retries: u32,
    timeout_seconds: u64,
) -> Result<AccountBalance, String> {
    let mut last = Err("余额查询未执行".to_string());
    for attempt in 0..=retries {
        match tokio::time::timeout(
            Duration::from_secs(timeout_seconds.max(1)),
            balance::query_balance(client, session),
        )
        .await
        {
            Ok(Ok(balance)) => return Ok(balance),
            Ok(Err(message)) => last = Err(message),
            Err(_) => last = Err(format!("余额查询超时（{timeout_seconds}s）")),
        }
        if attempt < retries {
            tokio::time::sleep(Duration::from_millis(300 * u64::from(attempt + 1))).await;
        }
    }
    last
}

// ── 全局调度策略（对齐 A2A beta 0d0f00c1 `core/usage_query/schedule.rs`）──

/// 自动余额查询的最短间隔（秒，A2A `MIN_QUERY_INTERVAL_SECONDS`）：
/// 调用后快速补查也不会比它更频繁。
pub const MIN_QUERY_INTERVAL_SECONDS: i64 = 30;

/// 调度运行态：同出口最近一次**后台自动探测**的派发时刻（unix 秒）。
#[derive(Default)]
struct ScheduleState {
    /// (provider, egress) → 最近一次派发时间戳（秒）
    last_egress_dispatch: std::collections::HashMap<(String, String), i64>,
}

fn schedule_state() -> &'static std::sync::Mutex<ScheduleState> {
    static STATE: std::sync::OnceLock<std::sync::Mutex<ScheduleState>> = std::sync::OnceLock::new();
    STATE.get_or_init(|| std::sync::Mutex::new(ScheduleState::default()))
}

/// 出口标识（防风控分组）：同一提供商下相同出口 = 共享 IP 风险组。
///
/// AIGX 的账号只有代理 URL（`AccountSession.proxy`）：空白/`None` 视为直连
/// （同一 provider 的所有直连账号共用一个出口）；非空按去空白后的 URL 分组
/// （同一代理 URI 视为同一出口）。
fn egress_identity(session: &AccountSession) -> String {
    session
        .proxy
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("direct")
        .to_string()
}

/// AIGX 账号间隔（u64 秒）→ 调度用的 i64 秒（防御性饱和转换）。
fn interval_secs_of(session: &AccountSession) -> Option<i64> {
    session
        .usage_query_interval_secs
        .filter(|value| *value > 0)
        .map(|value| i64::try_from(value).unwrap_or(i64::MAX))
}

/// 计算单账号本轮后台自动查询的生效到期时刻与优先级（越小越优先）。
///
/// 返回 `Option<(due_at_secs, priority)>`（`None` = 跳过本轮自动查询）：
/// - priority 0：启用账号在最近一次余额查询后发生了新的模型调用（急需核对消耗）
/// - priority 1：从未查过余额的新账号（首查）
/// - priority 2：常规活跃、固定间隔或空闲到期账号
///
/// 纯函数（`now` 注入，便于单测；不读全局、不 sleep）。参数口径：
/// - `enabled`：账号配置态是否启用（`AccountSession::is_enabled`）；
/// - `last_attempt_at`：上次余额查询时刻（unix 秒；<=0 = 从未）；
/// - `last_call_at`：最近一次真实模型调用时刻（`AccountSession::last_used_at`）；
/// - `shared_egress_count`：同 provider 同出口的候选账号数（>=2 视为共享出口）。
#[allow(clippy::too_many_arguments)]
pub fn effective_due_at(
    enabled: bool,
    configured_interval_secs: i64,
    last_attempt_at: i64,
    last_call_at: Option<i64>,
    shared_egress_count: usize,
    now: i64,
    mode: super::model::UsageScheduleMode,
    settings: crate::config::usage_schedule::UsageScheduleSettings,
) -> Option<(i64, u8)> {
    // 间隔 <= 0：AIGX 语义为「未开启自动查询」，任何策略都不触发。
    if configured_interval_secs <= 0 {
        return None;
    }
    // 单账号显式选择「严格按固定间隔」：跳过全局补查、空闲降频、禁用策略与错峰。
    if mode == super::model::UsageScheduleMode::Fixed {
        if last_attempt_at <= 0 {
            return Some((0, 1));
        }
        return Some((last_attempt_at.saturating_add(configured_interval_secs), 2));
    }

    // 已禁用账号：先按全局禁用策略处理（Skip 模式下即便从未查过也跳过自动轮询）。
    if !enabled {
        return match settings.disabled_mode {
            crate::config::usage_schedule::DisabledAccountScheduleMode::Skip => None,
            crate::config::usage_schedule::DisabledAccountScheduleMode::Throttle => {
                if last_attempt_at <= 0 {
                    return Some((0, 1));
                }
                let min_secs = settings.disabled_min_interval_minutes.saturating_mul(60);
                let interval = configured_interval_secs.max(min_secs);
                Some((last_attempt_at.saturating_add(interval), 2))
            }
            crate::config::usage_schedule::DisabledAccountScheduleMode::FollowAccount => {
                if last_attempt_at <= 0 {
                    return Some((0, 1));
                }
                Some((last_attempt_at.saturating_add(configured_interval_secs), 2))
            }
        };
    }

    if last_attempt_at <= 0 {
        return Some((0, 1));
    }

    let active_window_secs = settings.active_window_minutes.saturating_mul(60);
    let recent_call =
        last_call_at.filter(|ts| *ts > 0 && now.saturating_sub(*ts) <= active_window_secs);
    if let Some(call_ts) = recent_call {
        if settings.active_recheck_enabled && call_ts > last_attempt_at {
            // 上次查余额之后产生了真实模型调用：满足短冷却与上游落账缓冲即补查一次。
            let fast_secs = configured_interval_secs
                .min(settings.active_recheck_seconds)
                .max(MIN_QUERY_INTERVAL_SECONDS);
            let after_attempt = last_attempt_at.saturating_add(fast_secs);
            let after_call = call_ts.saturating_add(settings.active_settle_seconds);
            return Some((after_attempt.max(after_call), 0));
        }
        // 近期活跃且已核对过最近一次调用（或关闭了快速补查）：按账号配置间隔巡检。
        return Some((last_attempt_at.saturating_add(configured_interval_secs), 2));
    }

    // 长期无模型调用：开启空闲降频时纳入长间隔队列，否则直接按账号配置间隔。
    let interval = if settings.idle_throttle_enabled {
        let idle_floor_secs = if shared_egress_count >= 2 {
            settings.shared_egress_idle_min_minutes.saturating_mul(60)
        } else {
            settings.idle_min_interval_minutes.saturating_mul(60)
        };
        configured_interval_secs.max(idle_floor_secs)
    } else {
        configured_interval_secs
    };
    Some((last_attempt_at.saturating_add(interval), 2))
}

/// 从候选列表中挑出本轮真正到期、且满足同出口错峰约束的账号集合。
///
/// 纯函数变体（`last_dispatch` 注入，单测可复现）：候选元组为
/// `(session, configured_interval_secs, last_attempt_at)`。
fn select_due_with(
    candidates: Vec<(AccountSession, i64, i64)>,
    now: i64,
    settings: crate::config::usage_schedule::UsageScheduleSettings,
    last_dispatch: &mut std::collections::HashMap<(String, String), i64>,
) -> Vec<AccountSession> {
    use std::collections::HashMap;
    if candidates.is_empty() {
        return Vec::new();
    }
    // 出口分组计数（同 provider 同出口视为共享 IP 风险组）。
    let mut egress_counts: HashMap<(String, String), usize> = HashMap::new();
    let keyed: Vec<(AccountSession, i64, i64, (String, String))> = candidates
        .into_iter()
        .map(|(session, interval, last_attempt)| {
            let key = (session.provider.clone(), egress_identity(&session));
            *egress_counts.entry(key.clone()).or_default() += 1;
            (session, interval, last_attempt, key)
        })
        .collect();

    // 已到期候选（携带错峰决策所需的上下文）。
    struct ReadyAccount {
        priority: u8,
        due_at: i64,
        egress_key: (String, String),
        shared_count: usize,
        mode: super::model::UsageScheduleMode,
        session: AccountSession,
    }
    let mut ready: Vec<ReadyAccount> = Vec::new();
    for (session, configured_interval, last_attempt_at, egress_key) in keyed {
        let shared_count = egress_counts.get(&egress_key).copied().unwrap_or(1);
        let Some((due_at, priority)) = effective_due_at(
            session.is_enabled(),
            configured_interval,
            last_attempt_at,
            session.last_used_at,
            shared_count,
            now,
            session.usage_query.schedule_mode,
            settings,
        ) else {
            continue;
        };
        if due_at <= now {
            ready.push(ReadyAccount {
                priority,
                due_at,
                egress_key,
                shared_count,
                mode: session.usage_query.schedule_mode,
                session,
            });
        }
    }
    if ready.is_empty() {
        return Vec::new();
    }
    // 刚调用过的账号优先，其次按最久未刷顺序排队（due_at 越小越先到期）。
    ready.sort_by_key(|item| (item.priority, item.due_at));

    let stagger_secs = settings.shared_egress_stagger_seconds;
    let mut picked = Vec::new();
    for ReadyAccount {
        egress_key,
        shared_count,
        mode,
        session,
        ..
    } in ready
    {
        let shared = settings.shared_egress_stagger_enabled && shared_count >= 2;
        if shared && mode == super::model::UsageScheduleMode::Global {
            if let Some(last) = last_dispatch.get(&egress_key) {
                if now.saturating_sub(*last) < stagger_secs {
                    continue;
                }
            }
            last_dispatch.insert(egress_key, now);
        } else if shared {
            // Fixed 模式账号本身不被错峰阻挡，但仍记录出口派发时刻，
            // 让同出口其他全局账号顺延避峰。
            last_dispatch.insert(egress_key, now);
        }
        picked.push(session);
    }
    picked
}

/// [`select_due_with`] 的生产包装：用进程级出口派发状态。
fn select_due(
    candidates: Vec<(AccountSession, i64, i64)>,
    now: i64,
    settings: crate::config::usage_schedule::UsageScheduleSettings,
) -> Vec<AccountSession> {
    let mut guard = schedule_state()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    select_due_with(candidates, now, settings, &mut guard.last_egress_dispatch)
}

/// 该账号是否到期需要查余额。
///
/// 走全局调度策略（活跃补查/空闲降频/禁用策略/fixed 直通），供单账号判定
/// 复用；`sweep` 走 [`select_due`]（额外做同出口计数与错峰）。
#[allow(dead_code)] // 预留/线表符号：单账号判定 API（巡检走 select_due，见 main.rs 债务清单）
pub fn is_due(session: &AccountSession, now: i64) -> bool {
    let Some(interval) = interval_secs_of(session) else {
        return false;
    };
    if !balance::supports_balance(&session.provider) {
        return false;
    }
    let settings = crate::config::usage_schedule::usage_schedule_settings();
    effective_due_at(
        session.is_enabled(),
        interval,
        session.last_balance_at.unwrap_or(0),
        session.last_used_at,
        1,
        now,
        session.usage_query.schedule_mode,
        settings,
    )
    .is_some_and(|(due_at, _)| due_at <= now)
}

/// 归一读数的快照形状（与 `GET /api/account-sessions/:id/balance` 的 data 同构）。
fn snapshot(balance: &AccountBalance) -> serde_json::Value {
    serde_json::json!({
        "available": balance.available,
        "unit": balance.unit,
        "wallets": balance.wallets,
        "subscription": balance.subscription,
    })
}

/// 巡检一轮：查所有到期账号的余额并写回快照。返回成功查询数。
///
/// **到期判定走全局调度策略**（对齐 A2A `core/usage_query/schedule.rs`）：
/// - 最近真实调用（`last_used_at`）落在活跃窗口内且发生在上次查余额之后
///   → 按「补查间隔 + 落账缓冲」快速补查（优先级最高）；
/// - 长期无调用的空闲账号按全局下限降频（同出口多账号用更长的共享下限）；
/// - 已禁用账号按 `disabledMode` 处理（降频 / 跟随账号 / 跳过）；
/// - 单账号 `usageQuery.schedule_mode = fixed` 严格按自身间隔，跳过以上规则；
/// - 同 provider 同出口的多账号按 `sharedEgressStaggerSeconds` 串行错峰。
///
/// **按家限流**（对齐上游 v3.5.1 `usage_policy`）：到期账号先按 provider 分组，
/// 同一家的并发上限 = `min(宿主 CONCURRENCY, 插件申报 concurrency)`，相邻两次
/// 查询启动间隔 ≥ 插件申报的 `minIntervalMs`。组间顺序执行，未申报策略的家行为
/// 与从前逐字节一致。闸是**进程级**的（[`gate_for`]），与手动查询、`usage_jobs`
/// 共用 —— 三条路径对同一家上游的启动节奏因此一致。全局错峰与 provider 闸叠加。
pub async fn sweep(pool: &AccountSessionStore, client: &Client) -> u64 {
    let now = chrono::Utc::now().timestamp();
    let settings = crate::config::usage_schedule::usage_schedule_settings();
    let candidates: Vec<(AccountSession, i64, i64)> = pool
        .all()
        .into_iter()
        .filter(|session| balance::supports_balance(&session.provider))
        .filter_map(|session| {
            let interval = interval_secs_of(&session)?;
            let last_attempt = session.last_balance_at.unwrap_or(0);
            Some((session, interval, last_attempt))
        })
        .collect();
    let targets = select_due(candidates, now, settings);
    if targets.is_empty() {
        return 0;
    }

    let mut by_provider: std::collections::BTreeMap<String, Vec<AccountSession>> =
        std::collections::BTreeMap::new();
    for session in targets {
        by_provider
            .entry(session.provider.clone())
            .or_default()
            .push(session);
    }

    let mut results = Vec::new();
    for (provider, group) in by_provider {
        // 进程级闸 + 按家并发上限：与手动查询、异步任务共用同一套口径。
        let cap = provider_cap(&provider);
        let gate = gate_for(&provider);
        let batch = futures::stream::iter(group)
            .map(|session| {
                let client = client.clone();
                let gate = gate.clone();
                async move {
                    // 同一家的相邻请求先排队（间隔不够就补足），再并发执行
                    gate.wait_turn().await;
                    let config = session.usage_query.normalized();
                    let outcome = query_with_settings(
                        &client,
                        &session,
                        config.retries,
                        config.timeout_seconds,
                    )
                    .await;
                    (session.id, outcome)
                }
            })
            .buffer_unordered(cap)
            .collect::<Vec<_>>()
            .await;
        results.extend(batch);
    }

    let mut done = 0u64;
    for (id, outcome) in results {
        // 重读：查询期间数据面可能更新了冷却/成功率，整条覆盖会把它们冲掉
        let Some(mut current) = pool.get(&id) else {
            continue;
        };
        current.last_balance_at = Some(now);
        match outcome {
            Ok(balance) => {
                current.last_balance = Some(snapshot(&balance));
                current.last_balance_error = None;
                done += 1;
            }
            Err(message) => {
                tracing::warn!("account {id} balance query failed: {message}");
                current.last_balance_error = Some(message);
            }
        }
        if let Err(error) = pool.upsert(current) {
            tracing::warn!("account {id} balance snapshot not saved: {error}");
        }
    }
    done
}

// ── 手动查询与快照（Phase1-A3，对齐上游 accounts_usage.rs）─────────

/// 一行查询结论（手动与快照同形，快照行多一个自己的 `at`）。
fn result_row(
    id: &str,
    name: &str,
    provider: &str,
    usage: Option<Value>,
    error: Option<String>,
) -> Value {
    serde_json::json!({
        "id": id,
        "name": name,
        "provider": provider,
        "usage": usage,
        "error": error,
    })
}

/// 写回一行查询结论（失败不清快照；写回前重读防冲掉数据面更新）。
fn persist_outcome(
    pool: &AccountSessionStore,
    id: &str,
    outcome: Result<AccountBalance, String>,
    now: i64,
) {
    let Some(mut current) = pool.get(id) else {
        return;
    };
    current.last_balance_at = Some(now);
    match outcome {
        Ok(balance) => {
            current.last_balance = Some(snapshot(&balance));
            current.last_balance_error = None;
        }
        Err(message) => {
            current.last_balance_error = Some(message);
        }
    }
    if let Err(error) = pool.upsert(current) {
        tracing::warn!("account {id} balance snapshot not saved: {error}");
    }
}

/// 手动批量/单账号余额查询（对齐上游 `query_all` 语义）：
/// - `id` 缺省 = 全部**支持查询**的账号（不看启用状态——禁用只管转发，
///   与余额查询无关，照抄上游说明）；
/// - `id` 给定 = 只查这一个（单行「余额」按钮），未知 id 记 not_found 行。
///
/// 有界并发**按家**限流（与 [`sweep`] 同口径）：组内
/// `min(CONCURRENCY, 申报 concurrency)`，相邻启动间隔 ≥ 申报值，组间顺序执行。
/// 逐账号写回快照。返回 (results, skipped)——skipped 是「凭证不完整等被跳过」
/// 的数量，与上游同义。
pub async fn query_manual(
    pool: &AccountSessionStore,
    client: &Client,
    id: Option<&str>,
) -> (Vec<Value>, usize) {
    let now = chrono::Utc::now().timestamp();
    let targets: Vec<AccountSession> = match id {
        Some(id) => pool
            .get(id)
            .filter(|s| balance::supports_balance(&s.provider))
            .into_iter()
            .collect(),
        None => pool
            .all()
            .into_iter()
            .filter(|s| balance::supports_balance(&s.provider))
            .collect(),
    };
    if id.is_some() && targets.is_empty() {
        return (
            vec![result_row(
                id.unwrap_or_default(),
                "",
                "",
                None,
                Some("账号不存在或该供应商暂不支持余额查询".to_string()),
            )],
            0,
        );
    }
    // 按家分组后组内限流的**并发**执行：手动路径此前是全局 `CONCURRENCY`
    // 一把梭 —— 200 个账号点「查询全部余额」= 200 路打向十几家上游，而定时
    // 巡检却是按家限流的（同产品里两条口径互相矛盾）。这里与 [`sweep`] 同源：
    // 组内 `min(CONCURRENCY, 申报 concurrency)` + 相邻启动间隔 ≥ 申报值。
    let mut by_provider: std::collections::BTreeMap<String, Vec<AccountSession>> =
        std::collections::BTreeMap::new();
    for session in targets {
        by_provider
            .entry(session.provider.clone())
            .or_default()
            .push(session);
    }
    let mut collected = Vec::new();
    for (provider, group) in by_provider {
        let cap = provider_cap(&provider);
        let gate = gate_for(&provider);
        let batch = futures::stream::iter(group)
            .map(|session| {
                let client = client.clone();
                let gate = gate.clone();
                async move {
                    gate.wait_turn().await;
                    let config = session.usage_query.normalized();
                    let outcome = query_with_settings(
                        &client,
                        &session,
                        config.retries,
                        config.timeout_seconds,
                    )
                    .await;
                    (session.id, session.name, session.provider, outcome)
                }
            })
            .buffer_unordered(cap)
            .collect::<Vec<_>>()
            .await;
        collected.extend(batch);
    }
    let results = collected;
    let mut rows = Vec::with_capacity(results.len());
    for (id, name, provider, outcome) in results {
        let (usage, error) = match &outcome {
            Ok(balance) => (Some(snapshot(balance)), None),
            Err(message) => (None, Some(message.clone())),
        };
        persist_outcome(pool, &id, outcome, now);
        rows.push(result_row(&id, &name, &provider, usage, error));
    }
    (rows, 0)
}

/// 各账号最近一次查询结论快照（对齐上游 `usage_query::snapshot`）：
/// 界面轮询这一份即可跟上自动/手动两条来源的节奏。行带自己的 `at`
///（unix 秒；None = 从未查过，不出现在 results）。skipped = 支持查询
/// 但从未查过的账号数（界面可显示「n 个未查询」）。
pub fn snapshot_all(pool: &AccountSessionStore) -> (Vec<Value>, usize) {
    snapshot_rows(pool.all(), None)
}

/// 指定 id 集合的最近结论快照（上游 `GET /api/accounts/usage/snapshot?ids=`
/// 与 `POST /api/accounts/usage/snapshot {ids}` 的 scoped 形态）。
///
/// 只回给定的 id；未知 id 自然不在结果里，**支持余额但从未查过**的计入
/// `skipped`（与全量快照同义）。A2A 的 `stale`（查询配置指纹漂移）在 AIGX
/// 无对应事实（不存指纹），不伪造该字段。
pub fn snapshot_scoped(pool: &AccountSessionStore, ids: &[String]) -> (Vec<Value>, usize) {
    let wanted: std::collections::HashSet<&str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty())
        .collect();
    snapshot_rows(pool.all(), Some(&wanted))
}

fn snapshot_rows(
    sessions: Vec<AccountSession>,
    wanted: Option<&std::collections::HashSet<&str>>,
) -> (Vec<Value>, usize) {
    let mut results = Vec::new();
    let mut skipped = 0usize;
    for session in sessions {
        if let Some(wanted) = wanted {
            if !wanted.contains(session.id.as_str()) {
                continue;
            }
            // scoped 请求里「不支持余额」的账号也算跳过（让界面能说清为什么没数）
            if !balance::supports_balance(&session.provider) {
                skipped += 1;
                continue;
            }
        } else if !balance::supports_balance(&session.provider) {
            continue;
        }
        match (session.last_balance_at, session.last_balance.clone()) {
            (Some(at), usage) => results.push(serde_json::json!({
                "id": session.id,
                "name": session.name,
                "provider": session.provider,
                "usage": usage,
                "error": session.last_balance_error,
                "at": at,
            })),
            (None, _) => skipped += 1,
        }
    }
    (results, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_only_when_interval_set_and_supported() {
        let mut session = AccountSession::new("ch", "acct");
        session.provider = "qoder".to_string();
        // 没配间隔：从来不查
        assert!(!is_due(&session, 1_000_000));
        session.usage_query_interval_secs = Some(3600);
        // 从没查过 → 立刻到期
        assert!(is_due(&session, 1_000_000));
        session.last_balance_at = Some(1_000_000);
        assert!(!is_due(&session, 1_000_000 + 3_599));
        assert!(is_due(&session, 1_000_000 + 3_600));
        // 不支持余额的家即使配了间隔也不查
        session.provider = "openai".to_string();
        assert!(!is_due(&session, 1_000_000 + 100_000));
    }

    // ── 全局调度策略 ────────────────────────────────────────────────

    use crate::account_session::model::UsageScheduleMode;
    use crate::config::usage_schedule::{DisabledAccountScheduleMode, UsageScheduleSettings};

    fn sched_session(
        id: &str,
        provider: &str,
        interval: u64,
        last_attempt: Option<i64>,
        last_call: Option<i64>,
    ) -> AccountSession {
        let mut session = AccountSession::new("ch", id);
        // 测试断言按 id 匹配派发结果：固定成可读 id（new 默认生成随机 uuid）。
        session.id = id.to_string();
        session.provider = provider.to_string();
        session.usage_query_interval_secs = Some(interval);
        session.last_balance_at = last_attempt;
        session.last_used_at = last_call;
        session
    }

    /// 活跃窗口内的新调用 → 快速补查（priority 0），并受落账缓冲约束；
    /// 窗口外调用不升级。
    #[test]
    fn active_recheck_promotes_after_real_call_with_settle_buffer() {
        let settings = UsageScheduleSettings::default(); // 窗口10分/补查60s/落账10s
        let now = 20_000_000i64;
        let last_attempt = now - 90;
        let (due, priority) = effective_due_at(
            true,
            600,
            last_attempt,
            Some(now - 15),
            3,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(priority, 0);
        assert!(due <= now, "补查应已到期: {due} <= {now}");
        // 刚调用完 3 秒：等满 10 秒落账缓冲，不会立即打上游。
        let (due_soon, priority_soon) = effective_due_at(
            true,
            600,
            last_attempt,
            Some(now - 3),
            1,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(priority_soon, 0);
        assert_eq!(due_soon, now + 7);
        // 窗口外的调用不算活跃：按账号配置间隔。
        let (due_idle, priority_idle) = effective_due_at(
            true,
            600,
            last_attempt,
            Some(now - 3600),
            1,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(priority_idle, 2);
        assert_eq!(due_idle, last_attempt + 600);
    }

    /// 关闭快速补查/空闲降频时回落到账号自身间隔。
    #[test]
    fn toggles_fall_back_to_account_interval() {
        let custom = UsageScheduleSettings {
            active_recheck_enabled: false,
            idle_throttle_enabled: false,
            ..UsageScheduleSettings::default()
        };
        let now = 25_000_000i64;
        let last_attempt = now - 120;
        // 有新调用但关闭了补查：仍按 600 秒
        let (due, priority) = effective_due_at(
            true,
            600,
            last_attempt,
            Some(now - 20),
            1,
            now,
            UsageScheduleMode::Global,
            custom,
        )
        .unwrap();
        assert_eq!(priority, 2);
        assert_eq!(due, last_attempt + 600);
        // 空闲且关闭降频：按 120 秒（立即到期）
        let (due_idle, _) = effective_due_at(
            true,
            120,
            last_attempt,
            None,
            3,
            now,
            UsageScheduleMode::Global,
            custom,
        )
        .unwrap();
        assert_eq!(due_idle, last_attempt + 120);
        assert!(due_idle <= now);
    }

    /// 空闲降频：独享出口用 idle 下限，同出口共享用更长的共享下限。
    #[test]
    fn idle_accounts_are_throttled_longer_on_shared_egress() {
        let settings = UsageScheduleSettings::default(); // idle 10min / shared 15min
        let now = 10_000_000i64;
        let last_attempt = now - 600;
        let (due_solo, _) = effective_due_at(
            true,
            600,
            last_attempt,
            None,
            1,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(due_solo, last_attempt + 600);
        assert!(due_solo <= now);
        let (due_shared, _) = effective_due_at(
            true,
            600,
            last_attempt,
            None,
            3,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(due_shared, last_attempt + 900, "同出口下限 15 分钟");
        assert!(due_shared > now);
    }

    /// 禁用账号三策略：throttle 取 max(账号间隔, 禁用下限)；followAccount
    /// 照账号；skip 直接跳过（从未查过也不查）。
    #[test]
    fn disabled_account_policies() {
        let settings = UsageScheduleSettings::default(); // disabled 20min
        let now = 30_000_000i64;
        let last_attempt = now - 600;
        let (due_throttle, _) = effective_due_at(
            false,
            600,
            last_attempt,
            None,
            1,
            now,
            UsageScheduleMode::Global,
            settings,
        )
        .unwrap();
        assert_eq!(due_throttle, last_attempt + 1200);
        let follow = UsageScheduleSettings {
            disabled_mode: DisabledAccountScheduleMode::FollowAccount,
            ..settings
        };
        let (due_follow, _) = effective_due_at(
            false,
            300,
            last_attempt,
            None,
            1,
            now,
            UsageScheduleMode::Global,
            follow,
        )
        .unwrap();
        assert_eq!(due_follow, last_attempt + 300);
        let skip = UsageScheduleSettings {
            disabled_mode: DisabledAccountScheduleMode::Skip,
            ..settings
        };
        assert!(
            effective_due_at(false, 600, 0, None, 1, now, UsageScheduleMode::Global, skip,)
                .is_none()
        );
        // 启用账号不受禁用策略影响
        let (due_enabled, _) = effective_due_at(
            true,
            600,
            last_attempt,
            None,
            1,
            now,
            UsageScheduleMode::Global,
            skip,
        )
        .unwrap();
        assert_eq!(due_enabled, last_attempt + 600);
    }

    /// fixed 模式跳过补查/降频/禁用/错峰：严格按账号自身间隔。
    #[test]
    fn fixed_mode_bypasses_global_rules() {
        let strict = UsageScheduleSettings {
            active_recheck_enabled: true,
            idle_throttle_enabled: true,
            disabled_mode: DisabledAccountScheduleMode::Skip,
            shared_egress_stagger_enabled: true,
            shared_egress_stagger_seconds: 120,
            ..UsageScheduleSettings::default()
        };
        let now = 35_000_000i64;
        let last_attempt = now - 60;
        // 即使空闲 + 已禁用 + 共享出口，仍严格按 60 秒
        let (due, priority) = effective_due_at(
            false,
            60,
            last_attempt,
            None,
            5,
            now,
            UsageScheduleMode::Fixed,
            strict,
        )
        .unwrap();
        assert_eq!(priority, 2);
        assert_eq!(due, last_attempt + 60);
        // 从未查过：立即首查
        let (due_first, priority_first) =
            effective_due_at(false, 60, 0, None, 5, now, UsageScheduleMode::Fixed, strict).unwrap();
        assert_eq!(priority_first, 1);
        assert_eq!(due_first, 0);
    }

    /// 间隔 <= 0（AIGX 语义 = 未开启自动查询）：任何模式都不触发。
    #[test]
    fn zero_interval_never_triggers() {
        let settings = UsageScheduleSettings::default();
        assert!(effective_due_at(
            true,
            0,
            0,
            None,
            1,
            100,
            UsageScheduleMode::Global,
            settings
        )
        .is_none());
        assert!(
            effective_due_at(true, 0, 0, None, 1, 100, UsageScheduleMode::Fixed, settings)
                .is_none()
        );
    }

    /// 快速补查（调用发生在最近一次查询之后）不突破最短 30 秒。
    #[test]
    fn fast_recheck_respects_minimum_interval() {
        let custom = UsageScheduleSettings {
            active_settle_seconds: 0,
            ..UsageScheduleSettings::default()
        };
        let now = 40_000_000i64;
        // 账号间隔 10s、上次查于 100s 前、调用发生于 80s 前（晚于上次查询、
        // 仍在 10 分窗口内）→ 走快速补查：min(10,60).max(30)=30s。
        let (due, priority) = effective_due_at(
            true,
            10,
            now - 100,
            Some(now - 80),
            1,
            now,
            UsageScheduleMode::Global,
            custom,
        )
        .unwrap();
        assert_eq!(priority, 0);
        assert_eq!(due, now - 70, "补查间隔下限 30 秒");
    }

    /// 出口标识：空白/缺省 = direct；代理 URL 去空白后分组。
    #[test]
    fn egress_identity_groups_direct_and_proxy_urls() {
        let mut session = AccountSession::new("ch", "x");
        assert_eq!(egress_identity(&session), "direct");
        session.proxy = Some("  ".into());
        assert_eq!(egress_identity(&session), "direct");
        session.proxy = Some(" http://127.0.0.1:7890 ".into());
        assert_eq!(egress_identity(&session), "http://127.0.0.1:7890");
    }

    /// 同出口错峰：同一 (provider, direct) 组每轮只放行一个（stagger 窗口内），
    /// 独立代理出口互不影响；窗口过后放行。
    #[test]
    fn select_due_staggers_shared_egress_and_separates_proxies() {
        let settings = UsageScheduleSettings::default(); // stagger 10s
        let now = 50_000_000i64;
        let old = now - 7_200;
        let a1 = sched_session("a1", "qoder", 600, Some(old), None);
        let a2 = sched_session("a2", "qoder", 600, Some(old), None);
        let mut proxied = sched_session("b1", "qoder", 600, Some(old), None);
        proxied.proxy = Some("http://127.0.0.1:7890".into());
        let mut dispatch = std::collections::HashMap::new();
        let first = select_due_with(
            vec![
                (a1.clone(), 600, old),
                (a2.clone(), 600, old),
                (proxied, 600, old),
            ],
            now,
            settings,
            &mut dispatch,
        );
        let ids: Vec<&str> = first.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids.len(), 2, "直连组只放行一个 + 独立代理不受影响");
        assert!(ids.contains(&"b1"));
        assert!(ids.contains(&"a1") ^ ids.contains(&"a2"));
        // 错峰窗口内（10 秒），另一个直连账号继续排队
        let too_soon = select_due_with(
            vec![(a1.clone(), 600, now), (a2.clone(), 600, old)],
            now + 5,
            settings,
            &mut dispatch,
        );
        assert!(too_soon.is_empty());
        // 超过窗口后放行
        let later = select_due_with(
            vec![(a1, 600, now), (a2, 600, old)],
            now + 10,
            settings,
            &mut dispatch,
        );
        assert_eq!(later.len(), 1);
        assert_eq!(later[0].id, "a2");
    }

    /// 关闭同出口错峰后立即派发；fixed 账号不被阻挡但会占用出口窗口，
    /// 让同出口全局账号顺延。
    #[test]
    fn stagger_toggle_and_fixed_egress_reservation() {
        let now = 60_000_000i64;
        let old = now - 7_200;
        let settings = UsageScheduleSettings::default();
        // fixed 两个账号：本轮都派发，并记录出口派发时刻
        let mut f1 = sched_session("f1", "qoder", 60, Some(old), None);
        let mut f2 = sched_session("f2", "qoder", 60, Some(old), None);
        f1.usage_query.schedule_mode = UsageScheduleMode::Fixed;
        f2.usage_query.schedule_mode = UsageScheduleMode::Fixed;
        let mut dispatch = std::collections::HashMap::new();
        let picked = select_due_with(
            vec![(f1, 60, old), (f2, 60, old)],
            now,
            settings,
            &mut dispatch,
        );
        assert_eq!(picked.len(), 2, "fixed 账号不被同出口错峰阻挡");
        let key = ("qoder".to_string(), "direct".to_string());
        assert_eq!(dispatch.get(&key), Some(&now), "fixed 也应占用出口窗口");
        // 同出口两个全局账号在错峰窗口内都被顺延
        let g1 = sched_session("g1", "qoder", 60, Some(old), None);
        let g2 = sched_session("g2", "qoder", 60, Some(old), None);
        let blocked = select_due_with(
            vec![(g1.clone(), 60, old), (g2.clone(), 60, old)],
            now + 5,
            settings,
            &mut dispatch,
        );
        assert!(blocked.is_empty());
        let allowed = select_due_with(
            vec![(g1, 60, old), (g2, 60, old)],
            now + 10,
            settings,
            &mut dispatch,
        );
        assert_eq!(allowed.len(), 1);
        // 关闭错峰 → 窗口内也立即派发
        let no_stagger = UsageScheduleSettings {
            shared_egress_stagger_enabled: false,
            ..settings
        };
        let g3 = sched_session("g3", "qoder", 60, Some(old), None);
        let g4 = sched_session("g4", "qoder", 60, Some(old), None);
        let immediate = select_due_with(
            vec![(g3, 60, old), (g4, 60, old)],
            now + 5,
            no_stagger,
            &mut dispatch,
        );
        assert_eq!(immediate.len(), 2, "关闭错峰后不受窗口限制");
    }

    /// is_due 复用全局策略：禁用账号按 throttle 下限、fixed 严格按自身间隔。
    #[test]
    fn is_due_applies_disabled_and_fixed_rules() {
        let now = 70_000_000i64;
        let mut disabled = sched_session("d", "qoder", 600, Some(now - 100), None);
        disabled.status = "disabled".to_string();
        // 默认 disabledMode=throttle（20 分钟下限）→ 100 秒前查过远未到期
        assert!(!is_due(&disabled, now));
        let mut fixed = sched_session("f", "qoder", 600, Some(now - 100), None);
        fixed.usage_query.schedule_mode = UsageScheduleMode::Fixed;
        assert!(!is_due(&fixed, now));
        assert!(is_due(&fixed, now + 500));
    }

    /// 单家限流闸：第二次放行必须等满 min_interval。
    #[tokio::test]
    async fn provider_gate_enforces_min_interval() {
        let gate = Arc::new(ProviderGate::new(120));
        let started = tokio::time::Instant::now();
        gate.wait_turn().await;
        let first = started.elapsed();
        gate.wait_turn().await;
        let second = started.elapsed();
        assert!(first < Duration::from_millis(80), "首次不该等待: {first:?}");
        assert!(
            second >= Duration::from_millis(120),
            "第二次必须等满间隔: {second:?}"
        );
        assert!(
            second < Duration::from_millis(400),
            "不该被额外拖长: {second:?}"
        );
    }

    /// 并发等待者按号次错峰，且都不在持锁段里睡（三个一起抢）。
    #[tokio::test]
    async fn provider_gate_spaces_concurrent_waiters() {
        let gate = Arc::new(ProviderGate::new(60));
        let start = tokio::time::Instant::now();
        let mut handles = Vec::new();
        for _ in 0..3 {
            let gate = gate.clone();
            handles.push(tokio::spawn(async move {
                gate.wait_turn().await;
                start.elapsed()
            }));
        }
        let mut elapsed = Vec::new();
        for handle in handles {
            if let Ok(value) = handle.await {
                elapsed.push(value);
            }
        }
        elapsed.sort();
        assert_eq!(elapsed.len(), 3, "三个等待者都必须放行");
        assert!(
            elapsed[1] >= Duration::from_millis(50),
            "第二个必须错峰: {elapsed:?}"
        );
        assert!(
            elapsed[2] >= Duration::from_millis(110),
            "第三个必须再错一格: {elapsed:?}"
        );
    }

    /// 间隔为 0（未申报策略）→ 直接放行，零等待。
    #[tokio::test]
    async fn provider_gate_zero_interval_never_waits() {
        let gate = Arc::new(ProviderGate::new(0));
        let started = tokio::time::Instant::now();
        for _ in 0..50 {
            gate.wait_turn().await;
        }
        assert!(
            started.elapsed() < Duration::from_millis(60),
            "0 间隔不该累积等待: {:?}",
            started.elapsed()
        );
    }
}
