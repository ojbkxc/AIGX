//! Latency metadata for administrative probes, not purchase or usage evidence.
use super::Channel;
use crate::storage::FileStore;

pub(super) fn same_probe_target(source: &Channel, current: &Channel) -> bool {
    source.id == current.id
        && source.created_at == current.created_at
        && source.channel_type == current.channel_type
        && source.base_url == current.base_url
        && source.account_id == current.account_id
        && source.effective_models() == current.effective_models()
        && source.model_mapping == current.model_mapping
        && source.api_key == current.api_key
        && source.quirks.headers == current.quirks.headers
        && source.quirks.url_suffix == current.quirks.url_suffix
        && source.quirks.vertex_project == current.quirks.vertex_project
        && source.quirks.vertex_location == current.quirks.vertex_location
        && source
            .api_keys
            .iter()
            .map(|k| (&k.id, &k.secret, &k.status))
            .eq(current
                .api_keys
                .iter()
                .map(|k| (&k.id, &k.secret, &k.status)))
}

#[derive(Debug, thiserror::Error)]
#[error("stale channel probe observation")]
struct StaleProbe;

pub(super) fn persist(
    store: &FileStore,
    observed: Channel,
    started_at: i64,
    updated_at: i64,
    latency_ms: u64,
) -> anyhow::Result<bool> {
    let key = format!("channel:{}", observed.id);
    let patch = move |raw: Option<serde_json::Value>| -> anyhow::Result<serde_json::Value> {
        let mut raw = raw.ok_or(StaleProbe)?;
        let current: Channel = serde_json::from_value(raw.clone())?;
        if !same_probe_target(&observed, &current)
            || current
                .test_time
                .is_some_and(|previous| previous >= started_at)
        {
            return Err(StaleProbe.into());
        }
        let row = raw
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid stored channel row"))?;
        row.insert("response_time".into(), serde_json::Value::from(latency_ms));
        row.insert("test_time".into(), serde_json::Value::from(started_at));
        row.insert(
            "updated_at".into(),
            serde_json::Value::from(current.updated_at.max(updated_at)),
        );
        Ok(raw)
    };
    #[cfg(feature = "sqlite-kv")]
    let result = store.mutate_with_writes(&key, move |raw| Ok((patch(raw)?, Vec::new())));
    #[cfg(not(feature = "sqlite-kv"))]
    let result = store.mutate(&key, patch);
    match result {
        Ok(_) => Ok(true),
        Err(error) if error.is::<StaleProbe>() => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn late_probe_preserves_current_metadata_and_never_recreates_the_row() {
        let temp = tempfile::TempDir::new().unwrap();
        let store = FileStore::new(temp.path().to_path_buf());
        let key = "channel:probe";
        let mut edited = json!({
            "id": "probe", "name": "original", "created_at": 1,
            "base_url": "https://probe.example", "models": ["m"],
        });
        let observed: Channel = serde_json::from_value(edited.clone()).unwrap();
        edited["name"] = json!("operator edit");
        edited["updated_at"] = json!(99);
        edited["future_metadata"] = json!({"keep": true});
        store.put(key, &edited).unwrap();

        assert!(persist(&store, observed.clone(), 10, 15, 130).unwrap());
        assert!(!persist(&store, observed.clone(), 9, 22, 550).unwrap());
        assert!(!persist(&store, observed.clone(), 10, 23, 650).unwrap());
        edited["response_time"] = json!(130);
        edited["test_time"] = json!(10);
        assert_eq!(store.get::<Value>(key).unwrap(), Some(edited.clone()));

        let mut changed = edited.clone();
        changed["quirks"] = json!({"url_suffix": "fixture=true"});
        store.put(key, &changed).unwrap();
        assert!(!persist(&store, observed.clone(), 11, 22, 550).unwrap());
        assert_eq!(store.get::<Value>(key).unwrap(), Some(changed));

        store.delete(key).unwrap();
        assert!(!persist(&store, observed.clone(), 11, 22, 550).unwrap());
        assert!(store.get::<Value>(key).unwrap().is_none());

        edited["base_url"] = json!("https://replacement.example");
        store.put(key, &edited).unwrap();
        assert!(!persist(&store, observed, 12, 22, 550).unwrap());
        assert_eq!(store.get::<Value>(key).unwrap(), Some(edited));
    }
}
