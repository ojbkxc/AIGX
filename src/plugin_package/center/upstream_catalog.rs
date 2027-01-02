//! Bounded read-only adapters for the published Agent2API native feeds. These
//! rows are intentionally not CatalogRelease values and cannot be installed.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{Category, Refusal, MAX_ENTRIES, MAX_RELEASES};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum FeedKind {
    Official,
    CommunityNativeV1,
    CommunityNativeV2,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UpstreamDiscovery {
    pub(crate) feed_kind: FeedKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reported_revision: Option<u64>,
    pub(crate) packages: Vec<DiscoveredPackage>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveredProvider {
    pub(crate) id: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveredPackage {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) family: String,
    pub(crate) enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) require_signed: Option<bool>,
    pub(crate) status: DiscoveryStatus,
    pub(crate) releases: Vec<DiscoveredRelease>,
    /// Display-only metadata from the feed. Optional so snapshots persisted
    /// before this projection still deserialize and re-serialize cleanly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) downloads: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) stars: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) providers: Vec<DiscoveredProvider>,
    /// 支持作者：仅白名单赞助平台的 https 链接（最多 3 条）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) funding: Vec<super::funding::FundingLink>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DiscoveryStatus {
    ListedOnly,
    UpstreamDisabled,
    UnsupportedFamily,
    UnsupportedProtocol,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveredRelease {
    pub(crate) release_ref: String,
    pub(crate) prerelease: bool,
    #[serde(default, skip_serializing_if = "super::is_false")]
    pub(crate) official_task_delivery: bool,
    // Only the separate, explicitly trusted task bridge can consume a pin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) artifact: Option<DiscoveryArtifact>,
    /// Display-only release notes / release page / publication time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) published_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveryArtifact {
    pub(crate) version: String,
    pub(crate) target: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
    /// Exact feed download URL captured (and validated) at refresh time.
    /// Absent in snapshots recorded before feed downloads were resolvable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) asset_url: Option<String>,
}

impl DiscoveredRelease {
    /// Exact download URL for an installable feed asset. Official assets use
    /// the fixed CDN delivery path (also derived for older snapshots);
    /// community assets must carry the URL validated when the snapshot was
    /// refreshed.
    pub(super) fn asset_url(&self, feed_kind: FeedKind, package_id: &str) -> Option<String> {
        let artifact = self.artifact.as_ref()?;
        match feed_kind {
            FeedKind::Official => official_delivery_url(
                package_id,
                &self.release_ref,
                &artifact.version,
                &artifact.target,
            ),
            FeedKind::CommunityNativeV1 | FeedKind::CommunityNativeV2 => {
                let url = artifact.asset_url.as_deref()?;
                validate_community_asset_url(feed_kind, url).then(|| url.to_owned())
            }
        }
    }
}

const FEED_ARTIFACT_HOST: &str = "agent2api.dev";

fn official_delivery_url(
    id: &str,
    release_ref: &str,
    version: &str,
    target: &str,
) -> Option<String> {
    if !super::valid_id_like(id)
        || !super::official_task::segment(release_ref)
        || !super::super::valid_version(version)
        || !matches!(target, "wasm32-unknown-unknown" | "task-script")
    {
        return None;
    }
    Some(format!(
        "https://{FEED_ARTIFACT_HOST}/downloads/plugins/{id}/{release_ref}/{id}-{version}-{target}.zip"
    ))
}

fn validate_community_asset_url(feed_kind: FeedKind, raw: &str) -> bool {
    let expected_path = match feed_kind {
        FeedKind::CommunityNativeV1 => "/api/plugins/community-wasm/download",
        FeedKind::CommunityNativeV2 => "/api/plugins/community-plugins/download",
        FeedKind::Official => return false,
    };
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.as_str() != raw
        || parsed.scheme() != "https"
        || parsed.host_str() != Some(FEED_ARTIFACT_HOST)
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.path() != expected_path
    {
        return false;
    }
    let mut repo = false;
    let mut tag = false;
    let mut asset = false;
    for (key, value) in parsed.query_pairs() {
        if value.is_empty() {
            continue;
        }
        match key.as_ref() {
            "repo" => repo = true,
            "tag" => tag = true,
            "asset" => asset = true,
            _ => {}
        }
    }
    repo && tag && asset
}

fn validated_community_url(
    feed_kind: FeedKind,
    raw: &str,
    tag: &str,
    name: &str,
) -> Option<String> {
    let parsed = url::Url::parse(raw).ok()?;
    let normalized = parsed.to_string();
    if !validate_community_asset_url(feed_kind, &normalized) {
        return None;
    }
    let mut tag_match = false;
    let mut asset_match = false;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "tag" => tag_match = value == tag,
            "asset" => asset_match = value == name,
            _ => {}
        }
    }
    (tag_match && asset_match).then_some(normalized)
}

