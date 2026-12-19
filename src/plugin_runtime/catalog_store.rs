//! Process-wide, bounded model-catalog snapshots shared by provider-auth
//! model sync (`invoke_provider_auth` auto-publish) and the `catalog.get` host
//! call. Snapshots are in-memory only: a process restart drops them and the
//! next successful `models.list`/`models.refresh` repopulates them.

#![allow(clippy::collapsible_if)]
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

const MAX_ACCOUNTS_PER_PROVIDER: usize = 64;
const MAX_PROVIDERS: usize = 64;
const MAX_VALUE_BYTES: usize = 256 * 1024;
const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
struct CatalogStore {
    accounts: HashMap<(String, String), Value>,
    providers: HashMap<String, Value>,
    total_bytes: usize,
}

fn store() -> &'static Mutex<CatalogStore> {
    static STORE: OnceLock<Mutex<CatalogStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(CatalogStore::default()))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
}

/// Validate a `{models:[...], meta:{remote:true, refreshed_at:i64}}` snapshot.
pub fn valid_catalog_snapshot(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let Some(models) = object.get("models").and_then(Value::as_array) else {
        return false;
    };
    if models.len() > 4096 {
        return false;
    }
    if models.iter().any(|model| {
        model
            .get("id")
            .and_then(Value::as_str)
            .is_none_or(|id| id.trim().is_empty() || id.len() > 512)
    }) {
        return false;
    }
    let Some(meta) = object.get("meta").and_then(Value::as_object) else {
        return false;
    };
    if meta.get("remote").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    meta.get("refreshed_at")
        .and_then(Value::as_i64)
        .is_some_and(|at| at >= 0)
}

/// Store one account's model snapshot and update the provider-level latest
/// snapshot. Returns `false` when the snapshot is invalid or exceeds bounds.
pub fn save_catalog_snapshot(provider: &str, account: &str, value: Value) -> bool {
    if !valid_id(provider) || !valid_id(account) || !valid_catalog_snapshot(&value) {
        return false;
    }
    let bytes = value.to_string().len();
    if bytes > MAX_VALUE_BYTES {
        return false;
    }
    let Ok(mut inner) = store().lock() else {
        return false;
    };
    let key = (provider.to_string(), account.to_string());
    let previous = inner
        .accounts
        .get(&key)
        .map(|old| old.to_string().len())
        .unwrap_or(0);
    let provider_count = inner
        .accounts
        .keys()
        .filter(|(item, _)| item == provider)
        .count();
    if !inner.accounts.contains_key(&key) && provider_count >= MAX_ACCOUNTS_PER_PROVIDER {
        return false;
    }
    if !inner.providers.contains_key(provider) && inner.providers.len() >= MAX_PROVIDERS {
        return false;
    }
    let next_total = inner
        .total_bytes
        .saturating_sub(previous)
        .saturating_add(bytes);
    if next_total > MAX_TOTAL_BYTES {
        return false;
    }
    inner.total_bytes = next_total;
    inner.accounts.insert(key, value.clone());
    inner.providers.insert(provider.to_string(), value);
    true
}

/// Return the stored snapshot for one provider account.
pub fn catalog_snapshot(provider: &str, account: &str) -> Option<Value> {
    let inner = store().lock().ok()?;
    inner
        .accounts
        .get(&(provider.to_string(), account.to_string()))
        .cloned()
}

/// Return the latest provider-level snapshot (used by plugins without
/// `catalog.accounts.v1`).
pub fn provider_catalog(provider: &str) -> Option<Value> {
    let inner = store().lock().ok()?;
    inner.providers.get(provider).cloned()
}

