//! Persisted per-account upstream rate-limit observations and daily balance
//! sample series used for `rateLimits` and `dailyBurn` projections.
//!
//! Nothing here fabricates readings: rate limits are written from real upstream
//! 429 responses (with Retry-After when present) or merged from the gateway
//! circuit breaker; daily burn is computed only from real balance snapshots
//! recorded when `usage.query` returns a numeric balance. Accounts without
//! today's samples return `None` + an explicit reason.

use super::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrd};
use std::sync::{Mutex, OnceLock};

/// 上游扣费结算缓冲期（对齐 A2A credit_expiry 的 60 分钟口径）。
const SETTLE_LAG_MS: u64 = 60 * 60 * 1000;
/// 上游与本机时钟偏差容忍窗口（5 分钟）。
const CLOCK_SKEW_MS: u64 = 5 * 60 * 1000;
/// 仅跟踪未来 7 天内到期的积分包。
const TRACK_HORIZON_MS: u64 = 7 * 86_400_000;
/// 已处理过期流水事件键的最大保留数。
const MAX_SEEN_EVENTS: usize = 32;
/// 余额下降拆分的跨日历史保留天数（对齐 AIGX daily_history 14 天口径）。
const BURN_HISTORY_DAYS: u64 = 14;

static ACCOUNT_BASELINE_MS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
static LAST_REAL_REQUEST_MS: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();

const MAX_LIMIT_ENTRIES: usize = 64;
const MAX_BURN_SAMPLES: usize = 64;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredRateLimit {
    status: u16,
    reset_at_ms: u64,
    at_ms: u64,
    message: String,
    time_source: String,
    kind: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct RateLimitBook {
    #[serde(default)]
    entries: BTreeMap<String, StoredRateLimit>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct BurnSample {
    at: u64,
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delta: Option<f64>,
    balance: f64,
    /// 本次余额下降中被判定为「过期」的部分（与本次下降总量满足守恒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expired: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct DailyDayTotals {
    #[serde(default)]
    used: f64,
    #[serde(default)]
    expired: f64,
    #[serde(default)]
    added: f64,
    #[serde(default)]
    resets: u64,
    #[serde(default)]
    samples: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TrackedPackage {
    remaining: f64,
    expire_at_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct DailyBurnBook {
    #[serde(default)]
    day: String,
    #[serde(default)]
    unit: String,
    /// 非过期的余额消耗（已扣除过期下降部分）。
    #[serde(default)]
    used: f64,
    /// 被判定为过期的余额下降。
    #[serde(default)]
    expired: f64,
    #[serde(default)]
    added: f64,
    #[serde(default)]
    resets: u64,
    #[serde(default)]
    samples: Vec<BurnSample>,
    #[serde(default)]
    packages: BTreeMap<String, TrackedPackage>,
    #[serde(default)]
    seen_events: Vec<String>,
    #[serde(default)]
    history: BTreeMap<String, DailyDayTotals>,
}

fn limits_key(account_id: &str) -> String {
    format!("plugin:provider-account-rate-limits:v1:{account_id}")
}

fn burn_key(account_id: &str) -> String {
    format!("plugin:provider-account-daily-burn:v1:{account_id}")
}

fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

fn utc_day_of(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms.min(i64::MAX as u64) as i64)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_default()
}

fn account_baseline_map() -> &'static Mutex<HashMap<String, u64>> {
    ACCOUNT_BASELINE_MS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 记录该账号被进程观测到的起点时间（取最早值），用于判断「已持续观测超过结算缓冲期」。
fn account_baseline_since(account_id: &str, seen_at_ms: u64) -> u64 {
    let Ok(mut map) = account_baseline_map().lock() else {
        return seen_at_ms;
    };
    let entry = map.entry(account_id.to_string()).or_insert(seen_at_ms);
    if seen_at_ms < *entry {
        *entry = seen_at_ms;
    }
    *entry
}

fn note_request_activity(account_id: &str, ts_ms: u64) {
    if account_id.is_empty() || ts_ms == 0 {
        return;
    }
    account_baseline_since(account_id, ts_ms);
    let ts = ts_ms.min(i64::MAX as u64) as i64;
    if let Ok(mut map) = last_request_map().lock() {
        let slot = map.entry(account_id.to_string()).or_insert(ts);
        if ts > *slot {
            *slot = ts;
        }
    }
}

fn last_request_map() -> &'static Mutex<HashMap<String, i64>> {
    LAST_REAL_REQUEST_MS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Most recent observed model attempt on this process, not a billing receipt.
#[cfg(feature = "sqlite-kv")]
pub(crate) fn last_request_ms(account_id: &str) -> Option<u64> {
    let last = *last_request_map().lock().ok()?.get(account_id)?;
    u64::try_from(last).ok().filter(|ts| *ts > 0)
}

fn has_request_in_window(account_id: &str, start_ms: u64, end_ms: u64) -> bool {
    // 锁异常时保守按「有活动」处理，绝不把真实消耗误判为过期。
    let Ok(map) = last_request_map().lock() else {
        return true;
    };
    let Some(ts) = map.get(account_id) else {
        return false;
    };
    let s = start_ms.min(i64::MAX as u64) as i64;
    let e = end_ms.min(i64::MAX as u64) as i64;
    *ts >= s && *ts <= e
}

fn pick_ms(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_f64().and_then(|x| {
            if x.is_finite() && x > 0.0 {
                let ms = if x < 1e11 {
                    (x * 1000.0).round()
                } else {
                    x.round()
                };
                Some(ms as u64)
            } else {
                None
            }
        }),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return None;
            }
            if let Ok(n) = t.parse::<f64>() {
                return pick_ms(&json!(n));
            }
            if t.as_bytes().get(4) == Some(&b'-') {
                return chrono::DateTime::parse_from_rfc3339(t)
                    .ok()
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok());
            }
            None
        }
        _ => None,
    }
}