impl FeedKind {
    pub(super) fn from_url(raw: &str) -> Option<Self> {
        let parsed = url::Url::parse(raw).ok()?;
        let official = parsed.scheme() == "https"
            && parsed.host_str() == Some("cdn.agent2api.dev")
            && parsed.port().is_none();
        if !official
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return None;
        }
        match parsed.path() {
            "/agent2api/feeds/plugins/catalog.json" => Some(Self::Official),
            "/agent2api/feeds/plugins/community-wasm.json" => Some(Self::CommunityNativeV1),
            "/agent2api/feeds/plugins/community-plugins.json" => Some(Self::CommunityNativeV2),
            _ => None,
        }
    }

    pub(super) fn parse(
        self,
        object: &Map<String, Value>,
        schema: u8,
    ) -> Result<UpstreamDiscovery, Refusal> {
        match (self, schema) {
            (Self::Official | Self::CommunityNativeV1, 1) | (Self::CommunityNativeV2, 2) => (),
            _ => return Err(Refusal::InvalidCatalog),
        }
        let revision_key = match self {
            Self::Official => "revision",
            _ => "lastSyncedAt",
        };
        let reported_revision = object
            .get(revision_key)
            .map(|value| value.as_u64().ok_or(Refusal::InvalidCatalog))
            .transpose()?;
        let rows = object
            .get("plugins")
            .and_then(Value::as_array)
            .filter(|rows| !rows.is_empty() && rows.len() <= MAX_ENTRIES)
            .ok_or(Refusal::InvalidCatalog)?;
        let mut packages = Vec::with_capacity(rows.len());
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let id = row
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| super::valid_id_like(id))
                .ok_or(Refusal::InvalidCatalog)?;
            if !seen.insert(id) {
                return Err(Refusal::InvalidCatalog);
            }
            let enabled = match row.get("enabled") {
                None => true,
                Some(value) => value.as_bool().ok_or(Refusal::InvalidCatalog)?,
            };
            let family = bounded_text(row.get("category")).unwrap_or("unspecified");
            let category = Category::read(row.get("category"));
            let row_object = row.as_object().ok_or(Refusal::InvalidCatalog)?;
            let status = if !enabled {
                DiscoveryStatus::UpstreamDisabled
            } else if category.is_none() || family == "unspecified" {
                DiscoveryStatus::UnsupportedFamily
            } else if super::interface_version(row_object, "protocol") != Some(1)
                || super::interface_version(row_object, "abi") != Some(1)
            {
                DiscoveryStatus::UnsupportedProtocol
            } else {
                DiscoveryStatus::ListedOnly
            };
            let mut releases = Vec::new();
            if let Some(value) = row.get("releases") {
                let list = value
                    .as_array()
                    .filter(|list| list.len() <= MAX_RELEASES)
                    .ok_or(Refusal::InvalidCatalog)?;
                for release in list {
                    if let Some(mut discovered) = self.release(id, category, release) {
                        // Discovery tolerates legacy omissions; only explicit
                        // opt-in metadata is eligible for the task bridge.
                        discovered.official_task_delivery &=
                            row.get("protocol").and_then(Value::as_u64) == Some(1)
                                && row.get("enabled").and_then(Value::as_bool) == Some(true)
                                && row.get("requireSigned").and_then(Value::as_bool) == Some(true);
                        releases.push(discovered);
                    }
                }
            } else if self != Self::Official {
                if let Some(discovered) = self.release(id, category, row) {
                    releases.push(discovered);
                }
            }
            let detail = row.get("detail");
            let homepage = bounded_https_url(row.get("homepage"))
                .or_else(|| detail.and_then(|value| bounded_https_url(value.get("homepage"))));
            let repository = bounded_long_text(row.get("repository"), 512).or_else(|| {
                bounded_long_text(row.get("repository_url"), 512).or_else(|| {
                    detail
                        .and_then(|value| value.get("release"))
                        .and_then(|value| bounded_long_text(value.get("repo"), 512))
                })
            });
            packages.push(DiscoveredPackage {
                id: id.to_owned(),
                name: bounded_text(row.get("name")).unwrap_or(id).to_owned(),
                family: family.to_owned(),
                enabled,
                require_signed: row.get("requireSigned").and_then(Value::as_bool),
                status,
                releases,
                description: bounded_long_text(row.get("description"), 1024),
                repository,
                homepage,
                downloads: row.get("downloads").and_then(Value::as_u64),
                stars: row.get("stars").and_then(Value::as_u64),
                providers: display_providers(row.get("providers")),
                funding: super::funding::parse_funding_value(
                    row.get("funding")
                        .or_else(|| detail.and_then(|value| value.get("funding"))),
                ),
            });
        }
        Ok(UpstreamDiscovery {
            feed_kind: self,
            reported_revision,
            packages,
        })
    }

    fn release(
        self,
        id: &str,
        category: Option<Category>,
        value: &Value,
    ) -> Option<DiscoveredRelease> {
        // Publishing feeds duplicate "latest" at the top level. For entries
        // with releases[] we inspect only that array, never fall back to latest.
        if value.get("draft").and_then(Value::as_bool) == Some(true) {
            return None;
        }
        let tag_field = if self == Self::Official {
            "tag_name"
        } else {
            "tag"
        };
        let release_ref = bounded_text(value.get(tag_field))?;
        let artifact = category.and_then(|category| {
            if self != Self::Official {
                return native_artifact(self, id, category, value);
            }
            let raw = value
                .get("assets")?
                .as_array()
                .filter(|list| list.len() <= 32)?;
            let mut matched = raw
                .iter()
                .filter_map(|asset| official_artifact(id, release_ref, category, asset));
            let first = matched.next()?;
            matched.next().is_none().then_some(first)
        });
        let official_task_delivery = self == Self::Official
            && category == Some(Category::ScheduledTask)
            && value.get("draft").and_then(Value::as_bool) == Some(false)
            && value.get("prerelease").and_then(Value::as_bool) == Some(false)
            && artifact
                .as_ref()
                .is_some_and(|pin| exact_storage_delivery(id, release_ref, &pin.version, value));
        let notes = bounded_long_text(value.get("notes"), 16_384)
            .or_else(|| bounded_long_text(value.get("body"), 16_384));
        let page = bounded_https_url(value.get("page"))
            .or_else(|| bounded_https_url(value.get("html_url")));
        let published_at = bounded_long_text(value.get("published_at"), 64)
            .or_else(|| bounded_long_text(value.get("publishedAt"), 64));
        Some(DiscoveredRelease {
            release_ref: release_ref.to_owned(),
            prerelease: value.get("prerelease").and_then(Value::as_bool) == Some(true),
            official_task_delivery,
            artifact,
            notes,
            page,
            published_at,
        })
    }
}

