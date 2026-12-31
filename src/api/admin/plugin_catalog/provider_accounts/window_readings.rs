//! Fixed-field account quota window receipts, independent of customer billing.
//! Keep the v1 balance record readable by older servers; its companion is
//! replaced in the same transaction and only joined to the exact winning read.
use std::collections::HashMap;

use super::UsageReceipt;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(super) fn key(id: &str) -> String {
    format!("plugin:provider-account-window-readings:v1:{id}")
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WindowReceipt {
    summary: UsageReceipt,
    windows: Vec<Value>,
}

impl WindowReceipt {
    pub(super) fn new(summary: UsageReceipt, windows: Vec<Value>) -> Self {
        Self { summary, windows }
    }
    // Retain only the one scoped, explicit reading in the already bounded
    // window record. Old readers ignore this optional internal row field.
    pub(super) fn with_daily(mut self, daily: Option<Value>) -> Self {
        if let (Some(row), Some(value)) = (
            self.windows.iter_mut().find(|r| r["window"] == "daily"),
            daily,
        ) {
            row["saved_daily_usage"] = value;
        }
        self
    }
    pub(super) fn daily(
        &self,
        id: &str,
        tenant: &str,
        provider: &str,
        generation: u64,
        summary: &UsageReceipt,
    ) -> Option<Value> {
        if self.summary != *summary || !summary.supported || generation != summary.generation {
            return None;
        }
        let row = self.windows.iter().find(|r| r["window"] == "daily")?;
        let v = row.get("saved_daily_usage")?;
        if v["account_id"] != id
            || v["tenant_id"] != tenant
            || v["provider"] != provider
            || v["generation"].as_u64() != Some(summary.generation)
            || v["checked_at_ms"].as_u64() != Some(summary.checked_at_ms)
            || v["started_at_ms"].as_u64() != Some(summary.started_at_ms)
        {
            return None;
        }
        let mut counter = row.as_object()?.clone();
        counter.remove("saved_daily_usage");
        let output = daily_usage(
            &serde_json::json!({"windows":[counter]}),
            id,
            tenant,
            provider,
            summary,
        )?;
        (output == *v).then_some(output)
    }
    pub(super) fn matching(self, summary: &UsageReceipt) -> Vec<Value> {
        if summary.supported && self.summary == *summary {
            project_rows(&self.windows, true)
        } else {
            Vec::new()
        }
    }
}

// No balance subtraction: credits may be added, expire or reset. Only a
// provider-reported, non-grouped daily counter can establish measured usage.
pub(super) fn daily_usage(
    usage: &Value,
    id: &str,
    tenant: &str,
    provider: &str,
    summary: &UsageReceipt,
) -> Option<Value> {
    let rows = usage["windows"].as_array()?;
    if !summary.supported
        || rows.len() > 64
        || summary.started_at_ms == 0
        || summary.checked_at_ms < summary.started_at_ms
    {
        return None;
    }
    let mut daily = rows.iter().filter(|r| r["window"] == "daily");
    let r = daily.next()?;
    if daily.next().is_some()
        || !r.as_object()?.keys().all(|k| {
            matches!(
                k.as_str(),
                "window"
                    | "used"
                    | "unit"
                    | "resetsAt"
                    | "limit"
                    | "remaining"
                    | "remainingPercent"
                    | "unlimited"
            )
        })
        || r.get("unlimited")
            .is_some_and(|v| v.as_bool() != Some(false))
    {
        return None;
    }
    let amount = r["used"].as_number()?;
    let numeric = amount.as_f64()?;
    let unit = r["unit"].as_str()?;
    let resets = r["resetsAt"].as_u64()?;
    if !(0.0..=9_007_199_254_740_991.0).contains(&numeric)
        || resets <= summary.checked_at_ms
        || r.get("limit").is_some_and(|v| {
            v.as_f64()
                .is_none_or(|limit| !limit.is_finite() || numeric > limit)
        })
        || resets > 8_640_000_000_000_000
        || !matches!(
            unit,
            "USD" | "CNY" | "EUR" | "credits" | "points" | "tokens" | "requests" | "积分"
        )
    {
        return None;
    }
    Some(
        serde_json::json!({"account_id":id,"tenant_id":tenant,"provider":provider,"generation":summary.generation,
        "started_at_ms":summary.started_at_ms,"checked_at_ms":summary.checked_at_ms,"resets_at_ms":resets,"used":amount,"unit":unit}),
    )
}

pub(super) fn project(result: &Value) -> Vec<Value> {
    let Some(rows) = result["usage"]["windows"].as_array() else {
        return Vec::new();
    };
    if result["supported"] != true {
        return Vec::new();
    }
    project_rows(rows, false)
}

fn project_rows(rows: &[Value], stored: bool) -> Vec<Value> {
    let mut groups = HashMap::new();
    // No provider-supplied free text, keys, arbitrary model names or payloads.
    // Keep the original row order, including distinct windows of the same kind.
    rows.iter()
        .take(64)
        .filter_map(|raw| {
            let code = raw["window"].as_str()?;
            if !matches!(
                code,
                "5h" | "daily" | "weekly" | "monthly" | "mcp_daily" | "mcp_weekly" | "mcp_monthly"
            ) {
                return None;
            }
            let mut out = serde_json::Map::new();
            for field in ["remaining", "limit", "used", "remainingPercent"] {
                if let Some(n) = raw[field].as_number() {
                    if field != "remainingPercent"
                        || n.as_f64().is_some_and(|v| (0.0..=100.0).contains(&v))
                    {
                        out.insert(field.into(), Value::Number(n.clone()));
                    }
                }
            }
            // The live reset check also accepts a numeric percentage string.
            // Persist a bounded number only, never the provider's original text.
            if let Some(percent) = raw["remainingPercent"]
                .as_str()
                .and_then(|s| s.trim().parse::<f64>().ok())
                .filter(|v| (0.0..=100.0).contains(v))
            {
                out.insert("remainingPercent".into(), Value::from(percent));
            }
            if out.is_empty() && raw["unlimited"] != true {
                return None;
            }
            // A projection must not turn an excluded window into a positive
            // reset signal. Keep exclusion flags, drop free-form metadata.
            for flag in ["aside", "countdownActive", "unlimited"] {
                if raw.get(flag).is_some_and(|v| v.as_bool() != Some(false)) {
                    out.insert(flag.into(), true.into());
                }
            }
            if let Some(ms) = raw["resetsAt"].as_u64() {
                if (1_000_000_000_000..=8_640_000_000_000_000).contains(&ms) {
                    out.insert("resetsAt".into(), ms.into());
                }
            }
            if let Some(unit) = raw["unit"].as_str() {
                if matches!(
                    unit,
                    "USD"
                        | "CNY"
                        | "EUR"
                        | "credits"
                        | "points"
                        | "tokens"
                        | "requests"
                        | "积分"
                        | "%"
                ) {
                    out.insert("unit".into(), unit.into());
                }
            }
            let group = if stored {
                raw["groupIndex"].as_u64().filter(|n| (1..=64).contains(n))
            } else {
                raw["group"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .map(|name| {
                        let next = groups.len() as u64 + 1;
                        *groups.entry(name).or_insert(next)
                    })
            };
            if let Some(group) = group {
                out.insert("groupIndex".into(), group.into());
            }
            out.insert("window".into(), code.into());
            Some(Value::Object(out))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn daily_counter_requires_one_complete_ungrouped_unit_bearing_day() {
        let day =
            json!({"window":"daily","used":0,"unit":"credits","resetsAt":1_800_080_000_000u64});
        let summary = UsageReceipt::project(
            2,
            1_800_000_000_000,
            1_800_000_001_000,
            &json!({"supported":true,"usage":{}}),
        );
        let read = |rows: Value| daily_usage(&json!({"windows":rows}), "a", "t", "p", &summary);
        let good = read(json!([day,{"window":"weekly","used":100}])).unwrap();
        assert_eq!(good["used"], 0);
        assert_eq!(good["generation"], 2);
        assert_eq!(good["tenant_id"], "t");
        let stored = WindowReceipt::new(summary.clone(), vec![day.clone()]).with_daily(Some(good));
        assert_eq!(stored.daily("a", "t", "p", 2, &summary).unwrap()["used"], 0);
        for (id, tenant, provider, generation) in [
            ("b", "t", "p", 2),
            ("a", "u", "p", 2),
            ("a", "t", "q", 2),
            ("a", "t", "p", 3),
        ] {
            assert!(stored
                .daily(id, tenant, provider, generation, &summary)
                .is_none());
        }
        let mut stale = summary.clone();
        stale.checked_at_ms += 1;
        assert!(stored.daily("a", "t", "p", 2, &stale).is_none());
        assert!(WindowReceipt::new(summary.clone(), vec![day.clone()])
            .daily("a", "t", "p", 2, &summary)
            .is_none());
        assert!(stored.windows[0].get("saved_daily_usage").is_some());
        assert!(stored.matching(&summary)[0]
            .get("saved_daily_usage")
            .is_none());
        assert!(read(json!([day, day])).is_none());
        assert!(read(json!([{"window":"daily","remaining":9}])).is_none());
        for (key, bad) in [
            ("used", json!(-1)),
            ("used", json!("3")),
            ("unit", json!("%")),
            ("group", json!("project")),
            ("model", json!("model")),
            ("limit", json!(-1)),
            ("unlimited", json!("false")),
            ("unlimited", json!(true)),
            ("resetsAt", json!(1_800_000_000_000u64)),
        ] {
            let mut changed = day.clone();
            changed[key] = bad;
            assert!(read(json!([changed])).is_none());
        }
        let mut rows = vec![json!({"window":"weekly"}); 65];
        rows[0] = day;
        assert!(read(json!(rows)).is_none());
    }

    #[test]
    fn keeps_zero_and_multiple_cycles_not_labels_or_unknown_strings() {
        let result = json!({"supported":true,"usage":{"windows":[
            {"window":"daily","group":"private-label","remaining":0,"unit":"credits","private":"do-not-persist"},
            {"window":"weekly","group":"private-label","remainingPercent":72.5,"resetsAt":1_800_000_000_000u64},
            {"window":"private","remaining":8},
            {"window":"daily","remainingPercent":110,"label":"private"}
        ]}});
        let windows = project(&result);
        assert_eq!(windows.len(), 2);
        assert_eq!(
            windows[0],
            json!({"window":"daily","groupIndex":1,"remaining":0,"unit":"credits"})
        );
        assert_eq!(windows[1]["remainingPercent"], 72.5);
        assert_eq!(windows[1]["groupIndex"], 1);
        assert!(!serde_json::to_string(&windows).unwrap().contains("private"));
        let total = UsageReceipt::project(
            2,
            3,
            4,
            &json!({"supported":true,"usage":{"totalLeft":0,"unit":"credits"}}),
        );
        assert_eq!(total.balance.and_then(|n| n.as_u64()), Some(0));
        let receipt = UsageReceipt::project(2, 3, 4, &result);
        let sidecar = WindowReceipt::new(receipt.clone(), windows.clone());
        assert_eq!(sidecar.clone().matching(&receipt), windows);
        assert!(sidecar
            .matching(&UsageReceipt::project(3, 3, 4, &result))
            .is_empty());
        assert!(project(&json!({"supported":false,"usage":result["usage"]})).is_empty());
    }
}
