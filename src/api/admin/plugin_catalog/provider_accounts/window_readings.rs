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
    pub(super) fn matching(self, summary: &UsageReceipt) -> Vec<Value> {
        if summary.supported && self.summary == *summary {
            project_rows(&self.windows, true)
        } else {
            Vec::new()
        }
    }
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
            if raw["unlimited"] == true {
                out.insert("unlimited".into(), true.into());
            }
            if out.is_empty() {
                return None;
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