fn package_remaining(entry: &Value) -> Option<f64> {
    for key in ["remain", "remaining", "balance", "left"] {
        if let Some(v) = entry
            .get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
        {
            return Some(v.max(0.0));
        }
    }
    let total = entry
        .get("total")
        .or_else(|| entry.get("limit"))
        .and_then(Value::as_f64)?;
    let used = entry.get("used").and_then(Value::as_f64).unwrap_or(0.0);
    Some((total - used).max(0.0))
}

fn extract_tracked_packages(usage: &Value, at_ms: u64) -> BTreeMap<String, TrackedPackage> {
    let mut out = BTreeMap::new();
    let Some(list) = usage.get("credits").and_then(Value::as_array) else {
        return out;
    };
    for (idx, entry) in list.iter().enumerate() {
        if entry.get("unlimited").and_then(Value::as_bool) == Some(true)
            || entry.get("snapshot").and_then(Value::as_bool) == Some(true)
            || entry.get("record").and_then(Value::as_bool) == Some(true)
            || entry.get("daily").and_then(Value::as_bool) == Some(true)
            || entry.get("rolling").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let expire_at_ms = [
            "expireAt",
            "expiresAt",
            "expire_at",
            "expires_at",
            "endTime",
            "end_time",
        ]
        .iter()
        .find_map(|k| entry.get(*k).and_then(pick_ms));
        let Some(expire_at_ms) = expire_at_ms else {
            continue;
        };
        if expire_at_ms.saturating_add(CLOCK_SKEW_MS) < at_ms
            || expire_at_ms > at_ms.saturating_add(TRACK_HORIZON_MS)
        {
            continue;
        }
        let Some(remaining) = package_remaining(entry) else {
            continue;
        };
        let key = entry
            .get("id")
            .or_else(|| entry.get("key"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("pkg-{idx}-{expire_at_ms}"));
        out.insert(
            key,
            TrackedPackage {
                remaining,
                expire_at_ms,
            },
        );
    }
    out
}

fn extract_expiry_flows(
    usage: &Value,
    window_start_ms: u64,
    window_end_ms: u64,
    seen: &[String],
) -> (f64, Vec<String>) {
    let mut total = 0.0;
    let mut new_keys = Vec::new();
    let Some(list) = usage.get("credits").and_then(Value::as_array) else {
        return (total, new_keys);
    };
    for entry in list {
        let Some(amount) = entry.get("amount").and_then(Value::as_f64) else {
            continue;
        };
        if amount >= -1e-6 {
            continue;
        }
        let label = format!(
            "{} {} {}",
            entry.get("name").and_then(Value::as_str).unwrap_or(""),
            entry.get("label").and_then(Value::as_str).unwrap_or(""),
            entry.get("title").and_then(Value::as_str).unwrap_or(""),
        );
        let lower = label.to_lowercase();
        if !lower.contains("expire") && !label.contains("过期") {
            continue;
        }
        let Some(event_at) = ["at", "time", "createdAt", "ts", "created_at"]
            .iter()
            .find_map(|k| entry.get(*k).and_then(pick_ms))
        else {
            continue;
        };
        if event_at < window_start_ms || event_at > window_end_ms {
            continue;
        }
        let id = entry
            .get("id")
            .or_else(|| entry.get("key"))
            .and_then(Value::as_str)
            .unwrap_or("flow");
        let fp = format!("{id}|{event_at}|{amount:.6}");
        if seen.contains(&fp) || new_keys.contains(&fp) {
            continue;
        }
        total += amount.abs();
        new_keys.push(fp);
    }
    (total, new_keys)
}

fn prune_history(history: &mut BTreeMap<String, DailyDayTotals>, now_ms: u64) {
    let keep_from = utc_day_of(now_ms.saturating_sub((BURN_HISTORY_DAYS - 1) * 86_400_000));
    history.retain(|day, _| day.as_str() >= keep_from.as_str());
}

fn entry_to_view(model: &str, entry: &StoredRateLimit) -> (String, Value) {
    let key = if model == "__account__" {
        "__account__"
    } else {
        model
    };
    (
        key.to_owned(),
        json!({
            "status": entry.status,
            "resetAt": entry.reset_at_ms,
            "reset_at_ms": entry.reset_at_ms,
            "at": entry.at_ms,
            "message": entry.message,
            "timeSource": entry.time_source,
            "kind": entry.kind,
        }),
    )
}

/// Persist an upstream rate-limit / cooldown observation. `model_key` is a model
/// id or `__account__` for account-wide limits.
pub(crate) fn record_rate_limit(
    store: &FileStore,
    account_id: &str,
    model_key: &str,
    status: u16,
    retry_after_secs: u64,
    message: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
    let key = limits_key(account_id);
    let model_key = {
        let trimmed = model_key.trim();
        let clipped: String = trimmed.chars().take(128).collect();
        if clipped.is_empty() {
            "__account__".to_owned()
        } else {
            clipped
        }
    };
    let message: String = message.chars().take(512).collect();
    let secs = retry_after_secs.clamp(5, 86_400);
    store.mutate::<RateLimitBook, _>(&key, move |prev: Option<RateLimitBook>| {
        let mut book = prev.unwrap_or_default();
        let now = now_ms();
        book.entries.retain(|_, e| e.reset_at_ms > now);
        let kind = if status == 429 {
            "rate_limit"
        } else if status == 503 {
            "overload"
        } else {
            "cooldown"
        };
        book.entries.insert(
            model_key.clone(),
            StoredRateLimit {
                status,
                reset_at_ms: now.saturating_add(secs.saturating_mul(1000)),
                at_ms: now,
                message: message.clone(),
                time_source: "upstream".to_owned(),
                kind: kind.to_owned(),
            },
        );
        while book.entries.len() > MAX_LIMIT_ENTRIES {
            // Drop the entry closest to expiring so live limits survive.
            let oldest_key = book
                .entries
                .iter()
                .min_by_key(|(_, e)| e.reset_at_ms)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest_key {
                book.entries.remove(&k);
            } else {
                break;
            }
        }
        Ok(book)
    })?;
    Ok(())
}

/// Return all still-active rate-limit entries for an account as a JSON object.
pub(crate) fn rate_limits_map(
    store: &FileStore,
    account_id: &str,
    now: u64,
) -> serde_json::Map<String, Value> {
    let mut out = serde_json::Map::new();
    let Ok(Some(book)) = store.get::<RateLimitBook>(&limits_key(account_id)) else {
        return out;
    };
    for (model, entry) in &book.entries {
        if entry.reset_at_ms > now {
            let (k, v) = entry_to_view(model, entry);
            out.insert(k, v);
        }
    }
    out
}

/// Check whether a specific model (or the whole account via `__account__`) is
/// currently rate-limited. Used by data-plane admission before invoking.
pub(crate) fn model_is_limited(store: &FileStore, account_id: &str, model: &str, now: u64) -> bool {
    // 数据面每次对话尝试都会调用本函数做模型限流预检（transport.rs begin_conversation_attempt）：
    // 在此处记录账号最近请求时间（纯内存、零跨域改动），供积分过期拆分的活跃度判定使用。
    if canonical_uuid(account_id) && now > 0 {
        note_request_activity(account_id, now);
    }
    let Ok(Some(book)) = store.get::<RateLimitBook>(&limits_key(account_id)) else {
        return false;
    };
    for (key, entry) in &book.entries {
        if entry.reset_at_ms <= now {
            continue;
        }
        if key == "__account__" || key.eq_ignore_ascii_case(model) {
            return true;
        }
    }
    false
}

/// Clear persisted rate limits for one model or (when `model` is None / empty)
/// all models. Returns the number of entries removed.
pub(crate) fn clear_rate_limits(
    store: &FileStore,
    account_id: &str,
    model: Option<&str>,
) -> anyhow::Result<usize> {
    anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
    let wanted = model
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let removed = std::sync::Arc::new(AtomicUsize::new(0));
    let removed_in = removed.clone();
    store.mutate(
        &limits_key(account_id),
        move |prev: Option<RateLimitBook>| {
            let mut book = prev.unwrap_or_default();
            let before = book.entries.len();
            match &wanted {
                None => book.entries.clear(),
                Some(m) => {
                    book.entries
                        .retain(|k, _| !(k == m || k.eq_ignore_ascii_case(m)));
                }
            }
            removed_in.store(before - book.entries.len(), AtomicOrd::Relaxed);
            Ok(book)
        },
    )?;
    Ok(removed.load(AtomicOrd::Relaxed))
}

/// Record a real balance reading into today's UTC sample series.
/// 记录一次余额采样，并把余额下降拆分为「使用（used）」与「过期（expired）」（A2A v3.7.6 credit_expiry 三层策略）：
/// 1. 上游明示过期：到期时刻已到达的积分包消失/减少，或窗口内新增的「过期」负向流水（按指纹去重）；
/// 2. 进程内活跃度判定：进程已持续运行超过结算缓冲期（60min）且 `[prev_at - 60min, now]` 内该账号
///    无任何数据面对话尝试活动（由 `model_is_limited` 在每次尝试时打点），未解释的下降记为过期；
/// 3. 其余下降归 `used`。始终满足 `used + expired` = 该次余额下降总量。
pub(crate) fn record_balance_sample(
    store: &FileStore,
    account_id: &str,
    at_ms: u64,
    balance: f64,
    unit: &str,
    usage: &Value,
) -> anyhow::Result<()> {
    anyhow::ensure!(canonical_uuid(account_id) && balance.is_finite() && at_ms > 0);
    let day = utc_day_of(at_ms);
    let unit: String = unit.chars().take(32).collect();
    let account_ready_since = account_baseline_since(account_id, at_ms);
    let account_id_owned = account_id.to_owned();
    let usage_owned = usage.to_owned();
    store.mutate::<DailyBurnBook, _>(
        &burn_key(account_id),
        move |prev: Option<DailyBurnBook>| {
            let account_id = account_id_owned.as_str();
            let usage = &usage_owned;
            let prev_ref = prev.as_ref();
            let same_day = prev_ref.is_some_and(|b| b.day == day && !b.samples.is_empty());
            let mut book = if same_day {
                prev_ref.cloned().unwrap_or_default()
            } else {
                DailyBurnBook {
                    day: day.clone(),
                    unit: unit.clone(),
                    packages: prev_ref.map(|p| p.packages.clone()).unwrap_or_default(),
                    seen_events: prev_ref.map(|p| p.seen_events.clone()).unwrap_or_default(),
                    history: prev_ref.map(|p| p.history.clone()).unwrap_or_default(),
                    ..DailyBurnBook::default()
                }
            };
            if let Some(p) = prev_ref {
                if !p.day.is_empty() && !book.history.contains_key(&p.day) {
                    book.history.insert(
                        p.day.clone(),
                        DailyDayTotals {
                            used: p.used,
                            expired: p.expired,
                            added: p.added,
                            resets: p.resets,
                            samples: p.samples.len() as u64,
                        },
                    );
                }
            }

            let cur_packages = extract_tracked_packages(usage, at_ms);
            if book.samples.is_empty() {
                book.unit = unit.clone();
                book.packages = cur_packages;
                book.samples.push(BurnSample {
                    at: at_ms,
                    kind: "first".to_owned(),
                    delta: None,
                    balance,
                    expired: None,
                });
                book.history.insert(
                    day.clone(),
                    DailyDayTotals {
                        used: book.used,
                        expired: book.expired,
                        added: book.added,
                        resets: book.resets,
                        samples: book.samples.len() as u64,
                    },
                );
                prune_history(&mut book.history, at_ms);
                return Ok(book);
            }
            let last = book.samples.last().map(|s| s.balance).unwrap_or(balance);
            let last_at = book.samples.last().map(|s| s.at).unwrap_or(at_ms);
            if at_ms <= last_at {
                return Ok(book);
            }
            let sample = if !book.unit.is_empty() && !unit.is_empty() && book.unit != unit {
                book.resets = book.resets.saturating_add(1);
                book.unit = unit.clone();
                BurnSample {
                    at: at_ms,
                    kind: "reset".to_owned(),
                    delta: None,
                    balance,
                    expired: None,
                }
            } else if balance < last - 1e-6 {
                let drop = last - balance;
                // Tier 1a：到期积分包在到期时刻附近减少/消失
                let mut pkg_expired = 0.0;
                for (pkg_id, prev_pkg) in &book.packages {
                    if prev_pkg.expire_at_ms > at_ms.saturating_add(CLOCK_SKEW_MS) {
                        continue;
                    }
                    let cur_rem = cur_packages.get(pkg_id).map(|p| p.remaining).unwrap_or(0.0);
                    let delta_rem = (prev_pkg.remaining - cur_rem)
                        .min(prev_pkg.remaining)
                        .max(0.0);
                    if delta_rem > 1e-6 {
                        pkg_expired += delta_rem;
                    }
                }
                // Tier 1b：窗口内新增的显式过期流水（按指纹去重）
                let (flow_amt, new_keys) = extract_expiry_flows(
                    usage,
                    last_at.saturating_sub(CLOCK_SKEW_MS),
                    at_ms.saturating_add(CLOCK_SKEW_MS),
                    &book.seen_events,
                );
                for k in new_keys {
                    book.seen_events.push(k);
                }
                if book.seen_events.len() > MAX_SEEN_EVENTS {
                    let drop_n = book.seen_events.len() - MAX_SEEN_EVENTS;
                    book.seen_events.drain(0..drop_n);
                }
                let tier1 = (pkg_expired + flow_amt).min(drop).max(0.0);
                let mut expired_delta = tier1;
                let mut used_delta = drop - tier1;
                // Tier 2：进程内无真实请求活动判定（进程已稳定运行超过结算缓冲期才启用）
                let ready_since = account_ready_since;
                if at_ms.saturating_sub(ready_since) > SETTLE_LAG_MS
                    && used_delta > 1e-6
                    && !has_request_in_window(
                        account_id,
                        last_at.saturating_sub(SETTLE_LAG_MS),
                        at_ms,
                    )
                {
                    expired_delta += used_delta;
                    used_delta = 0.0;
                }
                book.used += used_delta;
                book.expired += expired_delta;
                BurnSample {
                    at: at_ms,
                    kind: "burn".to_owned(),
                    delta: Some(balance - last),
                    balance,
                    expired: if expired_delta > 1e-6 {
                        Some(expired_delta)
                    } else {
                        None
                    },
                }
            } else if balance > last + 1e-6 {
                let delta = balance - last;
                book.added += delta;
                BurnSample {
                    at: at_ms,
                    kind: "gain".to_owned(),
                    delta: Some(delta),
                    balance,
                    expired: None,
                }
            } else {
                BurnSample {
                    at: at_ms,
                    kind: "unchanged".to_owned(),
                    delta: None,
                    balance,
                    expired: None,
                }
            };
            book.packages = cur_packages;
            book.samples.push(sample);
            while book.samples.len() > MAX_BURN_SAMPLES {
                if book.samples.len() > 1 {
                    book.samples.remove(1);
                } else {
                    break;
                }
            }
            book.history.insert(
                day.clone(),
                DailyDayTotals {
                    used: book.used,
                    expired: book.expired,
                    added: book.added,
                    resets: book.resets,
                    samples: book.samples.len() as u64,
                },
            );
            prune_history(&mut book.history, at_ms);
            Ok(book)
        },
    )?;
    Ok(())
}

/// Today's A2A `DailyBurnSummary` if samples exist for today's UTC date.
/// `used` 为非过期消耗，`expired` 为过期消耗，`used + expired` 为当日采样观测到的余额下降总量。
pub(crate) fn daily_burn_summary(store: &FileStore, account_id: &str, now: u64) -> Option<Value> {
    let book = store
        .get::<DailyBurnBook>(&burn_key(account_id))
        .ok()
        .flatten()?;
    let today = utc_day_of(now);
    if book.day != today || book.samples.is_empty() {
        return None;
    }
    let first = book.samples.first()?;
    let last = book.samples.last()?;
    Some(json!({
        "status": if book.samples.len() >= 2 { "normal" } else { "sampling" },
        "used": book.used,
        "expired": book.expired,
        "totalDrop": book.used + book.expired,
        "added": book.added,
        "resets": book.resets,
        "unit": book.unit,
        "firstAt": first.at,
        "firstBalance": first.balance,
        "currentAt": last.at,
        "currentBalance": last.balance,
        "samples": book.samples,
    }))
}

/// 账号积分消耗「使用 vs 过期」按日拆分报表（对齐 A2A v3.7.6 `/api/stats/credits` 的字段语义）。
/// `accounts` = `(id, label, provider)`；仅返回在区间内有过采样记录的账号（不按 0 凑数）。
pub(crate) fn credit_expiry_report(
    store: &FileStore,
    accounts: &[(String, String, String)],
    range_days: u64,
    now: u64,
) -> Value {
    let days = range_days.clamp(1, BURN_HISTORY_DAYS);
    let start_date = utc_day_of(now.saturating_sub((days - 1) * 86_400_000));
    let end_date = utc_day_of(now);
    let range_label = format!("{}d", days);

    let mut out_accounts: Vec<Value> = Vec::new();
    let mut total_used = 0.0f64;
    let mut total_expired = 0.0f64;
    let mut currency: Option<String> = None;
    let mut first_snapshot_at: Option<u64> = None;

    for (id, label, provider) in accounts {
        let Ok(Some(book)) = store.get::<DailyBurnBook>(&burn_key(id)) else {
            continue;
        };
        if currency.is_none() && !book.unit.is_empty() {
            currency = Some(book.unit.clone());
        }
        let mut daily: Vec<Value> = Vec::new();
        let mut credit_used = 0.0f64;
        let mut credit_expired = 0.0f64;
        let mut resets = 0u64;
        let mut any_partial = false;
        for (day_key, totals) in &book.history {
            if day_key.as_str() < start_date.as_str() || day_key.as_str() > end_date.as_str() {
                continue;
            }
            let partial = totals.samples < 2;
            credit_used += totals.used;
            credit_expired += totals.expired;
            resets += totals.resets;
            any_partial = any_partial || partial;
            daily.push(json!({
                "date": day_key,
                "creditUsed": totals.used,
                "creditExpired": totals.expired,
                "resets": totals.resets,
                "partial": partial,
            }));
        }
        if book.day >= start_date && book.day <= end_date && !book.samples.is_empty() {
            let first_at = book.samples.first().map(|s| s.at).unwrap_or(now);
            first_snapshot_at = Some(first_snapshot_at.map_or(first_at, |prev| prev.min(first_at)));
        }
        if daily.is_empty() {
            continue;
        }
        total_used += credit_used;
        total_expired += credit_expired;
        out_accounts.push(json!({
            "id": id,
            "label": label,
            "provider": provider,
            "creditUsed": credit_used,
            "creditExpired": credit_expired,
            "resets": resets,
            "partial": any_partial,
            "daily": daily,
        }));
    }
    out_accounts.sort_by(|a, b| {
        let sa =
            a["creditUsed"].as_f64().unwrap_or(0.0) + a["creditExpired"].as_f64().unwrap_or(0.0);
        let sb =
            b["creditUsed"].as_f64().unwrap_or(0.0) + b["creditExpired"].as_f64().unwrap_or(0.0);
        sb.partial_cmp(&sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a["id"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["id"].as_str().unwrap_or(""))
            })
    });

    json!({
        "range": range_label,
        "startDate": start_date,
        "endDate": end_date,
        "currency": currency.unwrap_or_else(|| "credits".to_owned()),
        "totalCreditUsed": total_used,
        "totalCreditExpired": total_expired,
        "firstSnapshotAt": first_snapshot_at,
        "accounts": out_accounts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_store() -> (tempfile::TempDir, FileStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        (dir, store)
    }

    #[test]
    fn rate_limits_track_models_and_clear_selectively() {
        let (_dir, store) = test_store();
        let id = "00000000-0000-4000-8000-0000000000aa";
        record_rate_limit(&store, id, "gpt-a", 429, 120, "rate limited").unwrap();
        record_rate_limit(&store, id, "gpt-b", 429, 60, "limited b").unwrap();
        let now = now_ms();
        assert!(model_is_limited(&store, id, "gpt-a", now));
        assert!(model_is_limited(&store, id, "GPT-A", now));
        assert!(!model_is_limited(&store, id, "other", now));

        let map = rate_limits_map(&store, id, now);
        assert_eq!(map.len(), 2);
        assert!(map["gpt-a"]["resetAt"].as_u64().unwrap() > now);
        assert!(map["gpt-a"]["at"].as_u64().is_some());
        assert_eq!(map["gpt-a"]["kind"], json!("rate_limit"));

        record_rate_limit(&store, id, "__account__", 429, 60, "account limit").unwrap();
        assert!(model_is_limited(&store, id, "other", now));

        let removed = clear_rate_limits(&store, id, Some("gpt-a")).unwrap();
        assert_eq!(removed, 1);
        // gpt-a 的模型级限流已清除（不在明细里），但 __account__ 账号级冷却仍对该模型生效。
        assert!(!rate_limits_map(&store, id, now).contains_key("gpt-a"));
        assert!(model_is_limited(&store, id, "gpt-a", now));
        assert!(model_is_limited(&store, id, "other", now));

        let future = now + 10 * 86_400_000;
        assert!(!model_is_limited(&store, id, "gpt-b", future));

        let removed_all = clear_rate_limits(&store, id, None).unwrap();
        assert_eq!(removed_all, 2);
        assert!(rate_limits_map(&store, id, now).is_empty());
    }

    #[test]
    fn daily_burn_computed_from_real_balance_series() {
        let (_dir, store) = test_store();
        let id = "00000000-0000-4000-8000-0000000000bb";
        assert!(daily_burn_summary(&store, id, 1).is_none());

        let t0 = chrono::DateTime::parse_from_rfc3339("2026-05-10T08:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        record_balance_sample(&store, id, t0, 100.0, "credits", &json!({})).unwrap();
        let one = daily_burn_summary(&store, id, t0 + 60_000).unwrap();
        assert_eq!(one["status"], json!("sampling"));
        assert_eq!(one["used"], json!(0.0));

        record_balance_sample(&store, id, t0 + 60_000, 80.0, "credits", &json!({})).unwrap();
        record_balance_sample(&store, id, t0 + 120_000, 85.0, "credits", &json!({})).unwrap();
        record_balance_sample(&store, id, t0 + 180_000, 85.0, "credits", &json!({})).unwrap();
        record_balance_sample(&store, id, t0 + 240_000, 50.0, "credits", &json!({})).unwrap();

        let now = t0 + 300_000;
        let s = daily_burn_summary(&store, id, now).unwrap();
        assert_eq!(s["status"], json!("normal"));
        assert!((s["used"].as_f64().unwrap() - 55.0).abs() < 1e-6);
        assert!((s["added"].as_f64().unwrap() - 5.0).abs() < 1e-6);
        assert_eq!(s["firstBalance"], json!(100.0));
        assert_eq!(s["currentBalance"], json!(50.0));
        assert_eq!(s["unit"], json!("credits"));
        assert_eq!(s["samples"].as_array().unwrap().len(), 5);

        let next_day = t0 + 86_400_000;
        assert!(daily_burn_summary(&store, id, next_day).is_none());
    }

    #[test]
    fn expiry_split_attributes_expired_packages_and_unattributed_idle_drops() {
        let (_dir, store) = test_store();
        let id = "00000000-0000-4000-8000-0000000000c1";
        let base = chrono::DateTime::parse_from_rfc3339("2026-05-11T00:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        // 进程已稳定运行超过结算缓冲期（模拟运行起点在 2 小时前）
        // 预置该账号的观察起点在 2 小时前，唯一已知请求活动在窗口之前
        note_request_activity(id, base - 2 * SETTLE_LAG_MS);
        note_request_activity(id, base - SETTLE_LAG_MS);

        let exp1 = base + 10 * 60_000;
        let usage_with_pkg = json!({
            "credits": [{ "id": "gift-a", "remain": 40, "expireAt": exp1 }]
        });
        record_balance_sample(&store, id, base, 100.0, "credits", &usage_with_pkg).unwrap();

        // 到期包到点消失：下降 40 应归入过期，而非使用
        let after_pkg = exp1 + 10_000;
        let idle_usage = json!({ "credits": [] });
        record_balance_sample(&store, id, after_pkg, 60.0, "credits", &idle_usage).unwrap();
        let s1 = daily_burn_summary(&store, id, after_pkg).unwrap();
        assert!((s1["expired"].as_f64().unwrap() - 40.0).abs() < 1e-6);
        assert!((s1["used"].as_f64().unwrap() - 0.0).abs() < 1e-6);

        // 紧接着有一次真实请求活跃，随后再下降 20：应归入使用而非过期
        note_request_activity(id, after_pkg + 60_000);
        let after_use = after_pkg + 5 * 60_000;
        record_balance_sample(&store, id, after_use, 40.0, "credits", &idle_usage).unwrap();
        let s2 = daily_burn_summary(&store, id, after_use).unwrap();
        assert!((s2["used"].as_f64().unwrap() - 20.0).abs() < 1e-6);
        assert!((s2["expired"].as_f64().unwrap() - 40.0).abs() < 1e-6);
        assert!((s2["totalDrop"].as_f64().unwrap() - 60.0).abs() < 1e-6);

        // 跨日：历史日报表仍保留今天的使用/过期合计，不被重置清空
        let next_day = base + 2 * 86_400_000;
        let report = credit_expiry_report(
            &store,
            &[(id.to_owned(), "测试账号".to_owned(), "demo".to_owned())],
            14,
            next_day,
        );
        assert_eq!(report["totalCreditUsed"], json!(20.0));
        assert_eq!(report["totalCreditExpired"], json!(40.0));
        assert_eq!(report["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(report["range"], json!("14d"));
    }

    #[test]
    fn expiry_flow_dedup_and_unexpired_package_not_counted() {
        let (_dir, store) = test_store();
        let id = "00000000-0000-4000-8000-0000000000c2";
        let base = chrono::DateTime::parse_from_rfc3339("2026-05-12T00:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        // 该账号首次采样即建立观察起点，60min 内不会触发 Tier 2 兜底

        let future_exp = base + 5 * 86_400_000;
        let u0 = json!({ "credits": [{ "id": "p1", "remain": 30, "expireAt": future_exp }] });
        record_balance_sample(&store, id, base, 100.0, "credits", &u0).unwrap();

        // 未到期积分包减少：不算过期，计入使用
        let u1 = json!({ "credits": [{ "id": "p1", "remain": 20, "expireAt": future_exp }] });
        let t1 = base + 60_000;
        record_balance_sample(&store, id, t1, 90.0, "credits", &u1).unwrap();
        let s1 = daily_burn_summary(&store, id, t1).unwrap();
        assert!((s1["used"].as_f64().unwrap() - 10.0).abs() < 1e-6);
        assert!((s1["expired"].as_f64().unwrap() - 0.0).abs() < 1e-6);

        // 显式过期流水：第一次识别，重复流水不重复计入
        let u2 = json!({
            "credits": [
                { "id": "f1", "amount": -8, "name": "赠送积分过期", "at": t1 + 30_000 }
            ]
        });
        let t2 = base + 120_000;
        record_balance_sample(&store, id, t2, 82.0, "credits", &u2).unwrap();
        let s2 = daily_burn_summary(&store, id, t2).unwrap();
        assert!((s2["expired"].as_f64().unwrap() - 8.0).abs() < 1e-6);
        assert!((s2["used"].as_f64().unwrap() - 10.0).abs() < 1e-6);
    }
}
