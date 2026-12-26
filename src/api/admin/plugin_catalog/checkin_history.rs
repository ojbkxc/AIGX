//! Cross-account view of retained upstream check-in history, never of customer quota.
use super::*;
use crate::plugin_package::account_registry::Registry;
use crate::plugin_package::checkin::{self, HistoryEvent, Trigger};
use crate::storage::FileStore;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

const MAX_PAGE: usize = 100;
static READER_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
type SortKey = (i64, String, u64);

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filters {
    account_id: Option<String>,
    plugin_id: Option<String>,
    source: Option<String>,
    outcome: Option<String>,
    keyword: Option<String>,
    // Canonical outcome codes whose translated display text matches the keyword.
    keyword_outcomes: Option<String>,
    from_utc_ms: Option<i64>,
    through_utc_ms: Option<i64>,
    before_utc_ms: Option<i64>,
    before_account_id: Option<String>,
    before_seq: Option<u64>,
    limit: Option<usize>,
}

fn invalid() -> (StatusCode, Json<Value>) {
    error_response(
        "Invalid check-in history filter or cursor",
        StatusCode::BAD_REQUEST,
    )
}

fn uuid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

fn text_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && !id.chars().any(char::is_control)
}

impl Filters {
    fn validate(&self) -> Result<Option<SortKey>, (StatusCode, Json<Value>)> {
        if self.limit.is_some_and(|n| n == 0 || n > MAX_PAGE)
            || self.account_id.as_deref().is_some_and(|id| !uuid_id(id))
            || self.plugin_id.as_deref().is_some_and(|id| !text_id(id))
            || self.outcome.as_deref().is_some_and(|id| !text_id(id))
            || self
                .source
                .as_deref()
                .is_some_and(|s| !matches!(s, "configuration" | "manual" | "scheduled"))
            || self.keyword.as_deref().is_some_and(|q| {
                q.trim().is_empty() || q.chars().count() > 128 || q.chars().any(char::is_control)
            })
            || self.keyword_outcomes.as_deref().is_some_and(|codes| {
                self.keyword.is_none()
                    || codes.len() > 512
                    || codes.split(',').any(|code| {
                        code.is_empty()
                            || !code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                    })
            })
            || self.from_utc_ms.is_some_and(|t| t < 0)
            || self.through_utc_ms.is_some_and(|t| t < 0)
            || matches!((self.from_utc_ms, self.through_utc_ms), (Some(start), Some(end)) if start > end)
        {
            return Err(invalid());
        }
        match (&self.before_account_id, self.before_utc_ms, self.before_seq) {
            (None, None, None) => Ok(None),
            (Some(id), Some(ms), Some(seq)) if uuid_id(id) && ms >= 0 && seq > 0 => {
                Ok(Some((ms, id.clone(), seq)))
            }
            _ => Err(invalid()),
        }
    }

    fn matches(&self, event: &HistoryEvent) -> bool {
        let source = match event.trigger {
            None => "configuration",
            Some(Trigger::Manual) => "manual",
            Some(Trigger::Scheduled) => "scheduled",
        };
        self.source.as_deref().is_none_or(|s| s == source)
            && self.outcome.as_deref().is_none_or(|s| s == event.outcome)
            && self.from_utc_ms.is_none_or(|t| event.at_utc_ms >= t)
            && self.through_utc_ms.is_none_or(|t| event.at_utc_ms <= t)
    }
}

/// Project only known ledger reason codes, never arbitrary provider output or
/// actor identity. Old or unknown details remain available in the ledger but
/// are not presented as a trusted explanation by the history index.
fn reason_code(event: &HistoryEvent) -> Option<&str> {
    let detail = event.detail.as_deref()?;
    match (event.outcome.as_str(), detail) {
        ("already_claimed", "same_day_already_claimed")
        | (
            "start_denied",
            "missing_occurrence" | "not_claimed" | "owner_mismatch" | "authority_revoked"
            | "stale_authority" | "outside_due_window",
        )
        | ("stale_completion", "not_started_or_owner_mismatch" | "authority_changed")
        | ("verified", "checked_in" | "not_checked_in" | "unknown")
        | ("authority_updated", "active" | "inactive")
        | ("schedule_updated", "auto_enabled" | "auto_disabled")
        | ("participation_updated", "enabled" | "disabled") => Some(detail),
        _ => None,
    }
}

