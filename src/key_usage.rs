//! 网关 API Key 的用量限制配置、独立台账、窗口统计与请求准入
//! （对齐 Agent2API v3.6.1 `core/key_usage.rs`）。
//!
//! ── 设计取舍 ──────────────────────────────────────────────────
//! 1. **二选一指标**：每把 Key 可配置「Token 用量」或「请求次数」其中之一
//!    （[`UsageLimitMetric`]），按需填写每日 / 每周 / 每月（本地时区自然周期
//!    自动重置）与累计总量（不自动重置，可调高或手动清零）四项上限，留空即不限制。
//! 2. **独立台账**：与请求明细 `reqlog:*` 脱钩，清理请求日志或容量裁剪不会回退
//!    已用额度；按请求 id 幂等写入（`INSERT OR IGNORE` / `put_if_absent`），
//!    手动清零与删 Key 只动台账，不影响历史报表。
//! 3. **后端双实现**：默认构建（`sqlite-kv`）在 SQLite 的
//!    `api_key_usage_events` 表（见 `db/schema_api_key_usage.sql`）上做窗口聚合，
//!    吃 `idx_api_key_usage_events_key_ts` 索引；PostgreSQL / JSON 文件后端
//!    （`--no-default-features`）降级为同一 `FileStore` 上的 KV 台账
//!    （`keyusage:{key_id}:{ts}:{id}`），语义一致、幂等口径一致。
//! 4. **锁序安全**：绝不在持有内存缓存锁时调用 `FileStore`，也不在持锁时写
//!    事件日志，避免与存储连接锁发生死锁（与 `log::daily_agg` 的
//!    「聚合锁 → 连接锁」同一口径）。
//!
//! 用量限制本身以旁路 KV 键 `keyusage_limit:{key_id}` 保存（不改 `ApiKey`
//! 结构体，升级绝不作废已有 Key），与台账同属本模块，删 Key 时一并清理。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use axum::http::StatusCode;
use axum::Json;
use chrono::{Datelike, Duration, Local, TimeZone};
use serde_json::{json, Value};

use crate::storage::FileStore;

/// 与 JS `Number.MAX_SAFE_INTEGER` 对齐的上界，避免前后端往返精度丢失。
pub const MAX_USAGE_LIMIT: i64 = 9_007_199_254_740_991;

/// 每把网关 Key 的最大并发请求上限（与 Agent2API `MAX_KEY_CONCURRENT` 对齐）。
pub const MAX_KEY_CONCURRENT: u32 = 10_000;

/// 用量限制配置的 KV 键前缀（旁路，不写进 `ApiKey`）。
const LIMIT_PREFIX: &str = "keyusage_limit:";
/// KV 降级台账的键前缀。
const EVENT_PREFIX: &str = "keyusage:";

/// 用量计量维度（二选一）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsageLimitMetric {
    Tokens,
    Requests,
}

impl UsageLimitMetric {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tokens => "tokens",
            Self::Requests => "requests",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "tokens" => Some(Self::Tokens),
            "requests" => Some(Self::Requests),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Tokens => "Token 用量",
            Self::Requests => "请求次数",
        }
    }
}

/// 统计周期类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitPeriod {
    Daily,
    Weekly,
    Monthly,
    Total,
}

impl LimitPeriod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Daily => "daily",
            Self::Weekly => "weekly",
            Self::Monthly => "monthly",
            Self::Total => "total",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Daily => "每日",
            Self::Weekly => "每周",
            Self::Monthly => "每月",
            Self::Total => "累计",
        }
    }
}

/// 单把网关 Key 的用量限制配置；四项上限全空则视为不限制。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyUsageLimit {
    pub metric: UsageLimitMetric,
    pub daily: Option<i64>,
    pub weekly: Option<i64>,
    pub monthly: Option<i64>,
    pub total: Option<i64>,
}

impl KeyUsageLimit {
    pub fn is_active(&self) -> bool {
        self.daily.is_some_and(|v| v > 0)
            || self.weekly.is_some_and(|v| v > 0)
            || self.monthly.is_some_and(|v| v > 0)
            || self.total.is_some_and(|v| v > 0)
    }

    /// 读侧容错解析：旧配置缺失、类型不符或全部上限为空/非正数时返回 `None`，
    /// 遵循「升级绝不作废已有 Key」的硬不变量。
    pub fn from_value(value: Option<&Value>) -> Option<Self> {
        let map = value?.as_object()?;
        let metric = map
            .get("metric")
            .and_then(Value::as_str)
            .and_then(UsageLimitMetric::parse)?;
        let cap = |field: &str| {
            map.get(field)
                .and_then(parse_positive_int_tolerant)
                .filter(|v| *v > 0 && *v <= MAX_USAGE_LIMIT)
        };
        let limit = Self {
            metric,
            daily: cap("daily"),
            weekly: cap("weekly"),
            monthly: cap("monthly"),
            total: cap("total"),
        };
        limit.is_active().then_some(limit)
    }

    /// 写侧严格校验：用于管理 API 创建/更新入口。
    /// `null` 或四项全空归一为 `Ok(None)`（清除限制）。
    pub fn parse_strict(value: &Value) -> Result<Option<Self>, String> {
        if value.is_null() {
            return Ok(None);
        }
        let Some(map) = value.as_object() else {
            return Err("usageLimit 必须是对象或 null".to_string());
        };
        let metric = match map.get("metric") {
            Some(Value::String(raw)) => UsageLimitMetric::parse(raw)
                .ok_or_else(|| "用量限制方式只支持 tokens 或 requests".to_string())?,
            Some(Value::Null) | None => {
                // 全空对象视作清除限制；有任意上限却缺 metric 才报错
                let any_cap = ["daily", "weekly", "monthly", "total"]
                    .iter()
                    .any(|field| map.get(*field).is_some_and(|v| !v.is_null()));
                if !any_cap {
                    return Ok(None);
                }
                return Err("请先选择用量限制方式（Token 用量或请求次数）".to_string());
            }
            _ => return Err("usageLimit.metric 必须是字符串".to_string()),
        };
        let daily = parse_cap_strict(map.get("daily"), "每日上限")?;
        let weekly = parse_cap_strict(map.get("weekly"), "每周上限")?;
        let monthly = parse_cap_strict(map.get("monthly"), "每月上限")?;
        let total = parse_cap_strict(map.get("total"), "累计总量上限")?;
        let limit = Self {
            metric,
            daily,
            weekly,
            monthly,
            total,
        };
        Ok(limit.is_active().then_some(limit))
    }

