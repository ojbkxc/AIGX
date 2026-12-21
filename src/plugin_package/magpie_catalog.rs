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

    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut seen_names = HashSet::with_capacity(raw_entries.len());
    let mut omitted = 0_usize;
    for raw in raw_entries {
        match parse_entry(raw) {
            Some(entry) if seen_names.insert(entry.name.clone()) => entries.push(entry),
            _ => omitted += 1,
        }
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
    let version = bounded_text(object, "version", MAX_VERSION_BYTES)?;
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
