//! Persisted per-account upstream rate-limit observations and daily balance
//! sample series used for `rateLimits` and `dailyBurn` projections.
//!
//! Nothing here fabricates readings: rate limits are written from real upstream
//! 429 responses (with Retry-After when present) or merged from the gateway
//! circuit breaker; daily burn is computed only from real balance snapshots
//! recorded when `usage.query` returns a numeric balance. Accounts without
//! today's samples return `None` + an explicit reason.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrd};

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
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct DailyBurnBook {
    #[serde(default)]
    day: String,
    #[serde(default)]
    unit: String,
    #[serde(default)]
    used: f64,
    #[serde(default)]
    added: f64,
    #[serde(default)]
    resets: u64,
    #[serde(default)]
    samples: Vec<BurnSample>,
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
pub(crate) fn record_balance_sample(
    store: &FileStore,
    account_id: &str,
    at_ms: u64,
    balance: f64,
    unit: &str,
) -> anyhow::Result<()> {
    anyhow::ensure!(canonical_uuid(account_id) && balance.is_finite() && at_ms > 0);
    let day = utc_day_of(at_ms);
    let unit: String = unit.chars().take(32).collect();
    store.mutate::<DailyBurnBook, _>(
        &burn_key(account_id),
        move |prev: Option<DailyBurnBook>| {
            let same_day = prev
                .as_ref()
                .is_some_and(|b| b.day == day && !b.samples.is_empty());
            let mut book = if same_day {
                prev.unwrap_or_default()
            } else {
                DailyBurnBook {
                    day: day.clone(),
                    unit: unit.clone(),
                    ..DailyBurnBook::default()
                }
            };
            if book.samples.is_empty() {
                book.unit = unit.clone();
                book.samples.push(BurnSample {
                    at: at_ms,
                    kind: "first".to_owned(),
                    delta: None,
                    balance,
                });
                return Ok(book);
            }
            let last = book.samples.last().map(|s| s.balance).unwrap_or(balance);
            let last_at = book.samples.last().map(|s| s.at).unwrap_or(at_ms);
            // Never insert out-of-order / duplicate timestamps out of order.
            if at_ms <= last_at {
                return Ok(book);
            }
            let sample = if !book.unit.is_empty() && !unit.is_empty() && book.unit != unit {
                // Unit switch: record a reset sample so cross-unit deltas never sum.
                book.resets = book.resets.saturating_add(1);
                book.unit = unit.clone();
                BurnSample {
                    at: at_ms,
                    kind: "reset".to_owned(),
                    delta: None,
                    balance,
                }
            } else if balance < last - 1e-9 {
                let delta = balance - last;
                book.used += -delta;
                BurnSample {
                    at: at_ms,
                    kind: "burn".to_owned(),
                    delta: Some(delta),
                    balance,
                }
            } else if balance > last + 1e-9 {
                let delta = balance - last;
                book.added += delta;
                BurnSample {
                    at: at_ms,
                    kind: "gain".to_owned(),
                    delta: Some(delta),
                    balance,
                }
            } else {
                BurnSample {
                    at: at_ms,
                    kind: "unchanged".to_owned(),
                    delta: None,
                    balance,
                }
            };
            book.samples.push(sample);
            while book.samples.len() > MAX_BURN_SAMPLES {
                // Preserve index 0 (`first` sample of the day) and drop oldest tail sample.
                if book.samples.len() > 1 {
                    book.samples.remove(1);
                } else {
                    break;
                }
            }
            Ok(book)
        },
    )?;
    Ok(())
}

/// Today's A2A `DailyBurnSummary` if samples exist for today's UTC date.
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
        record_balance_sample(&store, id, t0, 100.0, "credits").unwrap();
        let one = daily_burn_summary(&store, id, t0 + 60_000).unwrap();
        assert_eq!(one["status"], json!("sampling"));
        assert_eq!(one["used"], json!(0.0));

        record_balance_sample(&store, id, t0 + 60_000, 80.0, "credits").unwrap();
        record_balance_sample(&store, id, t0 + 120_000, 85.0, "credits").unwrap();
        record_balance_sample(&store, id, t0 + 180_000, 85.0, "credits").unwrap();
        record_balance_sample(&store, id, t0 + 240_000, 50.0, "credits").unwrap();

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
}
