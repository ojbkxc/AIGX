//! Magpie community catalog feed parsing, normalization and KV snapshot store.
//!
//! AIGX does not include a Magpie script host on this branch, so the catalog is
//! read-only metadata: every entry is marked `blocked_reason =
//! "script_host_unavailable"` and `aigx_install_supported = false`. No entry is
//! ever installed or executed from this module.
//!
//! Parsing is bounded on purpose: the remote feed mirrors third-party metadata
//! (including large base64 icon data URIs and unbounded summaries), so every
//! field is length-checked, text is trimmed/truncated, and entries missing the
//! required identity fields are skipped and counted in `omitted`.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Fixed, compile-time remote feed. The API never accepts a caller-supplied URL.
pub(crate) const FEED_URL: &str =
    "https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json";
/// Single KV key holding the normalized snapshot in `AppState::alert_store`.
pub(crate) const KV_KEY: &str = "plugin_magpie_catalog:v1";

/// Maximum accepted remote response bytes (streamed and enforced by the API).
pub(crate) const MAX_FEED_BYTES: usize = 8 * 1024 * 1024;
/// Maximum serialized snapshot bytes accepted for one KV value.
pub(crate) const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;
/// Maximum raw `entries` array length in one feed.
pub(crate) const MAX_ENTRIES: usize = 2000;

pub(crate) const MAX_NAME_BYTES: usize = 180;
pub(crate) const MAX_VERSION_BYTES: usize = 80;
pub(crate) const MAX_PUBLISHER_BYTES: usize = 64;
pub(crate) const MAX_SOURCE_BYTES: usize = 512;
pub(crate) const MAX_SELECTOR_BYTES: usize = 512;
pub(crate) const MAX_LABEL_BYTES: usize = 256;
pub(crate) const MAX_KIND_BYTES: usize = 32;
pub(crate) const MAX_REPOSITORY_BYTES: usize = 256;
pub(crate) const MAX_REPOSITORY_URL_BYTES: usize = 512;
pub(crate) const MAX_UNAVAILABLE_REASON_BYTES: usize = 512;
pub(crate) const MAX_ICON_URL_BYTES: usize = 512;
pub(crate) const MAX_METADATA_BYTES: usize = 128;

pub(crate) const MAX_PROVIDERS: usize = 64;
pub(crate) const MAX_PROVIDER_BYTES: usize = 128;

pub(crate) const MAX_SUMMARY_LANGS: usize = 8;
pub(crate) const MAX_SUMMARY_KEY_BYTES: usize = 32;
pub(crate) const MAX_SUMMARY_VALUE_BYTES: usize = 4096;

/// Honest runtime blocker: AIGX has no Magpie script host.
pub(crate) const BLOCKED_REASON: &str = "script_host_unavailable";
/// Message carried in `runtime.message` for the current AIGX build.
pub(crate) const RUNTIME_MESSAGE: &str =
    "AIGX does not provide a Magpie script host; catalog entries are read-only and cannot be installed or enabled.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Tier {
    Official,
    Recommended,
    Community,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Counts {
    pub(crate) total: usize,
    pub(crate) official: usize,
    pub(crate) recommended: usize,
    pub(crate) community: usize,
    pub(crate) installable: usize,
}