fn exact_storage_delivery(id: &str, release_ref: &str, version: &str, release: &Value) -> bool {
    let Some(expected) = super::official_task::exact_delivery_url(id, release_ref, version) else {
        return false;
    };
    let Some(assets) = release.get("assets").and_then(Value::as_array) else {
        return false;
    };
    let name = format!("{id}-{version}-task-script.zip");
    let mut matches = assets
        .iter()
        .filter(|asset| asset.get("name").and_then(Value::as_str) == Some(name.as_str()));
    let Some(asset) = matches.next() else {
        return false;
    };
    matches.next().is_none()
        && asset.get("downloadSource").and_then(Value::as_str) == Some("storage")
        && asset.get("browser_download_url").and_then(Value::as_str) == Some(expected.as_str())
}

fn bounded_text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
}

/// Display strings may contain newlines (e.g. release notes) but never NUL or
/// unbounded blobs; truncate by chars so UTF-8 boundaries stay intact.
fn bounded_long_text(value: Option<&Value>, max_chars: usize) -> Option<String> {
    let raw = value?.as_str()?.trim();
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    Some(raw.chars().take(max_chars).collect())
}

fn bounded_https_url(value: Option<&Value>) -> Option<String> {
    let raw = bounded_long_text(value, 512)?;
    let parsed = url::Url::parse(&raw).ok()?;
    (parsed.scheme() == "https" && parsed.host_str().is_some()).then_some(raw)
}