fn read(
    store: Arc<FileStore>,
    data_dir: PathBuf,
    filters: Filters,
    before: Option<SortKey>,
) -> Reply {
    let registry = Registry::new(store.as_ref()).map_err(|_| unavailable())?;
    let accounts = registry.list().map_err(|_| unavailable())?;
    let keyword = filters.keyword.as_deref().map(|s| s.trim().to_lowercase());
    let outcome_codes: Vec<_> = filters
        .keyword_outcomes
        .as_deref()
        .into_iter()
        .flat_map(|s| s.split(','))
        .collect();
    // Never infer a current name from a provider, tenant label, or history text.
    // ID-only history stays readable if display metadata is unavailable, but a
    // keyword search must not return a false empty result for a missing name.
    let now = chrono::Utc::now().timestamp_millis();
    let labels: BTreeMap<_, _> = match directory::snapshot(
        store.as_ref(),
        &data_dir,
        &accounts,
        u64::try_from(now).unwrap_or(0),
    ) {
        Ok((rows, _)) => rows
            .into_iter()
            .filter_map(directory::DirectoryRow::into_enrollment_label)
            .collect(),
        Err(_) if keyword.is_none() => BTreeMap::new(),
        Err(_) => return Err(unavailable()),
    };
    let limit = filters.limit.unwrap_or(25);
    // Registry size and per-ledger retention are bounded. Keep at most one page
    // plus a lookahead in memory, not a full flattened copy of all accounts.
    let mut newest = BTreeMap::new();
    let mut matched_count = 0usize;
    for account in accounts {
        let id = account.id;
        let plugin_id = account.source_lock.id();
        if filters.account_id.as_ref().is_some_and(|a| a != &id)
            || filters.plugin_id.as_deref().is_some_and(|p| p != plugin_id)
        {
            continue;
        }
        let label = labels.get(&id);
        let account_matches = keyword.as_deref().is_none_or(|q| {
            [id.as_str(), plugin_id, label.map_or("", String::as_str)]
                .into_iter()
                .any(|s| s.to_lowercase().contains(q))
        });
        for event in checkin::history(store.as_ref(), &id, checkin::MAX_HISTORY)
            .map_err(|_| unavailable())?
        {
            let keyword_matches = account_matches
                || outcome_codes.contains(&event.outcome.as_str())
                || keyword.as_deref().is_some_and(|q| {
                    event.outcome.to_lowercase().contains(q)
                        || event
                            .occurrence_day
                            .as_deref()
                            .is_some_and(|d| d.contains(q))
                });
            if !filters.matches(&event) || !keyword_matches {
                continue;
            }
            // Count every matched retained event before cursor filtering, not
            // executions, successful claims or rewards. The next read may see
            // changes due to retention; this is not a frozen snapshot.
            matched_count += 1;
            let key = (event.at_utc_ms, id.clone(), event.seq);
            if before.as_ref().is_some_and(|cursor| &key >= cursor) {
                continue;
            }
            newest.insert(key, (plugin_id.to_owned(), event));
            if newest.len() > limit + 1 {
                newest.pop_first();
            }
        }
    }
    let has_more = newest.len() > limit;
    if has_more {
        newest.pop_first();
    }
    let next_cursor = if has_more {
        newest.first_key_value().map(|((ms, id, seq), _)| {
            serde_json::json!({
                "before_utc_ms": ms, "before_account_id": id, "before_seq": seq
            })
        })
    } else {
        None
    };
    let events: Vec<_> = newest.into_iter().rev().map(|((_, id, _), (plugin_id, event))| {
        serde_json::json!({"account_id": id, "current_plugin_id": plugin_id, "current_account_label": labels.get(&id), "reason_code": reason_code(&event), "event": event})
    }).collect();
    Ok(no_store(
        serde_json::json!({"events": events, "next_cursor": next_cursor,
        "retained_per_account": checkin::MAX_HISTORY, "matched_count": matched_count}),
    ))
}

pub(super) async fn page(state: &AppState, request: Request) -> Reply {
    let Query(filters) = Query::<Filters>::try_from_uri(request.uri()).map_err(|_| invalid())?;
    let before = filters.validate()?;
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    let permit = READER_SLOTS
        .try_acquire()
        .map_err(|_| error_response("Check-in history is busy", StatusCode::TOO_MANY_REQUESTS))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        read(store, data_dir, filters, before)
    })
    .await
    .map_err(|_| unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reason_projection_accepts_only_known_outcome_code_pairs() {
        let mut event = HistoryEvent {
            seq: 1,
            at_utc_ms: 100,
            trigger: Some(Trigger::Manual),
            occurrence_day: None,
            outcome: "already_claimed".into(),
            detail: Some("same_day_already_claimed".into()),
            actor: Some("private actor".into()),
        };
        assert_eq!(reason_code(&event), Some("same_day_already_claimed"));
        event.outcome = "confirmed".into();
        assert_eq!(reason_code(&event), None);
        event.detail = Some("untrusted upstream response".into());
        assert_eq!(reason_code(&event), None);
    }
}
