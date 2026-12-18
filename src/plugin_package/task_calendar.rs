//! Bounded calendar preview. No wall clock, scheduler state, or task execution.
use chrono::{DateTime, Offset, Utc};
use chrono_tz::Tz;
use croner::Cron;
use serde::{Deserialize, Serialize};

// The approved plugin host is the consumer of this PostgreSQL-only boundary.
// Until that host is wired, the hosted acceptance exercises it directly.
#[cfg(feature = "postgres")]
#[cfg_attr(not(all(test, target_os = "linux")), allow(dead_code))]
pub(crate) mod checkin_slot;

#[cfg(all(test, feature = "sqlite-kv"))]
mod slot_fixture;

pub(crate) const MAX_BODY_BYTES: usize = 1024;
const MIN_MS: i64 = 946_684_800_000; // 2000-01-01 UTC
const MAX_MS: i64 = 4_102_444_800_000; // 2100-01-01 UTC, exclusive
const MINUTE_MS: i64 = 60_000;
const MAX_HOURS: u16 = 14 * 24;
const MAX_ITEMS: u8 = 8;

fn default_zone() -> String {
    "Asia/Shanghai".to_owned()
}
fn default_hours() -> u16 {
    24
}
fn default_limit() -> u8 {
    4
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    cron: String,
    after_utc_ms: i64,
    #[serde(default = "default_zone")]
    timezone: String,
    #[serde(default = "default_hours")]
    horizon_hours: u16,
    #[serde(default = "default_limit")]
    limit: u8,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    LimitReached,
    HorizonExhausted,
    NoOccurrenceWithinHorizon,
}

#[derive(Debug, Serialize)]
pub(crate) struct Preview {
    timezone: String,
    after_utc_ms: i64,
    horizon_utc_ms: i64,
    occurrences_utc_ms: Vec<i64>,
    status: Status,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Invalid,
    WindowOffsetChange,
    UnsupportedMatch,
}

pub(crate) fn parse_cron(cron: &str) -> Result<Cron, Refusal> {
    if cron.len() > 160 || !cron.is_ascii() || cron.split_ascii_whitespace().count() != 5 {
        return Err(Refusal::Invalid);
    }
    let normalized = cron.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    normalized.parse().map_err(|_| Refusal::Invalid)
}

pub(crate) fn parse_timezone(timezone: &str) -> Result<Tz, Refusal> {
    if timezone.len() > 64 {
        return Err(Refusal::Invalid);
    }
    timezone.parse().map_err(|_| Refusal::Invalid)
}