fn display_providers(value: Option<&Value>) -> Vec<DiscoveredProvider> {
    let Some(list) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in list.iter().take(64) {
        let (id, label) = if let Some(id) = item.as_str() {
            let trimmed = id.trim();
            if trimmed.is_empty() || trimmed.len() > 128 {
                continue;
            }
            (trimmed.to_owned(), trimmed.to_owned())
        } else {
            let Some(id) = bounded_text(item.get("id")) else {
                continue;
            };
            let label = bounded_long_text(item.get("label").or_else(|| item.get("name")), 128)
                .unwrap_or_else(|| id.to_owned());
            (id.to_owned(), label)
        };
        if out.iter().any(|seen: &DiscoveredProvider| seen.id == id) {
            continue;
        }
        out.push(DiscoveredProvider { id, label });
    }
    out
}

fn official_artifact(
    id: &str,
    release_ref: &str,
    category: Category,
    value: &Value,
) -> Option<DiscoveryArtifact> {
    let name = bounded_text(value.get("name"))?;
    let prefix = format!("{id}-");
    let suffix = format!("-{}.zip", category.target());
    let version = name.strip_prefix(&prefix)?.strip_suffix(&suffix)?;
    let digest = value.get("digest")?.as_str()?.strip_prefix("sha256:")?;
    let expected = official_delivery_url(id, release_ref, version, category.target())?;
    // A declared download URL, when present, must be the exact canonical
    // delivery path; anything else is not admitted as a feed candidate.
    if let Some(url) = value.get("browser_download_url").and_then(Value::as_str) {
        if url != expected {
            return None;
        }
    }
    let mut artifact = artifact(category, version, value.get("size")?, digest)?;
    artifact.asset_url = Some(expected);
    Some(artifact)
}

fn native_artifact(
    feed_kind: FeedKind,
    id: &str,
    category: Category,
    release: &Value,
) -> Option<DiscoveryArtifact> {
    let declared = release.get("asset")?.as_object()?;
    if declared.get("target")?.as_str()? != category.target() {
        return None;
    }
    let version = release.get("version")?.as_str()?;
    let tag = bounded_text(release.get("tag"))?;
    let name = bounded_text(declared.get("name"))?;
    if name != format!("{id}-{version}-{}.zip", category.target()) {
        return None;
    }
    let url = declared.get("url")?.as_str()?;
    let mut artifact = artifact(
        category,
        version,
        declared.get("size")?,
        declared.get("sha256")?.as_str()?,
    )?;
    artifact.asset_url = Some(validated_community_url(feed_kind, url, tag, name)?);
    Some(artifact)
}

