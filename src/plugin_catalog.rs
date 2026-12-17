//! Inert preview of Agent2API v1/v2 source catalogs. Catalog metadata is
//! untrusted and this module never reads files, resolves hosts or fetches assets.
use serde::Serialize;
use serde_json::Value;
pub(crate) mod selection;

pub(crate) const MAX_CATALOG_BYTES: usize = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 200;
const MAX_RELEASES: usize = 32;
const MAX_DECLARATIONS: usize = 64;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogPreview {
    pub schema_version: u8,
    pub enabled: bool,
    pub omitted_entries: usize,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Error {
    Oversized,
    InvalidJson,
    UnsupportedSchema,
    MissingPluginArray,
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Category {
    Agent,
    Web,
    ScheduledTask,
    LocalCollector,
}

impl Category {
    fn read(value: Option<&Value>) -> Option<Self> {
        match value {
            None => Some(Self::Agent),
            Some(value) => match value.as_str()?.trim() {
                "" | "agent" | "provider" => Some(Self::Agent),
                "web" => Some(Self::Web),
                "scheduled_task" => Some(Self::ScheduledTask),
                "local_collector" => Some(Self::LocalCollector),
                _ => None,
            },
        }
    }

    fn asset_policy(self) -> (&'static str, u64) {
        const MIB: u64 = 1024 * 1024;
        match self {
            Self::ScheduledTask => ("task-script", 2 * MIB),
            Self::LocalCollector => ("wasm32-unknown-unknown", 16 * MIB),
            Self::Agent | Self::Web => ("wasm32-unknown-unknown", 24 * MIB),
        }
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Finding {
    CatalogDisabled,
    EntryDisabled,
    InvalidEntry,
    InvalidId,
    DuplicateId,
    UnsupportedCategory,
    UnsupportedProtocol,
    UnsupportedAbi,
    InvalidRelease,
    MissingRelease,
    ExtraReleasesOmitted,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    index: usize,
    id: Option<String>,
    name: Option<String>,
    category: Option<Category>,
    declared_protocol: Option<u64>,
    declared_abi: Option<u64>,
    declared_origins: Vec<String>,
    declared_requirements: Vec<String>,
    releases: Vec<Release>,
    findings: Vec<Finding>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    version: String,
    channel: Channel,
    asset: Asset,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Channel {
    Stable,
    Prerelease,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Asset {
    declared_url: String,
    target: String,
    declared_bytes: Option<u64>,
    declared_sha256: Option<String>,
    verification: Verification,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Verification {
    NotVerified,
}

pub(crate) fn preview(bytes: &[u8]) -> Result<CatalogPreview, Error> {
    if bytes.len() > MAX_CATALOG_BYTES {
        return Err(Error::Oversized);
    }
    let doc: Value = serde_json::from_slice(bytes).map_err(|_| Error::InvalidJson)?;
    let schema_version = match doc
        .get("schemaVersion")
        .or_else(|| doc.get("schema"))
        .and_then(Value::as_u64)
    {
        Some(1) => 1,
        Some(2) => 2,
        _ => return Err(Error::UnsupportedSchema),
    };
    let enabled = !is_disabled(&doc);
    let plugins = doc
        .get("plugins")
        .and_then(Value::as_array)
        .ok_or(Error::MissingPluginArray)?;
    let mut seen = std::collections::HashSet::new();
    let entries = plugins
        .iter()
        .take(MAX_ENTRIES)
        .enumerate()
        .map(|(index, node)| {
            let mut entry = read_entry(index, node, enabled);
            if entry.id.as_ref().is_some_and(|id| !seen.insert(id.clone())) {
                entry.findings.push(Finding::DuplicateId);
            }
            entry
        })
        .collect();
    Ok(CatalogPreview {
        schema_version,
        enabled,
        omitted_entries: plugins.len().saturating_sub(MAX_ENTRIES),
        entries,
    })
}

fn is_disabled(value: &Value) -> bool {
    value.get("enabled").and_then(Value::as_bool) == Some(false)
}

fn read_entry(index: usize, item: &Value, catalog_enabled: bool) -> Entry {
    let mut entry = Entry {
        index,
        id: None,
        name: None,
        category: None,
        declared_protocol: None,
        declared_abi: None,
        declared_origins: Vec::new(),
        declared_requirements: Vec::new(),
        releases: Vec::new(),
        findings: Vec::new(),
    };
    if !catalog_enabled {
        entry.findings.push(Finding::CatalogDisabled);
    }
    if !item.is_object() {
        entry.findings.push(Finding::InvalidEntry);
        return entry;
    }
    if is_disabled(item) {
        entry.findings.push(Finding::EntryDisabled);
    }
    let category = Category::read(item.get("category"));
    entry.category = category;
    if category.is_none() {
        entry.findings.push(Finding::UnsupportedCategory);
    }
    let id = item.get("id").and_then(Value::as_str).map(str::trim);
    entry.id = id.filter(|id| id_allowed(id, category)).map(str::to_owned);
    if entry.id.is_none() {
        entry.findings.push(Finding::InvalidId);
    }
    entry.name = item
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|name| name.chars().take(128).collect())
        .or_else(|| entry.id.clone());
    entry.declared_protocol = interface_version(item, "protocol");
    entry.declared_abi = interface_version(item, "abi");
    if entry.declared_protocol != Some(1) {
        entry.findings.push(Finding::UnsupportedProtocol);
    }
    if entry.declared_abi != Some(1) {
        entry.findings.push(Finding::UnsupportedAbi);
    }
    entry.declared_origins = read_declarations(item.get("origins"));
    entry.declared_requirements = read_declarations(item.get("requires"));

    if let Some(category) = category {
        let mut invalid = false;
        if let Some(releases) = item.get("releases").and_then(Value::as_array) {
            if releases.len() > MAX_RELEASES {
                entry.findings.push(Finding::ExtraReleasesOmitted);
            }
            for release in releases.iter().take(MAX_RELEASES) {
                match read_release(release, category) {
                    Some(release) => entry.releases.push(release),
                    None => invalid = true,
                }
            }
        }
        if entry.releases.is_empty()
            && (item.get("version").is_some() || item.get("asset").is_some())
        {
            match read_release(item, category) {
                Some(release) => entry.releases.push(release),
                None => invalid = true,
            }
        }
        if invalid {
            entry.findings.push(Finding::InvalidRelease);
        }
        if entry.releases.is_empty() {
            entry.findings.push(Finding::MissingRelease);
        }
    }
    entry
}

fn id_allowed(id: &str, category: Option<Category>) -> bool {
    let bytes = id.as_bytes();
    let requires_initial_letter = matches!(
        category,
        Some(Category::ScheduledTask | Category::LocalCollector)
    );
    !bytes.is_empty()
        && bytes.len() <= 64
        && (!requires_initial_letter || bytes[0].is_ascii_lowercase())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn interface_version(item: &Value, field: &str) -> Option<u64> {
    match item.get(field) {
        None => Some(1),
        Some(value) => value.as_u64(),
    }
}

fn read_declarations(node: Option<&Value>) -> Vec<String> {
    node.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(MAX_DECLARATIONS)
        .map(|s| s.chars().take(256).collect())
        .collect()
}

fn read_release(item: &Value, category: Category) -> Option<Release> {
    let version = item.get("version")?.as_str()?.trim();
    // The preview preserves version text and reports the declared channel.
    // It does not resolve a preferred release, compare versions, or install.
    if version.is_empty() || version.len() > 128 || version.chars().any(char::is_whitespace) {
        return None;
    }
    let prerelease = item.get("prerelease").and_then(Value::as_bool) == Some(true)
        || version
            .split('+')
            .next()
            .is_some_and(|part| part.contains('-'));
    let asset = item.get("asset")?.as_object()?;
    let (expected_target, max_bytes) = category.asset_policy();
    let target = match asset.get("target") {
        None => expected_target,
        Some(value) => value.as_str()?,
    };
    if target != expected_target {
        return None;
    }
    let raw_url = asset.get("url")?.as_str()?;
    // Offline syntax only. Passing this check says nothing about address
    // resolution, publisher identity, redirects or package integrity.
    if raw_url.len() > 2048 || raw_url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = url::Url::parse(raw_url).ok()?;
    if url.scheme() != "https"
        || !matches!(url.host(), Some(url::Host::Domain(_)))
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let declared_bytes = match asset.get("size") {
        None => None,
        Some(value) => Some(value.as_u64().filter(|&size| size <= max_bytes)?),
    };
    let declared_sha256 = match asset.get("sha256") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let text = value.as_str()?;
            if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            Some(text.to_ascii_lowercase())
        }
    };
    Some(Release {
        version: version.to_owned(),
        channel: if prerelease {
            Channel::Prerelease
        } else {
            Channel::Stable
        },
        asset: Asset {
            declared_url: raw_url.to_owned(),
            target: target.to_owned(),
            declared_bytes,
            declared_sha256,
            verification: Verification::NotVerified,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn inspect(value: Value) -> CatalogPreview {
        preview(&serde_json::to_vec(&value).unwrap()).unwrap()
    }

    #[test]
    fn v1_alias_top_level_release_and_unverified_digest() {
        let digest = "AB".repeat(32);
        let result = inspect(json!({"schema":1,"plugins":[{
            "id":"sample","version":"v1.2.0","asset":{
                "url":"https://packages.example.test/sample.zip","size":42,"sha256":digest
            }
        }]}));
        assert_eq!(result.schema_version, 1);
        assert!(result.enabled);
        let item = &result.entries[0];
        assert_eq!(item.id.as_deref(), Some("sample"));
        assert_eq!(item.category, Some(Category::Agent));
        assert_eq!(item.releases[0].channel, Channel::Stable);
        assert_eq!(item.releases[0].asset.declared_bytes, Some(42));
        assert_eq!(
            item.releases[0].asset.declared_sha256,
            Some("ab".repeat(32))
        );
        assert_eq!(
            item.releases[0].asset.verification,
            Verification::NotVerified
        );
    }

    #[test]
    fn v2_distinguishes_channels_and_reports_disabled_and_unsupported() {
        let result = inspect(json!({"schemaVersion":2,"enabled":false,"plugins":[
            {"id":"catalog-web","category":"web","enabled":false,"releases":[
                {"version":"1.0.0","asset":{"url":"https://assets.example.test/stable.zip"}},
                {"version":"1.1.0-beta.1","asset":{"url":"https://assets.example.test/test.zip"}}
            ]},
            {"id":"collect","category":"local_collector","protocol":2},
            {"id":"task","category":"scheduled_task","version":"1.0.0","asset":{
                "url":"https://assets.example.test/task.zip","target":"task-script"
            }},
            {"id":"other","category":"unsupported"},
            null
        ]}));
        assert!(!result.enabled);
        let entries = result.entries;
        assert_eq!(
            entries[0].findings,
            [Finding::CatalogDisabled, Finding::EntryDisabled]
        );
        assert_eq!(entries[0].releases[1].channel, Channel::Prerelease);
        assert!(entries[1].findings.contains(&Finding::UnsupportedProtocol));
        assert_eq!(entries[2].releases[0].asset.target, "task-script");
        assert!(entries[3].findings.contains(&Finding::UnsupportedCategory));
        assert!(entries[4].findings.contains(&Finding::InvalidEntry));
    }

    #[test]
    fn enforces_bounds_and_rejects_malformed_assets_without_losing_valid_entries() {
        assert!(matches!(
            preview(&vec![b' '; MAX_CATALOG_BYTES + 1]),
            Err(Error::Oversized)
        ));
        assert!(matches!(preview(b"{"), Err(Error::InvalidJson)));
        assert!(matches!(
            preview(br#"{"schemaVersion":3,"plugins":[]}"#),
            Err(Error::UnsupportedSchema)
        ));
        assert!(matches!(
            preview(br#"{"schemaVersion":1}"#),
            Err(Error::MissingPluginArray)
        ));
        let item = json!({
            "id":"fixture","category":"scheduled_task","releases":[
                {"version":"1","asset":{"url":"https://assets.example.test/big.zip","size":2_097_153}},
                {"version":"2","asset":{"url":"https://person:secret@assets.example.test/auth.zip"}},
                {"version":"3","asset":{"url":"https://assets.example.test/valid.zip"}}
            ]
        });
        let result = inspect(json!({"schemaVersion":2,"plugins":vec![item;MAX_ENTRIES + 1]}));
        assert_eq!(result.omitted_entries, 1);
        assert_eq!(result.entries.len(), MAX_ENTRIES);
        assert_eq!(result.entries[0].releases.len(), 1);
        assert!(result.entries[0]
            .findings
            .contains(&Finding::InvalidRelease));
        assert!(result.entries[1].findings.contains(&Finding::DuplicateId));
    }
}