    pub fn to_value(&self) -> Value {
        json!({
            "metric": self.metric.as_str(),
            "daily": self.daily,
            "weekly": self.weekly,
            "monthly": self.monthly,
            "total": self.total,
        })
    }

    fn cap_for(&self, period: LimitPeriod) -> Option<i64> {
        match period {
            LimitPeriod::Daily => self.daily,
            LimitPeriod::Weekly => self.weekly,
            LimitPeriod::Monthly => self.monthly,
            LimitPeriod::Total => self.total,
        }
    }
}

fn parse_positive_int_tolerant(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return (n > 0).then_some(n);
    }
    if let Some(n) = value.as_u64() {
        return i64::try_from(n).ok().filter(|v| *v > 0);
    }
    if let Some(n) = value.as_f64() {
        if n.is_finite() && n.fract() == 0.0 && n > 0.0 && n <= MAX_USAGE_LIMIT as f64 {
            return Some(n as i64);
        }
    }
    None
}

fn parse_cap_strict(value: Option<&Value>, label: &str) -> Result<Option<i64>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let parsed = if let Some(n) = value.as_i64() {
        Some(n)
    } else if let Some(n) = value.as_u64() {
        i64::try_from(n).ok()
    } else if let Some(n) = value.as_f64() {
        if n.is_finite() && n.fract() == 0.0 && n >= 0.0 && n <= MAX_USAGE_LIMIT as f64 {
            Some(n as i64)
        } else {
            None
        }
    } else {
        None
    };
    match parsed {
        Some(n) if (1..=MAX_USAGE_LIMIT).contains(&n) => Ok(Some(n)),
        _ => Err(format!("{label}必须是大于 0 的整数")),
    }
}

/// 本地时区自然日 / 自然周 / 自然月窗口边界（毫秒时间戳，左闭右开 `[start, end)`）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PeriodBounds {
    pub day_start: i64,
    pub day_end: i64,
    pub week_start: i64,
    pub week_end: i64,
    pub month_start: i64,
    pub month_end: i64,
}

impl PeriodBounds {
    pub fn for_now(now_ms: i64) -> Self {
        let local_dt = Local
            .timestamp_millis_opt(now_ms)
            .single()
            .unwrap_or_else(Local::now);
        let date = local_dt.date_naive();
        let day_start_date = date;
        let day_end_date = date + Duration::days(1);
        let week_start_date =
            date - Duration::days(i64::from(date.weekday().num_days_from_monday()));
        let week_end_date = week_start_date + Duration::days(7);
        let month_start_date = date.with_day(1).unwrap_or(date);
        let month_end_date = (month_start_date + Duration::days(32))
            .with_day(1)
            .unwrap_or(day_end_date);

        let midnight = |d: chrono::NaiveDate| -> i64 {
            d.and_hms_opt(0, 0, 0)
                .and_then(|naive| Local.from_local_datetime(&naive).earliest())
                .map(|dt| dt.timestamp_millis())
                .unwrap_or(0)
        };

        Self {
            day_start: midnight(day_start_date),
            day_end: midnight(day_end_date),
            week_start: midnight(week_start_date),
            week_end: midnight(week_end_date),
            month_start: midnight(month_start_date),
            month_end: midnight(month_end_date),
        }
    }

    pub fn resets_at(&self, period: LimitPeriod) -> Option<i64> {
        match period {
            LimitPeriod::Daily => (self.day_end > 0).then_some(self.day_end),
            LimitPeriod::Weekly => (self.week_end > 0).then_some(self.week_end),
            LimitPeriod::Monthly => (self.month_end > 0).then_some(self.month_end),
            LimitPeriod::Total => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WindowTotals {
    pub tokens: i64,
    pub requests: i64,
}

impl WindowTotals {
    fn add(&mut self, tokens: i64, requests: i64) {
        self.tokens = self.tokens.saturating_add(tokens.max(0));
        self.requests = self.requests.saturating_add(requests.max(0));
    }

    fn value(&self, metric: UsageLimitMetric) -> i64 {
        match metric {
            UsageLimitMetric::Tokens => self.tokens,
            UsageLimitMetric::Requests => self.requests,
        }
    }
}

/// 单把 Key 当前四个窗口的已用快照。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct KeyUsageSnapshot {
    pub bounds: PeriodBounds,
    pub daily: WindowTotals,
    pub weekly: WindowTotals,
    pub monthly: WindowTotals,
    pub total: WindowTotals,
}

impl KeyUsageSnapshot {
    pub fn empty(bounds: PeriodBounds) -> Self {
        Self {
            bounds,
            ..Default::default()
        }
    }

    fn apply_event(&mut self, ts: i64, tokens: i64, requests: i64) {
        self.total.add(tokens, requests);
        if ts >= self.bounds.day_start && ts < self.bounds.day_end {
            self.daily.add(tokens, requests);
        }
        if ts >= self.bounds.week_start && ts < self.bounds.week_end {
            self.weekly.add(tokens, requests);
        }
        if ts >= self.bounds.month_start && ts < self.bounds.month_end {
            self.monthly.add(tokens, requests);
        }
    }

    fn window(&self, period: LimitPeriod) -> WindowTotals {
        match period {
            LimitPeriod::Daily => self.daily,
            LimitPeriod::Weekly => self.weekly,
            LimitPeriod::Monthly => self.monthly,
            LimitPeriod::Total => self.total,
        }
    }

    /// 评估当前是否已达任一已配置上限；返回最先命中的超限信息。
    pub fn check(&self, limit: &KeyUsageLimit, in_flight_requests: i64) -> Option<LimitBreach> {
        let extra = match limit.metric {
            UsageLimitMetric::Requests => in_flight_requests.max(0),
            UsageLimitMetric::Tokens => 0,
        };
        for period in [
            LimitPeriod::Daily,
            LimitPeriod::Weekly,
            LimitPeriod::Monthly,
            LimitPeriod::Total,
        ] {
            let Some(cap) = limit.cap_for(period).filter(|v| *v > 0) else {
                continue;
            };
            let used = self
                .window(period)
                .value(limit.metric)
                .saturating_add(extra);
            if used >= cap {
                return Some(LimitBreach {
                    period,
                    metric: limit.metric,
                    used,
                    limit: cap,
                    resets_at: self.bounds.resets_at(period),
                });
            }
        }
        None
    }

    /// 管理接口每把 Key 的 `usage` 字段。
    pub fn to_json(&self, limit: Option<&KeyUsageLimit>) -> Value {
        let breach = limit.and_then(|cfg| self.check(cfg, 0));
        json!({
            "daily": {
                "tokens": self.daily.tokens,
                "requests": self.daily.requests,
                "resetsAt": self.bounds.day_end,
            },
            "weekly": {
                "tokens": self.weekly.tokens,
                "requests": self.weekly.requests,
                "resetsAt": self.bounds.week_end,
            },
            "monthly": {
                "tokens": self.monthly.tokens,
                "requests": self.monthly.requests,
                "resetsAt": self.bounds.month_end,
            },
            "total": {
                "tokens": self.total.tokens,
                "requests": self.total.requests,
            },
            "exceeded": breach.is_some(),
            "exceededPeriod": breach.as_ref().map(|b| b.period.as_str()),
            "exceededReason": breach.as_ref().map(LimitBreach::summary_text),
        })
    }
}

/// 命中用量上限的结构化结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LimitBreach {
    pub period: LimitPeriod,
    pub metric: UsageLimitMetric,
    pub used: i64,
    pub limit: i64,
    pub resets_at: Option<i64>,
}

impl LimitBreach {
    pub fn summary_text(&self) -> String {
        let used = format_grouped(self.used);
        let limit = format_grouped(self.limit);
        let base = format!(
            "已达{}{}上限（{used} / {limit}）",
            self.period.label(),
            self.metric.label()
        );
        match self.resets_at.and_then(format_local_reset) {
            Some(at) => format!("{base}，将于 {at} 自动重置"),
            None => base,
        }
    }