impl Counts {
    fn from_entries(entries: &[Entry]) -> Self {
        let mut counts = Self {
            total: entries.len(),
            ..Self::default()
        };
        for entry in entries {
            match entry.tier {
                Tier::Official => counts.official += 1,
                Tier::Recommended => counts.recommended += 1,
                Tier::Community => counts.community += 1,
            }
            if entry.installable {
                counts.installable += 1;
            }
        }
        counts
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct RuntimeStatus {
    pub(crate) available: bool,
    pub(crate) reason: String,
    pub(crate) message: String,
}

impl RuntimeStatus {
    pub(crate) fn unavailable() -> Self {
        Self {
            available: false,
            reason: BLOCKED_REASON.to_owned(),
            message: RUNTIME_MESSAGE.to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) label: String,
    pub(crate) version: String,
    pub(crate) providers: Vec<String>,
    pub(crate) source: String,
    pub(crate) selector: Option<String>,
    pub(crate) publisher: String,
    pub(crate) tier: Tier,
    pub(crate) kind: String,
    pub(crate) installable: bool,
    pub(crate) unavailable_reason: Option<String>,
    pub(crate) repository: Option<String>,
    pub(crate) repository_url: Option<String>,
    pub(crate) stars: Option<u64>,
    pub(crate) downloads: Option<u64>,
    pub(crate) summary: BTreeMap<String, String>,
    pub(crate) icon_url: Option<String>,
    pub(crate) blocked_reason: String,
    pub(crate) aigx_install_supported: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Snapshot {
    pub(crate) schema: u8,
    pub(crate) source: String,
    pub(crate) fetched_at_utc_ms: u64,
    pub(crate) updated_at: Option<String>,
    pub(crate) last_synced_at: Option<String>,
    pub(crate) policy_revision: Option<String>,
    pub(crate) counts: Counts,
    pub(crate) omitted: usize,
    pub(crate) runtime: RuntimeStatus,
    pub(crate) entries: Vec<Entry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ParseError {
    InvalidJson,
    NotObject,
    UnsupportedSchema,
    EntriesNotArray,
    TooManyEntries,
    SnapshotTooLarge,
}

/// Empty snapshot used before the first successful refresh (`fetched_at_utc_ms`
/// is 0 to make "never fetched" explicit).
pub(crate) fn empty_snapshot() -> Snapshot {
    Snapshot {
        schema: 1,
        source: FEED_URL.to_owned(),
        fetched_at_utc_ms: 0,
        updated_at: None,
        last_synced_at: None,
        policy_revision: None,
        counts: Counts::default(),
        omitted: 0,
        runtime: RuntimeStatus::unavailable(),
        entries: Vec::new(),
    }
}

pub(crate) fn parse_feed(bytes: &[u8], fetched_at_utc_ms: u64) -> Result<Snapshot, ParseError> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| ParseError::InvalidJson)?;
    let feed = value.as_object().ok_or(ParseError::NotObject)?;
    if feed.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err(ParseError::UnsupportedSchema);
    }
    let raw_entries = feed
        .get("entries")
        .and_then(Value::as_array)
        .ok_or(ParseError::EntriesNotArray)?;
    if raw_entries.len() > MAX_ENTRIES {
        return Err(ParseError::TooManyEntries);
    }

    // The community feed routinely lists several forks/repos under the same
    // plugin `name` (different `source`, e.g. multiple `magpie-marvis` repos).
    // Keep every entry: duplicate names get a deterministic `name|source` id.
    let mut parsed = Vec::with_capacity(raw_entries.len());
    let mut omitted = 0_usize;
    for raw in raw_entries {
        match parse_entry(raw) {
            Some(entry) => parsed.push(entry),
            None => omitted += 1,
        }
    }
    let mut name_counts: BTreeMap<String, usize> = BTreeMap::new();
    for entry in &parsed {
        *name_counts.entry(entry.name.clone()).or_insert(0) += 1;
    }
    let mut entries = Vec::with_capacity(parsed.len());
    let mut seen_ids = HashSet::with_capacity(parsed.len());
    for mut entry in parsed {
        if name_counts.get(&entry.name).copied().unwrap_or(0) > 1 {
            entry.id = format!("{}|{}", entry.name, entry.source);
        }
        if !seen_ids.insert(entry.id.clone()) {
            let base = entry.id.clone();
            let mut suffix = 2_usize;
            loop {
                let candidate = format!("{base}|{suffix}");
                if seen_ids.insert(candidate.clone()) {
                    entry.id = candidate;
                    break;
                }
                suffix += 1;
            }
        }
        entries.push(entry);
    }

    let snapshot = Snapshot {
        schema: 1,
        source: FEED_URL.to_owned(),
        fetched_at_utc_ms,
        updated_at: scalar_text(&value, "updatedAt"),
        last_synced_at: scalar_text(&value, "lastSyncedAt"),
        policy_revision: scalar_text(&value, "policyRevision"),
        counts: Counts::from_entries(&entries),
        omitted,
        runtime: RuntimeStatus::unavailable(),
        entries,
    };

    match serde_json::to_vec(&snapshot) {
        Ok(bytes) if bytes.len() <= MAX_SNAPSHOT_BYTES => Ok(snapshot),
        Ok(_) => Err(ParseError::SnapshotTooLarge),
        Err(_) => Err(ParseError::InvalidJson),
    }
}

fn parse_entry(value: &Value) -> Option<Entry> {
    let object = value.as_object()?;
    let name = bounded_text(object, "name", MAX_NAME_BYTES)?;
    // The community feed can list a plugin before it declares a version
    // (`version: ""`, usually `installable: false`). Keep the row with an
    // empty version instead of dropping it from the catalog.
    let version = match object.get("version") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.len() > MAX_VERSION_BYTES || trimmed.chars().any(char::is_control) {
                return None;
            }
            trimmed.to_owned()
        }
        Some(_) => return None,
    };
    let publisher_raw = bounded_text(object, "publisher", MAX_PUBLISHER_BYTES)?;
    let source = bounded_text(object, "source", MAX_SOURCE_BYTES)?;
    let (publisher, tier) = normalize_publisher(&publisher_raw);
    let label = object
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|label| !label.is_empty() && !label.chars().any(char::is_control))
        .map(|label| truncate_bytes(label, MAX_LABEL_BYTES).to_owned())
        .unwrap_or_else(|| name.clone());

    Some(Entry {
        id: name.clone(),
        name,
        label,
        version,
        providers: parse_providers(object),
        source,
        selector: bounded_text(object, "selector", MAX_SELECTOR_BYTES),
        publisher: publisher.to_owned(),
        tier,
        kind: bounded_text(object, "kind", MAX_KIND_BYTES).unwrap_or_else(|| "unknown".to_owned()),
        installable: object
            .get("installable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        unavailable_reason: bounded_text(object, "unavailableReason", MAX_UNAVAILABLE_REASON_BYTES),
        repository: bounded_text(object, "repository", MAX_REPOSITORY_BYTES),
        repository_url: bounded_text(object, "repositoryUrl", MAX_REPOSITORY_URL_BYTES),
        stars: object.get("stars").and_then(Value::as_u64),
        downloads: object.get("downloads").and_then(Value::as_u64),
        summary: parse_summary(object),
        icon_url: parse_icon(object),
        blocked_reason: BLOCKED_REASON.to_owned(),
        aigx_install_supported: false,
    })
}

