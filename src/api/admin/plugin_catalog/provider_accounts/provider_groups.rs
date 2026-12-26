//! Admin-defined provider grouping (A2A `GET/PUT /api/accounts/provider-groups`).
//!
//! This is a presentation-only settings document: it never changes routing or
//! credentials, so the store is a single bounded KV value. Providers that are
//! not assigned fall back to the implicit per-provider group the accounts page
//! already derives from the account list.

#[cfg(feature = "sqlite-kv")]
use serde::{Deserialize, Serialize};

#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::provider_accounts::{valid_provider, Refusal};
#[cfg(feature = "sqlite-kv")]
use crate::storage::FileStore;

#[allow(unused_imports)]
use super::*;

#[cfg(feature = "sqlite-kv")]
const KEY: &str = "plugin:provider-account-provider-groups:v1";
#[cfg(feature = "sqlite-kv")]
const MAX_GROUPS: usize = 64;
#[cfg(feature = "sqlite-kv")]
const MAX_NAME_CHARS: usize = 48;
#[cfg(feature = "sqlite-kv")]
const MAX_ASSIGNMENTS: usize = 512;
#[cfg(feature = "sqlite-kv")]
const ALLOWED_COLORS: &[&str] = &["blue", "emerald", "amber", "violet", "rose", "slate"];

#[cfg(feature = "sqlite-kv")]
fn default_color() -> String {
    "blue".to_owned()
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProviderGroup {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default = "default_color")]
    pub(crate) color: String,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProviderGroups {
    #[serde(default)]
    pub(crate) groups: Vec<ProviderGroup>,
    #[serde(default)]
    pub(crate) assignments: std::collections::BTreeMap<String, String>,
}

#[cfg(feature = "sqlite-kv")]
fn valid_group_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[cfg(feature = "sqlite-kv")]
fn normalize(mut settings: ProviderGroups) -> anyhow::Result<ProviderGroups> {
    anyhow::ensure!(settings.groups.len() <= MAX_GROUPS, Refusal::Input);
    let mut seen_ids = std::collections::HashSet::new();
    let mut seen_names = std::collections::HashSet::new();
    for group in &mut settings.groups {
        group.id = group.id.trim().to_owned();
        group.name = group.name.trim().to_owned();
        anyhow::ensure!(valid_group_id(&group.id), Refusal::Input);
        anyhow::ensure!(seen_ids.insert(group.id.clone()), Refusal::Input);
        let name_len = group.name.chars().count();
        anyhow::ensure!(
            (1..=MAX_NAME_CHARS).contains(&name_len) && !group.name.chars().any(char::is_control),
            Refusal::Input
        );
        anyhow::ensure!(seen_names.insert(group.name.to_lowercase()), Refusal::Input);
        if !ALLOWED_COLORS.contains(&group.color.as_str()) {
            group.color = default_color();
        }
    }
    anyhow::ensure!(
        settings.assignments.len() <= MAX_ASSIGNMENTS,
        Refusal::Input
    );
    let mut clean = std::collections::BTreeMap::new();
    for (provider, group_id) in settings.assignments {
        let provider = provider.trim().to_owned();
        let group_id = group_id.trim().to_owned();
        if group_id.is_empty() {
            continue;
        }
        anyhow::ensure!(valid_provider(&provider), Refusal::Input);
        // Assignments pointing at a removed group are dropped, not rejected.
        if seen_ids.contains(&group_id) {
            clean.insert(provider, group_id);
        }
    }
    settings.assignments = clean;
    Ok(settings)
}

#[cfg(feature = "sqlite-kv")]
pub(crate) fn load(store: &FileStore) -> anyhow::Result<ProviderGroups> {
    let raw = store.get::<ProviderGroups>(KEY)?.unwrap_or_default();
    normalize(raw)
}

#[cfg(feature = "sqlite-kv")]
fn save(
    store: &FileStore,
    settings: ProviderGroups,
    expected: Option<ProviderGroups>,
) -> anyhow::Result<ProviderGroups> {
    let validated = normalize(settings)?;
    store.mutate_with_replace_writes::<ProviderGroups, _>(KEY, move |prior| {
        if let Some(expected) = expected {
            anyhow::ensure!(
                normalize(prior.unwrap_or_default())? == expected,
                Refusal::Conflict
            );
        }
        Ok((validated, Vec::new()))
    })
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Update {
    Checked {
        expected: ProviderGroups,
        value: ProviderGroups,
    },
    Legacy(ProviderGroups),
}

pub(crate) async fn get(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let value = tokio::task::spawn_blocking(move || load(&store))
            .await
            .map_err(|_| registry_error(&anyhow::anyhow!("provider group task failed")))?
            .map_err(|error| registry_error(&error))?;
        ok_data(serde_json::to_value(value).map_err(|_| unavailable())?)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn put(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: Update = read_json(request, 128 * 1024).await?;
        let (value, expected) = match input {
            Update::Checked { expected, value } => (value, Some(expected)),
            Update::Legacy(value) => (value, None),
        };
        let store = state.alert_store.clone();
        let saved = tokio::task::spawn_blocking(move || save(&store, value, expected))
            .await
            .map_err(|_| registry_error(&anyhow::anyhow!("provider group task failed")))?
            .map_err(|error| registry_error(&error))?;
        ok_data(serde_json::to_value(saved).map_err(|_| unavailable())?)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_drops_orphan_assignments_and_defaults_color() {
        let settings: ProviderGroups = serde_json::from_value(json!({
            "groups": [
                {"id": "g1", "name": " Work ", "color": "not-a-color"},
                {"id": "g2", "name": "Personal"}
            ],
            "assignments": {
                "provider-a": "g1",
                "provider-b": "missing-group",
                "provider-c": ""
            }
        }))
        .unwrap();
        let clean = normalize(settings).unwrap();
        assert_eq!(clean.groups[0].name, "Work");
        assert_eq!(clean.groups[0].color, "blue");
        assert_eq!(clean.assignments.len(), 1);
        assert_eq!(
            clean.assignments.get("provider-a").map(String::as_str),
            Some("g1")
        );
    }

    #[test]
    fn normalize_rejects_duplicate_ids_and_names() {
        let dup_id: ProviderGroups = serde_json::from_value(json!({
            "groups": [
                {"id": "g1", "name": "One"},
                {"id": "g1", "name": "Two"}
            ]
        }))
        .unwrap();
        assert!(normalize(dup_id).is_err());
        let dup_name: ProviderGroups = serde_json::from_value(json!({
            "groups": [
                {"id": "g1", "name": "Same"},
                {"id": "g2", "name": "same"}
            ]
        }))
        .unwrap();
        assert!(normalize(dup_name).is_err());
    }

    #[test]
    fn save_round_trips_through_kv_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        let saved = save(
            &store,
            serde_json::from_value(json!({
                "groups": [{"id": "g1", "name": "Work", "color": "emerald"}],
                "assignments": {"provider-a": "g1"}
            }))
            .unwrap(),
            Some(ProviderGroups::default()),
        )
        .unwrap();
        assert!(save(
            &store,
            ProviderGroups::default(),
            Some(ProviderGroups::default())
        )
        .is_err());
        let loaded = load(&store).unwrap();
        assert_eq!(saved, loaded);
        assert_eq!(loaded.groups[0].color, "emerald");
    }
}