    /// 面向数据面的 429 文案（OpenAI / Anthropic 共用，由各端点包成自己的错误体）。
    pub fn message(&self, key_name: &str, _now_ms: i64) -> String {
        let prefix = if key_name.trim().is_empty() {
            "当前 API Key ".to_string()
        } else {
            format!("API Key「{}」", key_name.trim())
        };
        let used = format_grouped(self.used);
        let limit = format_grouped(self.limit);
        match self.resets_at.and_then(format_local_reset) {
            Some(at) => format!(
                "{prefix}已达到{}{}上限（{used} / {limit}），将于 {at} 自动重置，也可在「网关 Key」页调高上限或清零用量",
                self.period.label(),
                self.metric.label()
            ),
            None => format!(
                "{prefix}已达到{}{}上限（{used} / {limit}），请在「网关 Key」页调高上限或清零用量",
                self.period.label(),
                self.metric.label()
            ),
        }
    }

    /// OpenAI 形状的 429 错误体（数据面统一口径）。
    pub fn openai_error(&self, key_name: &str, now_ms: i64) -> (StatusCode, Json<Value>) {
        (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "error": {
                    "message": self.message(key_name, now_ms),
                    "type": "rate_limit_error",
                    "param": null,
                    "code": "key_usage_limit_exceeded",
                }
            })),
        )
    }
}

/// 命中「最大并发」上限的 429 错误体（与用量超限区分：错误码/文案都不同）。
fn concurrency_limit_error(key_name: &str, in_flight: i64, max: u32) -> (StatusCode, Json<Value>) {
    let prefix = if key_name.trim().is_empty() {
        "当前 API Key ".to_string()
    } else {
        format!("API Key「{}」", key_name.trim())
    };
    (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "error": {
                "message": format!(
                    "{prefix}的并发请求已达上限（{in_flight} / {max}），请稍后重试"
                ),
                "type": "rate_limit_error",
                "param": null,
                "code": "key_concurrency_limit_exceeded",
            }
        })),
    )
}

fn format_grouped(value: i64) -> String {
    let raw = value.max(0).to_string();
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(bytes.len() + bytes.len() / 3);
    for (idx, ch) in bytes.iter().enumerate() {
        if idx > 0 && (bytes.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(*ch as char);
    }
    out
}

fn format_local_reset(ms: i64) -> Option<String> {
    if ms <= 0 {
        return None;
    }
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
}

/// 当前毫秒时间戳（本地时区窗口计算用）。
pub fn now_ms() -> i64 {
    crate::clock::now_ms()
}

// ─── 存储句柄与内存缓存 ──────────────────────────────────────

static STORE: RwLock<Option<Arc<FileStore>>> = RwLock::new(None);

#[derive(Default)]
struct CacheState {
    generation: u64,
    snapshots: HashMap<String, KeyUsageSnapshot>,
    limits: HashMap<String, Option<KeyUsageLimit>>,
    in_flight: HashMap<String, i64>,
}

fn cache() -> &'static Mutex<CacheState> {
    static CACHE: OnceLock<Mutex<CacheState>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CacheState::default()))
}