fn normalize_publisher(raw: &str) -> (&'static str, Tier) {
    match raw.to_ascii_lowercase().as_str() {
        "official" => ("official", Tier::Official),
        "recommended" => ("recommended", Tier::Recommended),
        _ => ("third-party", Tier::Community),
    }
}

fn bounded_text(object: &Map<String, Value>, key: &str, max: usize) -> Option<String> {
    let raw = object.get(key)?.as_str()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn scalar_text(value: &Value, key: &str) -> Option<String> {
    let raw = match value.get(key)? {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        _ => return None,
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(truncate_bytes(trimmed, MAX_METADATA_BYTES).to_owned())
}

fn parse_providers(object: &Map<String, Value>) -> Vec<String> {
    let mut providers = Vec::new();
    let Some(items) = object.get("providers").and_then(Value::as_array) else {
        return providers;
    };
    for item in items {
        if providers.len() >= MAX_PROVIDERS {
            break;
        }
        let Some(raw) = item.as_str() else {
            continue;
        };
        let id = raw.trim();
        if id.is_empty() || id.len() > MAX_PROVIDER_BYTES || id.chars().any(char::is_control) {
            continue;
        }
        providers.push(id.to_owned());
    }
    providers
}

fn parse_summary(object: &Map<String, Value>) -> BTreeMap<String, String> {
    let mut summary = BTreeMap::new();
    let Some(map) = object.get("summary").and_then(Value::as_object) else {
        return summary;
    };
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort();
    for key in keys {
        if summary.len() >= MAX_SUMMARY_LANGS {
            break;
        }
        if key.is_empty() || key.len() > MAX_SUMMARY_KEY_BYTES || key.chars().any(char::is_control)
        {
            continue;
        }
        let Some(raw) = map.get(key).and_then(Value::as_str) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        summary.insert(
            key.clone(),
            truncate_bytes(trimmed, MAX_SUMMARY_VALUE_BYTES).to_owned(),
        );
    }
    summary
}

fn parse_icon(object: &Map<String, Value>) -> Option<String> {
    let items = object.get("iconSources")?.as_array()?;
    for item in items {
        let Some(raw) = item.as_str() else {
            continue;
        };
        let candidate = raw.trim();
        if candidate.is_empty()
            || candidate.len() > MAX_ICON_URL_BYTES
            || candidate
                .chars()
                .any(|c| c.is_control() || c.is_whitespace())
        {
            continue;
        }
        let Ok(parsed) = url::Url::parse(candidate) else {
            continue;
        };
        if parsed.scheme() != "https" || parsed.host().is_none() {
            continue;
        }
        return Some(candidate.to_owned());
    }
    None
}

fn truncate_bytes(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Persist the normalized snapshot under one KV key (single JSON document).
pub(crate) fn save(store: &crate::storage::FileStore, snapshot: &Snapshot) -> anyhow::Result<()> {
    store.put(KV_KEY, snapshot)
}

/// Load the last saved snapshot, if any. Old snapshots remain intact when a
/// refresh fails before saving.
pub(crate) fn load(store: &crate::storage::FileStore) -> anyhow::Result<Option<Snapshot>> {
    store.get(KV_KEY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const FETCHED_AT: u64 = 1_700_000_000_000;

    fn sample_feed() -> Value {
        let long_summary = "长".repeat(1500);
        let big_icon = format!("data:image/png;base64,{}", "A".repeat(200_000));
        json!({
            "schemaVersion": 1,
            "updatedAt": "2026-12-20T10:00:00Z",
            "lastSyncedAt": "2026-12-21T01:02:03Z",
            "policyRevision": 7,
            "entries": [
                {
                    "name": "magpie-community-opencode-astudio-auth",
                    "label": "OpenCode Astudio Auth",
                    "version": "0.2.4",
                    "providers": ["opencode-astudio"],
                    "source": "magpie:@magpie-community/opencode-astudio-auth",
                    "selector": "magpie:@magpie-community/opencode-astudio-auth",
                    "publisher": "official",
                    "summary": {"en": "Official provider", "zh": "官方插件"},
                    "repository": "magpie-community/plugins",
                    "repositoryUrl": "https://github.com/magpie-community/plugins",
                    "stars": 120,
                    "starsAt": "2026-12-20",
                    "iconSources": [
                        big_icon,
                        "https://cdn.agent2api.dev/icons/astudio.png"
                    ],
                    "kind": "provider",
                    "installable": true,
                    "unavailableReason": null,
                    "pushedAt": "2026-12-19T00:00:00Z",
                    "manifestAt": "2026-12-19T00:00:00Z",
                    "providerVerified": true,
                    "downloads": 1500
                },
                {
                    "name": "community-empty-providers",
                    "label": "   ",
                    "version": "1.0.0",
                    "providers": [],
                    "source": "github:owner/repo",
                    "selector": "github:owner/repo#aabbcc",
                    "publisher": "third-party",
                    "summary": {
                        "a": long_summary,
                        "b": "b", "c": "c", "d": "d", "e": "e",
                        "f": "f", "g": "g", "h": "h", "i": "i", "j": "j"
                    },
                    "repository": "owner/repo",
                    "repositoryUrl": "https://github.com/owner/repo",
                    "stars": null,
                    "iconSources": ["data:image/png;base64,AAAA"],
                    "kind": "provider",
                    "installable": false,
                    "unavailableReason": "manifest not found on default branch",
                    "downloads": null
                },
                {
                    "name": "recommended-npm-plugin",
                    "label": "Recommended",
                    "version": "0.1.0",
                    "providers": ["p1", "p2"],
                    "source": "npm:magpie-deepaicode",
                    "selector": "magpie-deepaicode",
                    "publisher": "recommended",
                    "summary": {"en": "Recommended"},
                    "iconSources": ["http://insecure.example/icon.png"],
                    "kind": "provider",
                    "installable": true
                },
                {
                    "name": "future-publisher",
                    "label": "Future",
                    "version": "2.0.0",
                    "providers": [],
                    "source": "github:future/x",
                    "publisher": "Partner",
                    "kind": "provider",
                    "installable": true
                },
                {
                    "name": "",
                    "version": "1.0.0",
                    "publisher": "official",
                    "source": "magpie:x"
                },
                {
                    "name": "missing-version",
                    "publisher": "official",
                    "source": "magpie:y"
                },
                {
                    "name": "magpie-community-opencode-astudio-auth",
                    "version": "9.9.9",
                    "publisher": "official",
                    "source": "magpie:dup"
                }
            ]
        })
    }

    fn parse_value(value: &Value) -> Snapshot {
        parse_feed(&serde_json::to_vec(value).unwrap(), FETCHED_AT).unwrap()
    }

    #[test]
    fn parses_real_shaped_feed_and_normalizes_entries() {
        let snapshot = parse_value(&sample_feed());
        assert_eq!(snapshot.schema, 1);
        assert_eq!(snapshot.source, FEED_URL);
        assert_eq!(snapshot.fetched_at_utc_ms, FETCHED_AT);
        assert_eq!(snapshot.updated_at.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert_eq!(
            snapshot.last_synced_at.as_deref(),
            Some("2026-12-21T01:02:03Z")
        );
        assert_eq!(snapshot.policy_revision.as_deref(), Some("7"));
        assert_eq!(snapshot.omitted, 1);
        assert_eq!(
            snapshot.counts,
            Counts {
                total: 6,
                official: 3,
                recommended: 1,
                community: 2,
                installable: 3,
            }
        );
        assert_eq!(snapshot.runtime, RuntimeStatus::unavailable());
        assert_eq!(snapshot.runtime.reason, "script_host_unavailable");
        assert!(!snapshot.runtime.available);
        assert_eq!(snapshot.entries.len(), 6);

        let official = &snapshot.entries[0];
        assert_eq!(
            official.id,
            "magpie-community-opencode-astudio-auth|magpie:@magpie-community/opencode-astudio-auth"
        );
        assert_eq!(official.name, "magpie-community-opencode-astudio-auth");
        assert_eq!(official.publisher, "official");
        assert_eq!(official.tier, Tier::Official);
        assert_eq!(official.providers, ["opencode-astudio"]);
        assert_eq!(
            official.icon_url.as_deref(),
            Some("https://cdn.agent2api.dev/icons/astudio.png")
        );
        assert_eq!(official.stars, Some(120));
        assert_eq!(official.downloads, Some(1500));
        assert_eq!(official.blocked_reason, "script_host_unavailable");
        assert!(!official.aigx_install_supported);
        assert_eq!(
            official.summary.get("zh").map(String::as_str),
            Some("官方插件")
        );

        let community = &snapshot.entries[1];
        assert_eq!(community.tier, Tier::Community);
        assert_eq!(community.publisher, "third-party");
        assert_eq!(community.label, "community-empty-providers");
        assert!(community.providers.is_empty());
        assert_eq!(community.icon_url, None);
        assert_eq!(community.stars, None);
        assert_eq!(community.downloads, None);
        assert_eq!(
            community.unavailable_reason.as_deref(),
            Some("manifest not found on default branch")
        );
        assert_eq!(community.blocked_reason, "script_host_unavailable");
        assert!(!community.aigx_install_supported);
        assert_eq!(community.summary.len(), MAX_SUMMARY_LANGS);
        assert_eq!(
            community.summary.get("a").unwrap(),
            &"长".repeat(1365),
            "summary value must be truncated on a UTF-8 boundary to <= 4096 bytes"
        );
        assert!(community.summary.get("a").unwrap().len() <= MAX_SUMMARY_VALUE_BYTES);
        assert!(!community.summary.contains_key("i"));
        assert!(!community.summary.contains_key("j"));

        let recommended = &snapshot.entries[2];
        assert_eq!(recommended.tier, Tier::Recommended);
        assert_eq!(recommended.publisher, "recommended");
        assert_eq!(recommended.icon_url, None);
        assert_eq!(recommended.summary.len(), 1);

        let normalized = &snapshot.entries[3];
        assert_eq!(normalized.publisher, "third-party");
        assert_eq!(normalized.tier, Tier::Community);
        assert!(normalized.providers.is_empty());
        assert_eq!(normalized.selector, None);
        assert_eq!(normalized.kind, "provider");
        assert_eq!(normalized.blocked_reason, "script_host_unavailable");
        assert!(!normalized.aigx_install_supported);

        // 未声明版本的条目保留（version 为空串，installable 由 feed 声明为 false）
        let unversioned = &snapshot.entries[4];
        assert_eq!(unversioned.name, "missing-version");
        assert_eq!(unversioned.version, "");
        assert!(!unversioned.installable);

        // 同名不同源：两条都保留，id 用 name|source 区分
        let duplicate = &snapshot.entries[5];
        assert_eq!(duplicate.name, "magpie-community-opencode-astudio-auth");
        assert_eq!(
            duplicate.id,
            "magpie-community-opencode-astudio-auth|magpie:dup"
        );
        assert_eq!(duplicate.version, "9.9.9");
        assert_eq!(snapshot.entries[1].id, snapshot.entries[1].name);
        assert!(snapshot
            .entries
            .iter()
            .filter(|e| e.name == "magpie-community-opencode-astudio-auth")
            .all(|e| e.id != e.name));

        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("data:image"));
        assert!(serialized.len() <= MAX_SNAPSHOT_BYTES);
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["entries"][0]["tier"], "official");
        assert_ne!(value["entries"][0]["id"], value["entries"][0]["name"]);
        assert_eq!(value["entries"][5]["id"], duplicate.id.as_str());
        assert_eq!(
            value["entries"][0]["blocked_reason"],
            "script_host_unavailable"
        );
        assert_eq!(value["entries"][0]["aigx_install_supported"], false);
        assert_eq!(value["counts"]["community"], 2);
        assert_eq!(value["omitted"], 1);
    }

    #[test]
    fn rejects_invalid_feed_shapes_and_skips_bad_entries_without_panicking() {
        assert_eq!(parse_feed(b"{", 0).unwrap_err(), ParseError::InvalidJson);
        assert_eq!(parse_feed(b"[]", 0).unwrap_err(), ParseError::NotObject);
        assert_eq!(
            parse_feed(br#"{"schemaVersion":2,"entries":[]}"#, 0).unwrap_err(),
            ParseError::UnsupportedSchema
        );
        assert_eq!(
            parse_feed(br#"{"schemaVersion":"1","entries":[]}"#, 0).unwrap_err(),
            ParseError::UnsupportedSchema
        );
        assert_eq!(
            parse_feed(br#"{"entries":[]}"#, 0).unwrap_err(),
            ParseError::UnsupportedSchema
        );
        assert_eq!(
            parse_feed(br#"{"schemaVersion":1,"entries":{}}"#, 0).unwrap_err(),
            ParseError::EntriesNotArray
        );
        assert_eq!(
            parse_feed(br#"{"schemaVersion":1}"#, 0).unwrap_err(),
            ParseError::EntriesNotArray
        );

        let weird = json!({
            "schemaVersion": 1,
            "entries": [
                null,
                3,
                "text",
                [],
                {
                    "name": "weird",
                    "version": "1.0.0",
                    "publisher": "official",
                    "source": "magpie:w",
                    "providers": "not-an-array",
                    "summary": ["not", "an", "object"],
                    "iconSources": [1, {"x": true}, "data:image/png;base64,AAAA"],
                    "stars": -1,
                    "downloads": 1.5,
                    "installable": "yes",
                    "selector": 42
                }
            ]
        });
        let snapshot = parse_value(&weird);
        assert_eq!(snapshot.omitted, 4);
        assert_eq!(snapshot.counts.total, 1);
        let entry = &snapshot.entries[0];
        assert!(entry.providers.is_empty());
        assert!(entry.summary.is_empty());
        assert_eq!(entry.icon_url, None);
        assert_eq!(entry.stars, None);
        assert_eq!(entry.downloads, None);
        assert!(!entry.installable);
        assert_eq!(entry.selector, None);
        assert_eq!(entry.kind, "unknown");
        assert_eq!(entry.label, "weird");
        assert_eq!(entry.blocked_reason, "script_host_unavailable");
        assert!(!entry.aigx_install_supported);
    }

    #[test]
    fn rejects_feeds_over_the_entry_limit() {
        let entries: Vec<Value> = (0..=MAX_ENTRIES)
            .map(|index| {
                json!({
                    "name": format!("plugin-{index}"),
                    "version": "1.0.0",
                    "publisher": "third-party",
                    "source": "github:owner/repo"
                })
            })
            .collect();
        let feed = json!({"schemaVersion": 1, "entries": entries});
        assert_eq!(
            parse_feed(&serde_json::to_vec(&feed).unwrap(), 0).unwrap_err(),
            ParseError::TooManyEntries
        );
    }

    #[test]
    fn provider_list_is_bounded_and_invalid_elements_are_dropped() {
        let mut providers: Vec<Value> = vec![
            Value::Null,
            json!(""),
            json!("x".repeat(MAX_PROVIDER_BYTES + 1)),
            json!("ok"),
        ];
        for index in 0..MAX_PROVIDERS + 4 {
            providers.push(json!(format!("provider-{index}")));
        }
        let feed = json!({
            "schemaVersion": 1,
            "entries": [{
                "name": "bounded",
                "version": "1.0.0",
                "publisher": "official",
                "source": "magpie:bounded",
                "providers": providers
            }]
        });
        let snapshot = parse_value(&feed);
        let providers = &snapshot.entries[0].providers;
        assert_eq!(providers.len(), MAX_PROVIDERS);
        assert_eq!(providers[0], "ok");
        assert!(providers.iter().all(|id| id.len() <= MAX_PROVIDER_BYTES));
    }

    #[test]
    fn snapshot_round_trips_through_file_store_kv() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        assert!(load(&store).unwrap().is_none());

        let snapshot = parse_value(&sample_feed());
        save(&store, &snapshot).unwrap();
        let loaded = load(&store).unwrap().expect("saved snapshot");
        assert_eq!(loaded, snapshot);
        assert_eq!(loaded.schema, 1);
        assert_eq!(loaded.counts.total, 6);
    }
}
