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
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DiscoveryArtifact {
    pub(crate) version: String,
    pub(crate) target: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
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
                        discovered.official_task_delivery &= row
                            .get("protocol")
                            .and_then(Value::as_u64)
                            == Some(1)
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
            packages.push(DiscoveredPackage {
                id: id.to_owned(),
                name: bounded_text(row.get("name")).unwrap_or(id).to_owned(),
                family: family.to_owned(),
                enabled,
                require_signed: row.get("requireSigned").and_then(Value::as_bool),
                status,
                releases,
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
                return native_artifact(category, value);
            }
            let raw = value
                .get("assets")?
                .as_array()
                .filter(|list| list.len() <= 32)?;
            let mut matched = raw
                .iter()
                .filter_map(|asset| official_artifact(id, category, asset));
            let first = matched.next()?;
            matched.next().is_none().then_some(first)
        });
        let official_task_delivery = self == Self::Official
            && category == Some(Category::ScheduledTask)
            && value.get("draft").and_then(Value::as_bool) == Some(false)
            && value.get("prerelease").and_then(Value::as_bool) == Some(false)
            && artifact.as_ref().is_some_and(|pin| {
                exact_storage_delivery(id, release_ref, &pin.version, value)
            });
        Some(DiscoveredRelease {
            release_ref: release_ref.to_owned(),
            prerelease: value.get("prerelease").and_then(Value::as_bool) == Some(true),
            official_task_delivery,
            artifact,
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
    let mut matches = assets.iter().filter(|asset| {
        asset.get("name").and_then(Value::as_str) == Some(name.as_str())
    });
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

fn official_artifact(id: &str, category: Category, value: &Value) -> Option<DiscoveryArtifact> {
    let name = bounded_text(value.get("name"))?;
    let prefix = format!("{id}-");
    let suffix = format!("-{}.zip", category.target());
    let version = name.strip_prefix(&prefix)?.strip_suffix(&suffix)?;
    let digest = value.get("digest")?.as_str()?.strip_prefix("sha256:")?;
    artifact(category, version, value.get("size")?, digest)
}

fn native_artifact(category: Category, release: &Value) -> Option<DiscoveryArtifact> {
    let declared = release.get("asset")?.as_object()?;
    if declared.get("target")?.as_str()? != category.target() {
        return None;
    }
    artifact(
        category,
        release.get("version")?.as_str()?,
        declared.get("size")?,
        declared.get("sha256")?.as_str()?,
    )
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
                            "browser_download_url": "https://not-a-download-target.example/unused.zip"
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
    fn official_snapshot_discovery_refresh_is_not_installable_and_preserves_last_good() {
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
        assert!(registry
            .prepare_verify(
                "upstream".to_owned(),
                VerifyInput {
                    plugin_id: package.id.clone(),
                    version: artifact.version.clone(),
                    expected_source_revision: 1,
                    expected_snapshot_revision: first.revision,
                },
            )
            .is_err());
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
                "size": 345,
                "target": "wasm32-unknown-unknown",
                "sha256": HASH
            },
        });
        for (kind, schema) in [
            (FeedKind::CommunityNativeV1, 1),
            (FeedKind::CommunityNativeV2, 2),
        ] {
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
            assert_eq!(only[0].artifact.as_ref().unwrap().version, "8.2.0");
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
}