fn lock_cache() -> std::sync::MutexGuard<'static, CacheState> {
    match cache().lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn current_store() -> Option<Arc<FileStore>> {
    match STORE.read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

/// 绑定统一存储句柄；同时清空旧缓存，便于重启或隔离测试。
pub fn install(store: Option<Arc<FileStore>>) {
    match STORE.write() {
        Ok(mut slot) => *slot = store,
        Err(poisoned) => *poisoned.into_inner() = store,
    }
    invalidate();
    ensure_schema();
}

/// 清空全部内存快照（整库恢复 / 云同步后调用）。
pub fn invalidate() {
    let mut state = lock_cache();
    state.generation = state.generation.wrapping_add(1);
    state.snapshots.clear();
    state.limits.clear();
}

/// 在途请求占额句柄：防止高并发下同时放行超出「请求次数」上限的多个请求。
#[derive(Debug)]
pub struct KeyUsageLease {
    key_id: String,
}

impl Drop for KeyUsageLease {
    fn drop(&mut self) {
        if self.key_id.is_empty() {
            return;
        }
        let mut state = lock_cache();
        if let Some(count) = state.in_flight.get_mut(&self.key_id) {
            if *count <= 1 {
                state.in_flight.remove(&self.key_id);
            } else {
                *count -= 1;
            }
        }
    }
}

/// 读取当前全部网关 Key 的在途并发请求数快照（零 DB 查询）。
pub fn in_flight_all() -> HashMap<String, i64> {
    lock_cache().in_flight.clone()
}

/// 在**同一把锁内**判定并发上限（及可选用量快照）并占一条在途名额。
///
/// 并发与用量两个判定必须在同一次持锁里完成，否则两个并发请求可以同时
/// 读到 `in_flight = max - 1` 而一起放行（TOCTOU 击穿并发上限）。
fn reserve_under_lock(
    state: &mut CacheState,
    key_id: &str,
    key_name: &str,
    max_concurrent: Option<u32>,
    usage_check: Option<(&KeyUsageSnapshot, &KeyUsageLimit, i64)>,
) -> Result<KeyUsageLease, (StatusCode, Json<Value>)> {
    let in_flight = *state.in_flight.get(key_id).unwrap_or(&0);
    if let Some(max) = max_concurrent.filter(|v| *v > 0) {
        if in_flight >= i64::from(max) {
            return Err(concurrency_limit_error(key_name, in_flight, max));
        }
    }
    if let Some((snapshot, limit, now)) = usage_check {
        if let Some(breach) = snapshot.check(limit, in_flight) {
            return Err(breach.openai_error(key_name, now));
        }
    }
    *state.in_flight.entry(key_id.to_string()).or_insert(0) += 1;
    Ok(KeyUsageLease {
        key_id: key_id.to_string(),
    })
}

/// 检查 Key 并发上限与用量上限，并在放行时登记一条在途占额。
///
/// - `limit`：用量限额（日/周/月/累计，tokens 或 requests 二选一）；`None`
///   或未激活 = 不限用量。
/// - `max_concurrent`：最大并发请求数；`None` 或 0 = 不限并发。
///
/// 两者都缺省时仍登记在途计数（`in_flight_all` 需要），但不会因任一维度
/// 被拒。返回的 [`KeyUsageLease`] 必须随请求持有，Drop 时释放名额。
pub fn check_and_reserve(
    key_id: &str,
    key_name: &str,
    limit: Option<&KeyUsageLimit>,
    max_concurrent: Option<u32>,
) -> Result<KeyUsageLease, (StatusCode, Json<Value>)> {
    if key_id.is_empty() {
        return Ok(KeyUsageLease {
            key_id: String::new(),
        });
    }
    let active_limit = limit.filter(|l| l.is_active());
    let active_max = max_concurrent.filter(|v| *v > 0);
    // 两个维度都不限：不必查库，只登记在途计数（供管理面展示实时并发）。
    let Some(limit) = active_limit else {
        let mut state = lock_cache();
        return reserve_under_lock(&mut state, key_id, key_name, active_max, None);
    };

    let now = now_ms();
    let bounds = PeriodBounds::for_now(now);

    // 1. 快速路径：命中同窗口缓存
    let generation_before = {
        let mut state = lock_cache();
        if let Some(snapshot) = state
            .snapshots
            .get(key_id)
            .filter(|s| s.bounds == bounds)
            .cloned()
        {
            return reserve_under_lock(
                &mut state,
                key_id,
                key_name,
                active_max,
                Some((&snapshot, limit, now)),
            );
        }
        state.generation
    };

    // 2. 缓存未命中或跨周期：在缓存锁外查库，再带代次校对回填
    let loaded = query_one(key_id, bounds);
    let mut state = lock_cache();
    let snapshot = if state.generation == generation_before {
        state.snapshots.insert(key_id.to_string(), loaded.clone());
        loaded
    } else if let Some(fresh) = state.snapshots.get(key_id).filter(|s| s.bounds == bounds) {
        fresh.clone()
    } else {
        // 期间发生了写/重置，释放锁重新查库后再带锁校验并发与用量
        drop(state);
        let reloaded = query_one(key_id, bounds);
        let mut state = lock_cache();
        return reserve_under_lock(
            &mut state,
            key_id,
            key_name,
            active_max,
            Some((&reloaded, limit, now)),
        );
    };

    reserve_under_lock(
        &mut state,
        key_id,
        key_name,
        active_max,
        Some((&snapshot, limit, now)),
    )
}

/// 记入一条 Key 用量明细（幂等：同一 `request_id` 重复写入只计一次）。
/// 返回是否真正新增了记录。
pub fn record_event(request_id: &str, key_id: &str, ts: i64, tokens: i64, requests: i64) -> bool {
    if key_id.is_empty() {
        return false;
    }
    let event_id = if request_id.is_empty() {
        format!("{key_id}:{ts}:{tokens}")
    } else {
        request_id.to_string()
    };
    let inserted = insert_event(&event_id, key_id, ts, tokens, requests);
    if inserted {
        note_committed(key_id, ts, tokens, requests);
    }
    inserted
}

/// 从一条请求日志记账（供 `log::writer` 数据面旁路调用）。
///
/// 只记成功请求或产生了 token 的请求：失败且零 token 的请求不计入「请求次数」
/// 额度，与 Agent2API `request_stats` 口径一致。
pub fn record_request_log(
    request_id: &str,
    key_id: Option<&str>,
    ts_ms: i64,
    input_tokens: u64,
    output_tokens: u64,
    status_code: u16,
) {
    let Some(key_id) = key_id.filter(|id| !id.is_empty()) else {
        return;
    };
    let tokens = input_tokens.saturating_add(output_tokens) as i64;
    let succeeded = (200..300).contains(&status_code);
    if !succeeded && tokens <= 0 {
        return;
    }
    let _ = record_event(request_id, key_id, ts_ms, tokens, 1);
}

/// 批量写请求日志用量台账：SQLite 后端合并为单事务提交并单次更新缓存，
/// 避免 512 条日志触发 512 次独立 autocommit 事务与本地时区查询。
pub fn record_request_logs_batch(events: &[(String, String, i64, u64, u16)]) {
    if events.is_empty() {
        return;
    }
    let eligible: Vec<(&str, &str, i64, i64)> = events
        .iter()
        .filter_map(|(request_id, key_id, ts_ms, tokens, status_code)| {
            if key_id.is_empty() {
                return None;
            }
            let tok = *tokens as i64;
            let succeeded = (200..300).contains(status_code);
            if !succeeded && tok <= 0 {
                return None;
            }
            Some((request_id.as_str(), key_id.as_str(), *ts_ms, tok))
        })
        .collect();
    if eligible.is_empty() {
        return;
    }
    #[cfg(feature = "sqlite-kv")]
    {
        if let Some(store) = current_store() {
            if let Some(result) = store.with_sqlite(|conn| {
                conn.execute("BEGIN IMMEDIATE", [])?;
                let mut inserted = Vec::new();
                let res: anyhow::Result<()> = (|| {
                    let mut stmt = conn.prepare_cached(
                        "INSERT OR IGNORE INTO api_key_usage_events \
                         (id, key_id, ts, tokens, requests) VALUES (?1, ?2, ?3, ?4, 1)",
                    )?;
                    for &(request_id, key_id, ts_ms, tokens) in &eligible {
                        let changed = stmt.execute(rusqlite::params![
                            request_id,
                            key_id,
                            ts_ms,
                            tokens.max(0),
                        ])?;
                        if changed == 1 {
                            inserted.push((key_id.to_string(), ts_ms, tokens.max(0)));
                        }
                    }
                    Ok(())
                })();
                match res {
                    Ok(()) => {
                        conn.execute("COMMIT", [])?;
                        Ok::<Vec<(String, i64, i64)>, anyhow::Error>(inserted)
                    }
                    Err(e) => {
                        let _ = conn.execute("ROLLBACK", []);
                        Err(e)
                    }
                }
            }) {
                if let Ok(inserted) = result {
                    if !inserted.is_empty() {
                        let bounds = PeriodBounds::for_now(now_ms());
                        let mut state = lock_cache();
                        state.generation = state.generation.wrapping_add(1);
                        for (key_id, ts_ms, tokens) in inserted {
                            if let Some(snapshot) = state.snapshots.get_mut(&key_id) {
                                if snapshot.bounds == bounds {
                                    snapshot.apply_event(ts_ms, tokens, 1);
                                } else {
                                    state.snapshots.remove(&key_id);
                                }
                            }
                        }
                    }
                    return;
                }
            }
        }
    }
    for (request_id, key_id, ts_ms, tokens, status_code) in events {
        record_request_log(request_id, Some(key_id), *ts_ms, *tokens, 0, *status_code);
    }
}

/// 按时间清理台账（保留策略 cron 调用）。返回删除总行数。
///
/// 台账此前只按单 Key 清零（`clear_key`），全表只增不减：管理面列表走
/// `snapshots_all` 对整表 `GROUP BY key_id`，行数随时间线性增长后每次
/// 列 token 都会变慢、最终把磁盘吃满。
///
/// 分批删除（每批 [`PURGE_BATCH`] 行），避免单条 `DELETE` 长时间持有
/// 写锁阻塞数据面记账。SQLite 后端直删专用表（吃新增的 `ts` 索引）；
/// PG/JSON 降级为 KV 前缀扫删（与 `clear_key` 同一降级口径）。
pub fn purge_before(cutoff_ms: i64) -> Result<usize, String> {
    let Some(store) = current_store() else {
        return Ok(0);
    };
    #[cfg(feature = "sqlite-kv")]
    {
        if let Some(result) = store.with_sqlite(|conn| purge_before_conn(conn, cutoff_ms)) {
            let removed = result?;
            // 删掉的可能是缓存里某些 Key 的近窗数据（只删 < cutoff，而缓存
            // 快照覆盖的近窗通常晚于 cutoff；保守起见整体失效，下次查询重算）。
            if removed > 0 {
                invalidate();
            }
            return Ok(removed);
        }
    }
    purge_before_kv(&store, cutoff_ms)
}

/// 单批删除行数。取 5000 与 `log::delete_older_than` 同档：单条语句的
/// 写锁持有时间有界，cron 每日一次足以跟上写入速率。
const PURGE_BATCH: i64 = 5000;

#[cfg(feature = "sqlite-kv")]
fn purge_before_conn(conn: &rusqlite::Connection, cutoff_ms: i64) -> Result<usize, String> {
    let mut total = 0usize;
    loop {
        let removed = conn
            .execute(
                // row_id 子查询限定单批：SQLite 的 DELETE ... LIMIT 需编译
                // 选项，用「按主键选一批再删」可移植且每批走 rowid。
                "DELETE FROM api_key_usage_events WHERE row_id IN ( \
                   SELECT row_id FROM api_key_usage_events WHERE ts < ?1 LIMIT ?2 \
                 )",
                rusqlite::params![cutoff_ms, PURGE_BATCH],
            )
            .map_err(|error| format!("清理用量台账失败：{error}"))?;
        total += removed;
        // 不足一批即删完，提前收工避免多一次空删。
        if removed < PURGE_BATCH as usize {
            break;
        }
    }
    Ok(total)
}

/// KV 降级：按前缀扫出全部台账键，按值里的 `ts` 过滤后删除。
/// 无 `ts` 索引可用，只能全前缀扫描（与 `clear_key` / `query_all_kv` 同代价）。
fn purge_before_kv(store: &FileStore, cutoff_ms: i64) -> Result<usize, String> {
    let keys = store
        .list(EVENT_PREFIX)
        .map_err(|error| format!("清理用量台账失败：{error}"))?;
    let mut removed = 0usize;
    for key in keys {
        let Some(value) = store
            .get::<Value>(&key)
            .map_err(|error| format!("清理用量台账失败：{error}"))?
        else {
            continue;
        };
        let ts = value.get("ts").and_then(Value::as_i64).unwrap_or(0);
        if ts >= cutoff_ms {
            continue;
        }
        store
            .delete(&key)
            .map_err(|error| format!("清理用量台账失败：{error}"))?;
        removed += 1;
    }
    if removed > 0 {
        invalidate();
    }
    Ok(removed)
}

fn ensure_schema() {
    #[cfg(feature = "sqlite-kv")]
    if let Some(store) = current_store() {
        let _ = store
            .with_sqlite(|conn| conn.execute_batch(include_str!("db/schema_api_key_usage.sql")));
    }
}

#[cfg(feature = "sqlite-kv")]
fn insert_event(event_id: &str, key_id: &str, ts: i64, tokens: i64, requests: i64) -> bool {
    if let Some(store) = current_store() {
        if let Some(result) = store.with_sqlite(|conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO api_key_usage_events (id, key_id, ts, tokens, requests) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            stmt.execute(rusqlite::params![
                event_id,
                key_id,
                ts,
                tokens.max(0),
                requests.max(0)
            ])
        }) {
            return result.map(|changed| changed == 1).unwrap_or(false);
        }
    }
    insert_event_kv(event_id, key_id, ts, tokens, requests)
}