/// Store a provider-level catalog snapshot directly (must be a valid snapshot).
pub fn save_provider_catalog(provider: &str, value: Value) -> bool {
    if !valid_id(provider) || !valid_catalog_snapshot(&value) {
        return false;
    }
    let bytes = value.to_string().len();
    if bytes > MAX_VALUE_BYTES {
        return false;
    }
    let Ok(mut inner) = store().lock() else {
        return false;
    };
    let previous = inner
        .providers
        .get(provider)
        .map(|old| old.to_string().len())
        .unwrap_or(0);
    if !inner.providers.contains_key(provider) && inner.providers.len() >= MAX_PROVIDERS {
        return false;
    }
    let next_total = inner
        .total_bytes
        .saturating_sub(previous)
        .saturating_add(bytes);
    if next_total > MAX_TOTAL_BYTES {
        return false;
    }
    inner.total_bytes = next_total;
    inner.providers.insert(provider.to_string(), value);
    true
}

/// Publish a successful `models.list`/`models.refresh` result when it carries
/// a complete remote catalog snapshot. Returns `true` when stored.
pub fn publish_models_result(provider: &str, account: &str, result: &Value) -> bool {
    let Some(object) = result.as_object() else {
        return false;
    };
    if object.get("refreshed").and_then(Value::as_bool) == Some(false) {
        return false;
    }
    let snapshot = if object.contains_key("models") && object.contains_key("meta") {
        if object.get("refreshed").and_then(Value::as_bool) == Some(true) {
            if let Some(count) = object.get("count").and_then(Value::as_u64) {
                let models_len = object
                    .get("models")
                    .and_then(Value::as_array)
                    .map(|models| models.len() as u64);
                if models_len != Some(count) {
                    return false;
                }
            }
        }
        json!({
            "models": object.get("models").cloned().unwrap_or(Value::Null),
            "meta": object.get("meta").cloned().unwrap_or(Value::Null),
        })
    } else {
        return false;
    };
    if !valid_catalog_snapshot(&snapshot) {
        return false;
    }
    let stored = save_catalog_snapshot(provider, account, snapshot);
    if !stored && valid_id(provider) {
        // Still keep the provider-level view for catalog.get when the account
        // snapshot could not be stored (e.g. per-provider cap).
        let _ = save_provider_catalog(
            provider,
            json!({
                "models": object.get("models").cloned().unwrap_or(Value::Null),
                "meta": object.get("meta").cloned().unwrap_or(Value::Null),
            }),
        );
    }
    stored
}

/// Clear all catalog snapshots (test helper).
pub fn clear_catalog_store() {
    if let Ok(mut inner) = store().lock() {
        inner.accounts.clear();
        inner.providers.clear();
        inner.total_bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(at: i64) -> Value {
        json!({
            "models": [{"id": "demo-model"}],
            "meta": {"remote": true, "refreshed_at": at}
        })
    }

    #[test]
    fn snapshots_validate_and_store() {
        assert!(!valid_catalog_snapshot(&json!({"models": []})));
        assert!(!valid_catalog_snapshot(&json!({
            "models": [], "meta": {"remote": false, "refreshed_at": 1}
        })));
        assert!(save_catalog_snapshot(
            "provider-a-store",
            "acc-1",
            snapshot(10)
        ));
        assert_eq!(
            catalog_snapshot("provider-a-store", "acc-1"),
            Some(snapshot(10))
        );
        assert_eq!(provider_catalog("provider-a-store"), Some(snapshot(10)));
        assert!(catalog_snapshot("provider-a-store", "missing").is_none());
    }

    #[test]
    fn publish_models_result_skips_failed_and_partial_results() {
        assert!(!publish_models_result(
            "provider-b-publish",
            "acc-1",
            &json!({"refreshed": false, "models": [], "meta": {"remote": true, "refreshed_at": 1}})
        ));
        assert!(!publish_models_result(
            "provider-b-publish",
            "acc-1",
            &json!({"refreshed": true, "count": 1})
        ));
        assert!(!publish_models_result(
            "provider-b-publish",
            "acc-1",
            &json!({
                "refreshed": true,
                "count": 2,
                "models": [{"id": "only-one"}],
                "meta": {"remote": true, "refreshed_at": 1}
            })
        ));
        assert!(publish_models_result(
            "provider-b-publish",
            "acc-1",
            &snapshot(20)
        ));
        assert_eq!(
            catalog_snapshot("provider-b-publish", "acc-1"),
            Some(snapshot(20))
        );
    }
}