fn artifact(
    category: Category,
    version: &str,
    size: &Value,
    digest: &str,
) -> Option<DiscoveryArtifact> {
    if !super::super::valid_version(version) {
        return None;
    }
    let size = size
        .as_u64()
        .filter(|size| *size > 0 && *size <= category.max_bytes())?;
    Some(DiscoveryArtifact {
        version: version.to_owned(),
        target: category.target().to_owned(),
        sha256: super::normalize_digest(digest)?,
        size,
        asset_url: None,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::plugin_package::center::{RefreshInput, Registry, SourceInput, VerifyInput};
    use crate::storage::FileStore;

    const URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json";
    const HASH: &str = "1111111111111111111111111111111111111111111111111111111111111111";

    fn payload(revision: u64, version: &str, protocol: u64) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schema": 1,
            "revision": revision,
            "plugins": [{
                "id": "previously-unknown-provider",
                "name": "Future entry",
                "category": "agent",
                "protocol": protocol,
                "requireSigned": true,
                "releases": [{
                    "tag_name": format!("any-release-tag-{version}"),
                    "assets": [
                        {
                            "name": format!("previously-unknown-provider-{version}-wasm32-unknown-unknown.zip"),
                            "size": 203,
                            "digest": format!("sha256:{HASH}"),
                            "browser_download_url": format!(
                                "https://agent2api.dev/downloads/plugins/previously-unknown-provider/any-release-tag-{version}/previously-unknown-provider-{version}-wasm32-unknown-unknown.zip"
                            )
                        },
                        {
                            "name": format!("previously-unknown-provider-{version}-wasm32-unknown-unknown.zip.sha256"),
                            "size": 65,
                            "digest": format!("sha256:{HASH}")
                        }
                    ]
                }]
            }]
        }))
        .unwrap()
    }

    #[test]
    fn official_snapshot_discovery_refresh_resolves_exact_download_and_preserves_last_good() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let registry = Registry::new(&store).unwrap();
        registry
            .save_source(
                "upstream".to_owned(),
                SourceInput {
                    url: URL.to_owned(),
                    trusted_keys: Vec::new(),
                    signature_format: None,
                    expected_revision: 0,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        let prepare = || {
            registry
                .prepare_refresh(
                    "upstream",
                    RefreshInput {
                        expected_revision: 1,
                    },
                )
                .unwrap()
        };
        let older = prepare();
        let current = payload(40, "7.1.3", 1);
        let first = registry
            .record_refresh(prepare(), &current, "admin-a".to_owned())
            .unwrap()
            .snapshot
            .unwrap();
        assert!(first.entries.is_empty());
        let first_discovery = first.upstream_discovery.unwrap();
        assert_eq!(first_discovery.reported_revision, Some(40));
        let package = &first_discovery.packages[0];
        assert_eq!(package.id, "previously-unknown-provider");
        assert_eq!(package.status, DiscoveryStatus::ListedOnly);
        assert_eq!(package.require_signed, Some(true));
        let artifact = package.releases[0].artifact.as_ref().unwrap();
        assert_eq!(artifact.version, "7.1.3");
        assert_eq!(artifact.sha256, HASH);
        assert_eq!(
            artifact.asset_url.as_deref(),
            Some(
                "https://agent2api.dev/downloads/plugins/previously-unknown-provider/any-release-tag-7.1.3/previously-unknown-provider-7.1.3-wasm32-unknown-unknown.zip"
            )
        );
        let target = registry
            .prepare_verify(
                "upstream".to_owned(),
                VerifyInput {
                    plugin_id: package.id.clone(),
                    version: artifact.version.clone(),
                    expected_source_revision: 1,
                    expected_snapshot_revision: first.revision,
                },
            )
            .unwrap();
        assert_eq!(target.asset_url(), artifact.asset_url.as_deref().unwrap());
        assert_eq!(target.declared_sha256, HASH);
        assert!(target.feed_candidate);
        let repeat = registry
            .record_refresh(prepare(), &current, "admin-a".to_owned())
            .unwrap()
            .snapshot
            .unwrap();
        assert_eq!(repeat.revision, first.revision);
        for (target, bytes, expected) in [
            (older, payload(41, "7.1.4", 1), Refusal::Conflict),
            (prepare(), payload(39, "7.1.2", 1), Refusal::Conflict),
            (
                prepare(),
                br#"{"schema":8,"plugins":[]}"#.to_vec(),
                Refusal::InvalidCatalog,
            ),
            (
                prepare(),
                br#"{"schema":1,"plugins":[]}"#.to_vec(),
                Refusal::InvalidCatalog,
            ),
        ] {
            let err = registry
                .record_refresh(target, &bytes, "admin-a".to_owned())
                .unwrap_err();
            assert_eq!(
                std::mem::discriminant(err.downcast_ref::<Refusal>().unwrap()),
                std::mem::discriminant(&expected)
            );
        }
        let persisted = registry
            .list_sources()
            .unwrap()
            .pop()
            .unwrap()
            .snapshot
            .unwrap();
        assert_eq!(persisted.catalog_sha256, first.catalog_sha256);
        let future = registry
            .record_refresh(prepare(), &payload(42, "8.0.0", 9), "admin-a".to_owned())
            .unwrap()
            .snapshot
            .unwrap();
        assert_eq!(future.revision, first.revision + 1);
        assert!(future.entries.is_empty());
        assert_eq!(
            future.upstream_discovery.unwrap().packages[0].status,
            DiscoveryStatus::UnsupportedProtocol
        );
    }

    #[test]
    fn community_versions_use_release_array_once_and_require_explicit_source() {
        let release = json!({
            "version": "8.2.0",
            "tag": "v8.2.0",
            "asset": {
                "name": "future-community-8.2.0-wasm32-unknown-unknown.zip",
                "url": "https://agent2api.dev/api/plugins/community-wasm/download?repo=owner%2Ffuture-community&tag=v8.2.0&asset=future-community-8.2.0-wasm32-unknown-unknown.zip",
                "size": 345,
                "target": "wasm32-unknown-unknown",
                "sha256": HASH
            },
        });
        for (kind, schema, url) in [
            (
                FeedKind::CommunityNativeV1,
                1,
                "https://agent2api.dev/api/plugins/community-wasm/download?repo=owner%2Ffuture-community&tag=v8.2.0&asset=future-community-8.2.0-wasm32-unknown-unknown.zip",
            ),
            (
                FeedKind::CommunityNativeV2,
                2,
                "https://agent2api.dev/api/plugins/community-plugins/download?repo=owner%2Ffuture-community&tag=v8.2.0&asset=future-community-8.2.0-wasm32-unknown-unknown.zip",
            ),
        ] {
            let mut release = release.clone();
            release["asset"]["url"] = json!(url);
            let catalog = json!({
                "plugins": [{
                    "id": "future-community",
                    "category": "agent",
                    "version": "8.2.0",
                    "tag": "v8.2.0",
                    "asset": release["asset"].clone(),
                    "releases": [release.clone()]
                }]
            });
            let discovery = kind.parse(catalog.as_object().unwrap(), schema).unwrap();
            assert_eq!(discovery.packages.len(), 1);
            let only = &discovery.packages[0].releases;
            assert_eq!(only.len(), 1);
            let artifact = only[0].artifact.as_ref().unwrap();
            assert_eq!(artifact.version, "8.2.0");
            assert_eq!(artifact.asset_url.as_deref(), Some(url));
            assert_eq!(
                only[0].asset_url(kind, "future-community").as_deref(),
                Some(url)
            );
        }
        assert_eq!(FeedKind::from_url(URL), Some(FeedKind::Official));
        assert_eq!(
            FeedKind::from_url("https://elsewhere.example/agent2api/feeds/plugins/catalog.json"),
            None
        );
        assert_eq!(
            FeedKind::from_url("https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json"),
            None
        );
    }

    #[test]
    fn feed_artifact_urls_reject_off_canonical_or_foreign_downloads() {
        // Official: an off-canonical browser_download_url drops the artifact.
        let official = json!({
            "schema": 1,
            "plugins": [{
                "id": "future-provider",
                "category": "agent",
                "protocol": 1,
                "releases": [{
                    "tag_name": "v1.2.3",
                    "assets": [{
                        "name": "future-provider-1.2.3-wasm32-unknown-unknown.zip",
                        "size": 203,
                        "digest": format!("sha256:{HASH}"),
                        "browser_download_url": "https://elsewhere.example/future-provider-1.2.3-wasm32-unknown-unknown.zip"
                    }]
                }]
            }]
        });
        let parsed = FeedKind::Official
            .parse(official.as_object().unwrap(), 1)
            .unwrap();
        assert!(parsed.packages[0].releases[0].artifact.is_none());

        // Community: foreign hosts, wrong feed paths, and mismatched asset/tag
        // query parameters are not admitted as installable artifacts.
        for bad_url in [
            "https://elsewhere.example/api/plugins/community-wasm/download?repo=a&tag=v1.2.3&asset=future-community-1.2.3-wasm32-unknown-unknown.zip",
            "https://agent2api.dev/api/plugins/community-plugins/download?repo=a&tag=v1.2.3&asset=future-community-1.2.3-wasm32-unknown-unknown.zip",
            "https://agent2api.dev/api/plugins/community-wasm/download?repo=a&tag=v9.9.9&asset=future-community-1.2.3-wasm32-unknown-unknown.zip",
            "https://agent2api.dev/api/plugins/community-wasm/download?repo=a&tag=v1.2.3&asset=other-1.2.3-wasm32-unknown-unknown.zip",
            "https://agent2api.dev/api/plugins/community-wasm/download?tag=v1.2.3&asset=future-community-1.2.3-wasm32-unknown-unknown.zip",
        ] {
            let catalog = json!({
                "plugins": [{
                    "id": "future-community",
                    "category": "agent",
                    "version": "1.2.3",
                    "tag": "v1.2.3",
                    "asset": {
                        "name": "future-community-1.2.3-wasm32-unknown-unknown.zip",
                        "url": bad_url,
                        "size": 345,
                        "target": "wasm32-unknown-unknown",
                        "sha256": HASH
                    }
                }]
            });
            let discovery = FeedKind::CommunityNativeV1
                .parse(catalog.as_object().unwrap(), 1)
                .unwrap();
            assert!(
                discovery.packages[0].releases[0].artifact.is_none(),
                "{bad_url}"
            );
        }

        // Older snapshots without asset_url stay discoverable but cannot be
        // resolved for community feeds; official feeds derive the fixed path.
        let release = DiscoveredRelease {
            release_ref: "v1.2.3".to_owned(),
            prerelease: false,
            official_task_delivery: false,
            artifact: Some(DiscoveryArtifact {
                version: "1.2.3".to_owned(),
                target: "wasm32-unknown-unknown".to_owned(),
                sha256: HASH.to_owned(),
                size: 345,
                asset_url: None,
            }),
            notes: None,
            page: None,
            published_at: None,
        };
        assert_eq!(
            release.asset_url(FeedKind::CommunityNativeV1, "future-community"),
            None
        );
        assert_eq!(
            release.asset_url(FeedKind::Official, "future-community").as_deref(),
            Some(
                "https://agent2api.dev/downloads/plugins/future-community/v1.2.3/future-community-1.2.3-wasm32-unknown-unknown.zip"
            )
        );
    }

    #[test]
    fn feed_display_metadata_is_captured_and_old_snapshots_deserialize() {
        let row = json!({
            "lastSyncedAt": 7,
            "plugins": [{
                "id": "meta-provider",
                "name": "Meta Provider",
                "category": "agent",
                "protocol": 1,
                "abi": 1,
                "enabled": true,
                "description": "Provides models",
                "homepage": "https://example.com/meta",
                "repository": "owner/meta",
                "downloads": 1234,
                "stars": 42,
                "providers": ["meta", {"id": "meta-alt", "label": "Meta Alt"}],
                "funding": [
                    "https://github.com/sponsors/meta",
                    {"url": "https://afdian.com/a/meta", "label": "请作者喝咖啡"},
                    "https://example.com/not-whitelisted"
                ],
                "releases": [{
                    "tag": "v0.2.0",
                    "body": "## Changes\n- faster",
                    "html_url": "https://example.com/meta/releases/v0.2.0",
                    "published_at": "2026-12-20T10:00:00Z",
                    "prerelease": false
                }]
            }]
        });
        let discovery = FeedKind::CommunityNativeV2
            .parse(row.as_object().unwrap(), 2)
            .unwrap();
        let pkg = &discovery.packages[0];
        assert_eq!(pkg.description.as_deref(), Some("Provides models"));
        assert_eq!(pkg.downloads, Some(1234));
        assert_eq!(pkg.stars, Some(42));
        assert_eq!(pkg.providers.len(), 2);
        assert_eq!(pkg.providers[1].label, "Meta Alt");
        assert_eq!(pkg.funding.len(), 2);
        assert_eq!(pkg.funding[0].url, "https://github.com/sponsors/meta");
        assert_eq!(pkg.funding[1].label, "请作者喝咖啡");
        let rel = &pkg.releases[0];
        assert_eq!(rel.published_at.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert_eq!(rel.notes.as_deref(), Some("## Changes\n- faster"));
        assert_eq!(
            rel.page.as_deref(),
            Some("https://example.com/meta/releases/v0.2.0")
        );

        // Snapshot serialized before display fields existed still loads.
        let mut value = serde_json::to_value(pkg).unwrap();
        let obj = value.as_object_mut().unwrap();
        for key in [
            "description",
            "repository",
            "homepage",
            "downloads",
            "stars",
            "providers",
            "funding",
        ] {
            obj.remove(key);
        }
        let reloaded: DiscoveredPackage = serde_json::from_value(value).unwrap();
        assert_eq!(reloaded.id, pkg.id);
        assert!(reloaded.description.is_none());
        assert!(reloaded.providers.is_empty());
        assert!(reloaded.funding.is_empty());
    }
}