#[cfg(not(feature = "sqlite-kv"))]
fn insert_event(event_id: &str, key_id: &str, ts: i64, tokens: i64, requests: i64) -> bool {
    insert_event_kv(event_id, key_id, ts, tokens, requests)
}

fn event_kv_key(key_id: &str, ts: i64, event_id: &str) -> String {
    // 定宽时间戳使字典序等价时间序；event_id 可能含 `/`（Anthropic 请求 id），
    // 用百分号转义避免破坏键结构（与 `log::RequestLogStore` 同口径）。
    let escaped: String = event_id
        .chars()
        .map(|ch| {
            if ch == '%' || ch == ':' || ch == '/' {
                format!("%{:02X}", ch as u32)
            } else {
                ch.to_string()
            }
        })
        .collect();
    format!("{EVENT_PREFIX}{key_id}:{ts:016}:{escaped}")
}

fn insert_event_kv(event_id: &str, key_id: &str, ts: i64, tokens: i64, requests: i64) -> bool {
    let Some(store) = current_store() else {
        return false;
    };
    let key = event_kv_key(key_id, ts, event_id);
    store
        .put_if_absent(
            &key,
            &json!({
                "key_id": key_id,
                "ts": ts,
                "tokens": tokens.max(0),
                "requests": requests.max(0),
            }),
        )
        .unwrap_or(false)
}