pub(crate) fn preview(query: Query) -> Result<Preview, Refusal> {
    let Query {
        cron,
        after_utc_ms,
        timezone,
        horizon_hours,
        limit,
    } = query;
    if !(1..=MAX_HOURS).contains(&horizon_hours)
        || !(1..=MAX_ITEMS).contains(&limit)
        || !(MIN_MS..MAX_MS).contains(&after_utc_ms)
    {
        return Err(Refusal::Invalid);
    }
    let cron = parse_cron(&cron)?;
    let tz = parse_timezone(&timezone)?;
    let horizon_utc_ms = after_utc_ms
        .checked_add(i64::from(horizon_hours) * 60 * MINUTE_MS)
        .filter(|end| *end < MAX_MS)
        .ok_or(Refusal::Invalid)?;
    let zoned = |ms| {
        DateTime::<Utc>::from_timestamp_millis(ms)
            .map(|dt| dt.with_timezone(&tz))
            .ok_or(Refusal::Invalid)
    };
    let origin_offset = zoned(after_utc_ms)?.offset().fix().local_minus_utc();
    let valid_offset = |offset: i32| {
        if offset % 60 != 0 || offset != origin_offset {
            Err(Refusal::WindowOffsetChange)
        } else {
            Ok(())
        }
    };
    valid_offset(zoned(horizon_utc_ms)?.offset().fix().local_minus_utc())?;
    let mut occurrences_utc_ms = Vec::with_capacity(usize::from(limit));
    // Never use find_next_occurrence: its search is not a caller-bounded horizon.
    // At most 20,160 UTC minute boundaries. Check offsets through the end even
    // if enough matches were collected; an unsupported window yields no partial result.
    let first = (after_utc_ms.div_euclid(MINUTE_MS) + 1) * MINUTE_MS;
    for cursor in (first..=horizon_utc_ms).step_by(MINUTE_MS as usize) {
        let local = zoned(cursor)?;
        valid_offset(local.offset().fix().local_minus_utc())?;
        if occurrences_utc_ms.len() < usize::from(limit)
            && cron
                .is_time_matching(&local)
                .map_err(|_| Refusal::UnsupportedMatch)?
        {
            occurrences_utc_ms.push(cursor);
        }
    }
    let status = if occurrences_utc_ms.is_empty() {
        Status::NoOccurrenceWithinHorizon
    } else if occurrences_utc_ms.len() == usize::from(limit) {
        Status::LimitReached
    } else {
        Status::HorizonExhausted
    };
    Ok(Preview {
        timezone: tz.to_string(),
        after_utc_ms,
        horizon_utc_ms,
        occurrences_utc_ms,
        status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::json;

    fn ts(y: i32, m: u32, d: u32, h: u32, min: u32) -> i64 {
        Utc.with_ymd_and_hms(y, m, d, h, min, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn strict_minute_boundary_and_iana_offsets() {
        let after = ts(2026, 1, 15, 0, 0);
        let query = |timezone: &str| Query {
            cron: "0 8 * * *".into(),
            after_utc_ms: after,
            timezone: timezone.into(),
            horizon_hours: 48,
            limit: 1,
        };
        assert_eq!(
            preview(query("UTC")).unwrap().occurrences_utc_ms,
            [ts(2026, 1, 15, 8, 0)]
        );
        assert_eq!(
            preview(query("Asia/Shanghai")).unwrap().occurrences_utc_ms,
            [ts(2026, 1, 16, 0, 0)]
        );
        assert_eq!(
            preview(query("America/New_York"))
                .unwrap()
                .occurrences_utc_ms,
            [ts(2026, 1, 15, 13, 0)]
        );
        let input: Query =
            serde_json::from_value(json!({"cron":"*  * * * *","after_utc_ms":after + 1,"limit":1}))
                .unwrap();
        let result = preview(input).unwrap();
        assert_eq!(result.timezone, "Asia/Shanghai");
        assert_eq!(result.occurrences_utc_ms, [after + MINUTE_MS]);
    }

    #[test]
    fn distinguishes_missing_invalid_impossible_and_dst_transition() {
        let input = |cron: &str, zone: &str, after_utc_ms: i64| Query {
            cron: cron.into(),
            timezone: zone.into(),
            after_utc_ms,
            horizon_hours: 48,
            limit: 2,
        };
        let start = ts(2026, 2, 20, 0, 0);
        assert!(serde_json::from_value::<Query>(json!({"cron":"* * * * *"})).is_err());
        assert_eq!(
            preview(input("0 0 * * * *", "UTC", start)).unwrap_err(),
            Refusal::Invalid
        );
        assert_eq!(
            preview(input("* * * * *", "+08:00", start)).unwrap_err(),
            Refusal::Invalid
        );
        assert_eq!(
            preview(input("* * * * *", "UTC", MIN_MS - 1)).unwrap_err(),
            Refusal::Invalid
        );
        let no_match = preview(input("0 0 31 FEB *", "UTC", start)).unwrap();
        assert!(no_match.occurrences_utc_ms.is_empty());
        assert_eq!(no_match.status, Status::NoOccurrenceWithinHorizon);
        for start in [ts(2026, 3, 8, 0, 0), ts(2026, 11, 1, 0, 0)] {
            assert_eq!(
                preview(input("* * * * *", "America/New_York", start)).unwrap_err(),
                Refusal::WindowOffsetChange
            );
        }
    }
}
