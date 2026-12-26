//! Fixed ring of UTC observation days. Only a winning explicit daily usage
//! reading writes its slot, in the same transaction as the v1 receipt. Older
//! binaries still see their unchanged receipt; no account enumeration/backfill.
use super::{window_readings, UsageReceipt};
use serde_json::{json, Value};

pub(super) const DAYS: u64 = 14;
const DAY_MS: u64 = 86_400_000;

pub(super) fn slot(ms: u64) -> u64 {
    (ms / DAY_MS) % DAYS
}

pub(super) fn key(id: &str, slot: u64) -> String {
    format!("plugin:provider-account-daily-history:v1:{slot}:{id}")
}

/// Compare and write in one storage transaction; a late loser cannot replace
/// either the latest window record or a historical observation.
pub(super) fn save(
    store: &crate::storage::FileStore,
    id: &str,
    receipt: UsageReceipt,
    windows: Vec<Value>,
    daily: Option<Value>,
) -> anyhow::Result<UsageReceipt> {
    let window_key = window_readings::key(id);
    let history_key = key(id, slot(receipt.checked_at_ms));
    store.mutate_with_replace_writes::<UsageReceipt, _>(&super::usage_receipt_key(id), move |old| {
        if let Some(old) = old {
            if !receipt.newer_than(&old) {
                return Ok((old, Vec::new()));
            }
        }
        let detail =
            window_readings::WindowReceipt::new(receipt.clone(), windows).with_daily(daily.clone());
        let mut writes = vec![(window_key, serde_json::to_value(detail)?)];
        if let Some(row) = daily {
            writes.push((history_key, row));
        }
        Ok((receipt, writes))
    })
}

// Inputs have already passed scope and retention checks. Use the same
// start-first winner rule as UsageReceipt; a slow older query cannot replace
// a later-started query just because its response arrived last.
pub(super) fn merge(records: &mut Vec<Value>, row: Value) {
    let stamp = |r: &Value| (r["started_at_ms"].as_u64(), r["checked_at_ms"].as_u64());
    let day = |r: &Value| r["checked_at_ms"].as_u64().map(|t| t / DAY_MS);
    if let Some(old) = records.iter_mut().find(|old| day(old) == day(&row)) {
        if stamp(&row) > stamp(old) {
            *old = row;
        }
    } else {
        records.push(row);
    }
}

pub(super) fn matches(
    row: &Value,
    id: &str,
    tenant: &str,
    provider: &str,
    generation: u64,
    now: u64,
    index: u64,
) -> bool {
    let (Some(start), Some(checked)) =
        (row["started_at_ms"].as_u64(), row["checked_at_ms"].as_u64())
    else {
        return false;
    };
    if checked > now || now / DAY_MS - checked / DAY_MS >= DAYS || slot(checked) != index {
        return false;
    }
    let summary = UsageReceipt::project(generation, start, checked, &json!({"supported":true}));
    let window = json!({"window":"daily","used":row["used"],"unit":row["unit"],"resetsAt":row["resets_at_ms"]});
    window_readings::daily_usage(&json!({"windows":[window]}), id, tenant, provider, &summary)
        .as_ref()
        == Some(row)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_and_job_receipts_merge_by_start_not_completion_time() {
        let row = |start, checked, used| json!({"started_at_ms":start, "checked_at_ms":checked, "used":used});
        let winner = row(15, 18, 0);
        let mut rows = vec![winner.clone()];
        merge(&mut rows, row(12, 25, 9));
        merge(&mut rows, row(15, 18, 5));
        assert_eq!(rows, vec![winner]);
        merge(&mut rows, row(16, 20, 1));
        merge(&mut rows, row(DAY_MS, DAY_MS + 10, 3));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["used"], 1);
        assert_eq!(rows[1]["used"], 3);
    }
    #[test]
    fn winner_only_updates_its_slot_without_erasing_previous_days() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        let at = DAY_MS * 20_000;
        let persist = |start, checked, amount| {
            let summary = UsageReceipt::project(1, start, checked, &json!({"supported":true}));
            let window =
                json!({"window":"daily","used":amount,"unit":"credits","resetsAt":checked+100});
            let daily = window_readings::daily_usage(
                &json!({"windows":[&window]}),
                "a",
                "t",
                "p",
                &summary,
            );
            save(&store, "a", summary, vec![window], daily).unwrap()
        };
        persist(at, at + 1, 8);
        persist(at + 2, at + 3, 9);
        let winner = persist(at + 1, at + 4, 100);
        assert_eq!(winner.checked_at_ms, at + 3);
        persist(at + DAY_MS, at + DAY_MS + 1, 0);
        let read = |day| store.get::<Value>(&key("a", slot(day))).unwrap().unwrap();
        assert_eq!(read(at)["used"], 9);
        assert_eq!(read(at + DAY_MS)["used"], 0);
        persist(at + DAY_MS * DAYS, at + DAY_MS * DAYS + 1, 7);
        assert_eq!(read(at)["used"], 7);
        assert_eq!(read(at + DAY_MS)["used"], 0);
    }

    #[test]
    fn exact_scoped_period_and_fixed_ring() {
        let checked = DAY_MS * 80 + 42;
        let row = json!({"account_id":"a","tenant_id":"t","provider":"p","generation":4,
            "checked_at_ms":checked,"started_at_ms":checked-1,"resets_at_ms":checked+42,"used":0,"unit":"credits"});
        let valid = |r: &Value, now| matches(r, "a", "t", "p", 4, now, slot(checked));
        assert!(valid(&row, checked));
        assert!(valid(&row, (80 + DAYS) * DAY_MS - 1));
        assert!(!valid(&row, (80 + DAYS) * DAY_MS));
        assert!(!valid(&row, checked - 1));
        assert_eq!(slot(checked), slot(checked + DAYS * DAY_MS));
        assert_eq!(slot(checked), slot(checked + 1));
        assert!(!matches(
            &row,
            "a",
            "t",
            "p",
            4,
            checked,
            (slot(checked) + 1) % DAYS
        ));
        for (k, v) in [
            ("account_id", json!("other")),
            ("tenant_id", json!("other")),
            ("provider", json!("other")),
            ("generation", json!(5)),
            ("token", json!("hidden")),
            ("used", json!(-1)),
            ("unit", json!("secret")),
            ("resets_at_ms", json!(checked)),
        ] {
            let mut changed = row.clone();
            changed[k] = v;
            assert!(!valid(&changed, checked));
        }
    }
}