/// 事务提交并释放存储锁后增量同步内存缓存。
fn note_committed(key_id: &str, ts: i64, tokens: i64, requests: i64) {
    if key_id.is_empty() {
        return;
    }
    let bounds = PeriodBounds::for_now(now_ms());
    let mut state = lock_cache();
    state.generation = state.generation.wrapping_add(1);
    if let Some(snapshot) = state.snapshots.get_mut(key_id) {
        if snapshot.bounds == bounds {
            snapshot.apply_event(ts, tokens, requests);
        } else {
            state.snapshots.remove(key_id);
        }
    }
}

/// 清零单把 Key 的全部用量台账（管理页「清零用量」与删除 Key 共用）。
pub fn clear_key(key_id: &str) -> Result<(), String> {
    if key_id.is_empty() {
        return Ok(());
    }
    let Some(store) = current_store() else {
        invalidate_key(key_id);
        return Ok(());
    };
    #[cfg(feature = "sqlite-kv")]
    {
        if let Some(result) = store.with_sqlite(|conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM api_key_usage_events WHERE key_id = ?1")?;
            stmt.execute(rusqlite::params![key_id])
        }) {
            result.map_err(|error| format!("清零用量失败：{error}"))?;
            invalidate_key(key_id);
            return Ok(());
        }
    }
    // KV 降级：删除该 Key 的全部台账键
    let prefix = format!("{EVENT_PREFIX}{key_id}:");
    let keys = store
        .list(&prefix)
        .map_err(|error| format!("清零用量失败：{error}"))?;
    for key in keys {
        store
            .delete(&key)
            .map_err(|error| format!("清零用量失败：{error}"))?;
    }
    invalidate_key(key_id);
    Ok(())
}

fn invalidate_key(key_id: &str) {
    let mut state = lock_cache();
    state.generation = state.generation.wrapping_add(1);
    state.snapshots.remove(key_id);
}

/// 批量读取所有 Key 的当前用量快照（供列表单次聚合查询，零 N+1）。
pub fn snapshots_all() -> (PeriodBounds, HashMap<String, KeyUsageSnapshot>) {
    let bounds = PeriodBounds::for_now(now_ms());
    let Some(store) = current_store() else {
        return (bounds, HashMap::new());
    };
    #[cfg(feature = "sqlite-kv")]
    {
        if let Some(result) = store.with_sqlite(|conn| query_all_conn(conn, bounds)) {
            return (bounds, result.unwrap_or_default());
        }
    }
    (bounds, query_all_kv(&store, bounds))
}

/// 单把 Key 的当前用量快照（管理面单条响应 / 测试用）。
pub fn snapshot_for(key_id: &str) -> KeyUsageSnapshot {
    let bounds = PeriodBounds::for_now(now_ms());
    query_one(key_id, bounds)
}

fn query_one(key_id: &str, bounds: PeriodBounds) -> KeyUsageSnapshot {
    let Some(store) = current_store() else {
        return KeyUsageSnapshot::empty(bounds);
    };
    #[cfg(feature = "sqlite-kv")]
    {
        if let Some(result) = store.with_sqlite(|conn| query_one_conn(conn, key_id, bounds)) {
            return result.unwrap_or_else(|_| KeyUsageSnapshot::empty(bounds));
        }
    }
    query_one_kv(&store, key_id, bounds)
}

#[cfg(feature = "sqlite-kv")]
fn query_one_conn(
    conn: &rusqlite::Connection,
    key_id: &str,
    bounds: PeriodBounds,
) -> rusqlite::Result<KeyUsageSnapshot> {
    let mut stmt = conn.prepare_cached(
        "SELECT \
           COALESCE(SUM(CASE WHEN ts >= ?1 AND ts < ?2 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?1 AND ts < ?2 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?3 AND ts < ?4 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?3 AND ts < ?4 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?5 AND ts < ?6 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?5 AND ts < ?6 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(tokens), 0), \
           COALESCE(SUM(requests), 0) \
         FROM api_key_usage_events WHERE key_id = ?7",
    )?;
    stmt.query_row(
        rusqlite::params![
            bounds.day_start,
            bounds.day_end,
            bounds.week_start,
            bounds.week_end,
            bounds.month_start,
            bounds.month_end,
            key_id
        ],
        |row| {
            Ok(KeyUsageSnapshot {
                bounds,
                daily: WindowTotals {
                    tokens: row.get(0)?,
                    requests: row.get(1)?,
                },
                weekly: WindowTotals {
                    tokens: row.get(2)?,
                    requests: row.get(3)?,
                },
                monthly: WindowTotals {
                    tokens: row.get(4)?,
                    requests: row.get(5)?,
                },
                total: WindowTotals {
                    tokens: row.get(6)?,
                    requests: row.get(7)?,
                },
            })
        },
    )
}

#[cfg(feature = "sqlite-kv")]
fn query_all_conn(
    conn: &rusqlite::Connection,
    bounds: PeriodBounds,
) -> rusqlite::Result<HashMap<String, KeyUsageSnapshot>> {
    let mut stmt = conn.prepare_cached(
        "SELECT \
           key_id, \
           COALESCE(SUM(CASE WHEN ts >= ?1 AND ts < ?2 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?1 AND ts < ?2 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?3 AND ts < ?4 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?3 AND ts < ?4 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?5 AND ts < ?6 THEN tokens ELSE 0 END), 0), \
           COALESCE(SUM(CASE WHEN ts >= ?5 AND ts < ?6 THEN requests ELSE 0 END), 0), \
           COALESCE(SUM(tokens), 0), \
           COALESCE(SUM(requests), 0) \
         FROM api_key_usage_events GROUP BY key_id",
    )?;
    let mut out = HashMap::new();
    let rows = stmt.query_map(
        rusqlite::params![
            bounds.day_start,
            bounds.day_end,
            bounds.week_start,
            bounds.week_end,
            bounds.month_start,
            bounds.month_end
        ],
        |row| {
            let key_id: String = row.get(0)?;
            let snapshot = KeyUsageSnapshot {
                bounds,
                daily: WindowTotals {
                    tokens: row.get(1)?,
                    requests: row.get(2)?,
                },
                weekly: WindowTotals {
                    tokens: row.get(3)?,
                    requests: row.get(4)?,
                },
                monthly: WindowTotals {
                    tokens: row.get(5)?,
                    requests: row.get(6)?,
                },
                total: WindowTotals {
                    tokens: row.get(7)?,
                    requests: row.get(8)?,
                },
            };
            Ok((key_id, snapshot))
        },
    )?;
    for row in rows {
        let (key_id, snapshot) = row?;
        out.insert(key_id, snapshot);
    }
    Ok(out)
}

/// KV 降级：读取单 Key 台账并聚合到四个窗口。
fn query_one_kv(store: &FileStore, key_id: &str, bounds: PeriodBounds) -> KeyUsageSnapshot {
    let mut snapshot = KeyUsageSnapshot::empty(bounds);
    let prefix = format!("{EVENT_PREFIX}{key_id}:");
    let Ok(keys) = store.list(&prefix) else {
        return snapshot;
    };
    for key in keys {
        if let Ok(Some(value)) = store.get::<Value>(&key) {
            let ts = value.get("ts").and_then(Value::as_i64).unwrap_or(0);
            let tokens = value.get("tokens").and_then(Value::as_i64).unwrap_or(0);
            let requests = value.get("requests").and_then(Value::as_i64).unwrap_or(0);
            snapshot.apply_event(ts, tokens, requests);
        }
    }
    snapshot
}

/// KV 降级：读取全部 Key 台账并聚合。
fn query_all_kv(store: &FileStore, bounds: PeriodBounds) -> HashMap<String, KeyUsageSnapshot> {
    let mut out: HashMap<String, KeyUsageSnapshot> = HashMap::new();
    let Ok(keys) = store.list(EVENT_PREFIX) else {
        return out;
    };
    for key in keys {
        let rest = key.strip_prefix(EVENT_PREFIX).unwrap_or("");
        let Some((key_id, _)) = rest.split_once(':') else {
            continue;
        };
        let Ok(Some(value)) = store.get::<Value>(&key) else {
            continue;
        };
        let ts = value.get("ts").and_then(Value::as_i64).unwrap_or(0);
        let tokens = value.get("tokens").and_then(Value::as_i64).unwrap_or(0);
        let requests = value.get("requests").and_then(Value::as_i64).unwrap_or(0);
        out.entry(key_id.to_string())
            .or_insert_with(|| KeyUsageSnapshot::empty(bounds))
            .apply_event(ts, tokens, requests);
    }
    out
}

// ─── 用量限制配置（旁路 KV）────────────────────────────────────

/// 读取单把 Key 的用量限制（内存缓存优先；缺失 / 损坏 → `None`，升级零破坏）。
pub fn load_limit(key_id: &str) -> Option<KeyUsageLimit> {
    if key_id.is_empty() {
        return None;
    }
    {
        let state = lock_cache();
        if let Some(cached) = state.limits.get(key_id) {
            return cached.clone();
        }
    }
    let store = current_store()?;
    let loaded = store
        .get::<Value>(&format!("{LIMIT_PREFIX}{key_id}"))
        .ok()
        .flatten()
        .and_then(|value| KeyUsageLimit::from_value(Some(&value)));
    lock_cache()
        .limits
        .insert(key_id.to_string(), loaded.clone());
    loaded
}

/// 批量读取全部 Key 的用量限制（列表聚合用，一次前缀扫描）。
pub fn list_limits() -> HashMap<String, KeyUsageLimit> {
    let Some(store) = current_store() else {
        return HashMap::new();
    };
    let Ok(keys) = store.list(LIMIT_PREFIX) else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for key in keys {
        let Some(key_id) = key.strip_prefix(LIMIT_PREFIX) else {
            continue;
        };
        let Ok(Some(value)) = store.get::<Value>(&key) else {
            continue;
        };
        if let Some(limit) = KeyUsageLimit::from_value(Some(&value)) {
            out.insert(key_id.to_string(), limit);
        }
    }
    out
}

/// 保存（或清除）单把 Key 的用量限制。
pub fn save_limit(key_id: &str, limit: Option<&KeyUsageLimit>) -> Result<(), String> {
    if key_id.is_empty() {
        return Ok(());
    }
    let Some(store) = current_store() else {
        return Err("用量存储尚未就绪".to_string());
    };
    let key = format!("{LIMIT_PREFIX}{key_id}");
    let res = match limit {
        Some(limit) => store
            .put(&key, &limit.to_value())
            .map_err(|error| format!("保存用量限制失败：{error}")),
        None => store
            .delete(&key)
            .map_err(|error| format!("清除用量限制失败：{error}")),
    };
    if res.is_ok() {
        lock_cache()
            .limits
            .insert(key_id.to_string(), limit.cloned());
    }
    res
}

/// 删除单把 Key 的用量限制（删 Key 时调用）。
pub fn delete_limit(key_id: &str) {
    if key_id.is_empty() {
        return;
    }
    if let Some(store) = current_store() {
        let _ = store.delete(&format!("{LIMIT_PREFIX}{key_id}"));
    }
    lock_cache().limits.insert(key_id.to_string(), None);
}

/// 删 Key 时清理限制与台账。
pub fn forget_key(key_id: &str) {
    let _ = clear_key(key_id);
    delete_limit(key_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_strict_validates_and_normalizes() {
        assert_eq!(KeyUsageLimit::parse_strict(&Value::Null).unwrap(), None);
        assert_eq!(KeyUsageLimit::parse_strict(&json!({})).unwrap(), None);
        assert_eq!(
            KeyUsageLimit::parse_strict(&json!({ "metric": "tokens", "daily": null })).unwrap(),
            None
        );

        let parsed = KeyUsageLimit::parse_strict(&json!({
            "metric": "tokens",
            "daily": 500_000,
            "weekly": null,
            "monthly": 10_000_000,
            "total": 50_000_000
        }))
        .unwrap()
        .unwrap();
        assert_eq!(parsed.metric, UsageLimitMetric::Tokens);
        assert_eq!(parsed.daily, Some(500_000));
        assert_eq!(parsed.weekly, None);
        assert_eq!(parsed.monthly, Some(10_000_000));
        assert_eq!(parsed.total, Some(50_000_000));

        assert!(KeyUsageLimit::parse_strict(&json!({ "metric": "usd", "daily": 10 })).is_err());
        assert!(KeyUsageLimit::parse_strict(&json!({ "metric": "requests", "daily": 0 })).is_err());
        assert!(
            KeyUsageLimit::parse_strict(&json!({ "metric": "requests", "daily": -5 })).is_err()
        );
        assert!(
            KeyUsageLimit::parse_strict(&json!({ "metric": "requests", "daily": 1.5 })).is_err()
        );
        assert!(KeyUsageLimit::parse_strict(&json!({ "daily": 10 })).is_err());
    }

    #[test]
    fn from_value_is_tolerant_for_upgrade_safety() {
        assert_eq!(KeyUsageLimit::from_value(None), None);
        assert_eq!(KeyUsageLimit::from_value(Some(&json!("corrupted"))), None);
        assert_eq!(
            KeyUsageLimit::from_value(Some(&json!({ "metric": "unknown", "daily": 10 }))),
            None
        );
        let parsed = KeyUsageLimit::from_value(Some(&json!({
            "metric": "requests",
            "daily": 100,
            "weekly": -1,
            "monthly": "bad",
            "total": 500
        })))
        .unwrap();
        assert_eq!(parsed.daily, Some(100));
        assert_eq!(parsed.weekly, None);
        assert_eq!(parsed.monthly, None);
        assert_eq!(parsed.total, Some(500));
    }

    #[test]
    fn ledger_enforces_tokens_requests_inflight_and_reset() {
        let dir = std::env::temp_dir().join(format!("aigx-key-usage-test-{}", now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let store = Arc::new(FileStore::open(dir.clone()).expect("打开测试库失败"));
        install(Some(store.clone()));

        let req_limit = KeyUsageLimit {
            metric: UsageLimitMetric::Requests,
            daily: Some(2),
            weekly: None,
            monthly: None,
            total: None,
        };

        // 并发两次在途占额：前两次放行，第三次被 429 拦下
        let lease1 =
            check_and_reserve("k1", "测试 Key", Some(&req_limit), None).expect("第 1 次应放行");
        let lease2 =
            check_and_reserve("k1", "测试 Key", Some(&req_limit), None).expect("第 2 次应放行");
        let blocked =
            check_and_reserve("k1", "测试 Key", Some(&req_limit), None).expect_err("第 3 次应超限");
        assert_eq!(blocked.0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(blocked.1 .0["error"]["code"], "key_usage_limit_exceeded");

        // 释放未落账的在途占额后恢复可用
        drop(lease2);
        let lease3 =
            check_and_reserve("k1", "测试 Key", Some(&req_limit), None).expect("释放后应可再放行");
        drop(lease1);
        drop(lease3);

        // 落盘记账（幂等去重）
        let now = now_ms();
        assert!(record_event("req-1", "k1", now, 600, 1));
        assert!(!record_event("req-1", "k1", now, 600, 1)); // 重复 id 不得双计
        assert!(record_event("req-2", "k1", now, 500, 1));

        let (_, all) = snapshots_all();
        let snap = all.get("k1").expect("应查到 k1 快照");
        assert_eq!(snap.daily.requests, 2);
        assert_eq!(snap.daily.tokens, 1100);
        assert_eq!(snap.total.requests, 2);
        assert_eq!(snap.total.tokens, 1100);

        // 请求次数与 Token 上限均应拦截
        assert!(check_and_reserve("k1", "测试 Key", Some(&req_limit), None).is_err());
        let tok_limit = KeyUsageLimit {
            metric: UsageLimitMetric::Tokens,
            daily: None,
            weekly: None,
            monthly: None,
            total: Some(1000),
        };
        let tok_err =
            check_and_reserve("k1", "测试 Key", Some(&tok_limit), None).expect_err("Token 应超限");
        assert_eq!(tok_err.0, StatusCode::TOO_MANY_REQUESTS);

        // 手动清零后立刻恢复可用
        clear_key("k1").expect("清零不应失败");
        assert!(check_and_reserve("k1", "测试 Key", Some(&req_limit), None).is_ok());
        assert!(check_and_reserve("k1", "测试 Key", Some(&tok_limit), None).is_ok());

        install(None);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 最大并发：缺省不限；达到上限后拒绝，释放后可再进；租约 Drop 后归零。
    #[test]
    fn concurrency_limit_rejects_and_releases() {
        let dir = std::env::temp_dir().join(format!("aigx-key-conc-test-{}", now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let store = Arc::new(FileStore::open(dir.clone()).expect("打开测试库失败"));
        install(Some(store.clone()));

        // max=None：不限并发（用量也不限），连续占额均放行
        let a = check_and_reserve("kc0", "无限制 Key", None, None).expect("不限并发应放行");
        let b = check_and_reserve("kc0", "无限制 Key", None, None).expect("不限并发应放行");
        let c = check_and_reserve("kc0", "无限制 Key", None, None).expect("不限并发应放行");
        drop(a);
        drop(b);
        drop(c);

        // max=2：前两个放行，第三个被并发超限拦下（错误码与用量超限区分）
        let l1 = check_and_reserve("kc2", "并发 Key", None, Some(2)).expect("第 1 个并发应放行");
        let l2 = check_and_reserve("kc2", "并发 Key", None, Some(2)).expect("第 2 个并发应放行");
        let err =
            check_and_reserve("kc2", "并发 Key", None, Some(2)).expect_err("第 3 个并发应被拦截");
        assert_eq!(err.0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(err.1 .0["error"]["code"], "key_concurrency_limit_exceeded");
        assert!(
            err.1 .0["error"]["message"]
                .as_str()
                .is_some_and(|m| m.contains("并发")),
            "文案应明确指出是并发而非额度：{}",
            err.1 .0["error"]["message"]
        );

        // 释放一个名额后可再进
        drop(l2);
        let l3 = check_and_reserve("kc2", "并发 Key", None, Some(2)).expect("释放后应可再放行");
        drop(l1);
        drop(l3);

        // 全部租约 Drop 后 in_flight 归零（防泄漏永久锁死）
        assert_eq!(
            in_flight_all().get("kc2").copied().unwrap_or(0),
            0,
            "租约全部释放后 in_flight 必须归零"
        );

        install(None);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 并发上限与用量上限同时配置时互不干扰：用量未超但并发超限仍应拒绝。
    #[test]
    fn concurrency_and_usage_limits_are_independent() {
        let dir = std::env::temp_dir().join(format!("aigx-key-mixed-test-{}", now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        let store = Arc::new(FileStore::open(dir.clone()).expect("打开测试库失败"));
        install(Some(store.clone()));

        let tok_limit = KeyUsageLimit {
            metric: UsageLimitMetric::Tokens,
            daily: None,
            weekly: None,
            monthly: None,
            total: Some(1_000_000),
        };
        let first =
            check_and_reserve("km", "组合 Key", Some(&tok_limit), Some(1)).expect("首个应放行");
        let err = check_and_reserve("km", "组合 Key", Some(&tok_limit), Some(1))
            .expect_err("并发超限应被拦截");
        assert_eq!(err.1 .0["error"]["code"], "key_concurrency_limit_exceeded");
        drop(first);
        assert!(
            check_and_reserve("km", "组合 Key", Some(&tok_limit), Some(1)).is_ok(),
            "释放后应可再放行"
        );

        install(None);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
