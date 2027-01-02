//! Administrator-managed plugin center metadata.
//!
//! This module owns sources, catalog snapshots, package verification previews,
//! explicit install approvals and the enable/disable/upgrade/rollback lifecycle.
//! It is only reachable from admin routes: native model routing never consults
//! this store, never starts a runner and never opens a synchronous database read
//! because of an installed plugin. All state transitions are validated against
//! an exact revision and share one transactional book. Audit entries are bounded
//! to the most recent events.
use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    io::Read,
};

use base64::engine::general_purpose;
use serde::{
    de::{self, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::artifacts::ArtifactStore;
use super::{Finding, Inspection, PackageKind};
use crate::storage::FileStore;

const KEY: &str = "plugin_center:v1";
/// Durable marker proving the built-in A2A default sources were seeded once.
/// Written atomically with the seeded sources so later requests/restarts never
/// re-add defaults an administrator deleted or edited.
pub(crate) const DEFAULT_SOURCES_MARKER_KEY: &str = "plugin_center_default_sources:v1";
/// Actor id recorded on the audit entries of the seeded default sources.
pub(crate) const DEFAULT_SOURCE_ACTOR: &str = "default-sources";
/// Built-in A2A feeds seeded once into an empty plugin center book:
/// `(source_id, feed_url)`. Signature format stays the default detached
/// zip SHA-256; official task custody requires an explicit `a2a_task_v1`
/// source configured with trusted keys by an administrator.
pub(crate) const DEFAULT_SOURCES: [(&str, &str); 2] = [
    ("a2a-official", official_task::CATALOG_URL),
    (
        "a2a-community",
        "https://cdn.agent2api.dev/agent2api/feeds/plugins/community-plugins.json",
    ),
];
const MAX_SOURCES: usize = 32;
const MAX_TRUSTED_KEYS: usize = 8;
// Enough room for the full A2A official catalog plus the community feed.
const MAX_INSTALLS: usize = 128;
const MAX_VERSIONS_PER_PLUGIN: usize = 16;
const MAX_PREVIEWS: usize = 128;
const MAX_AUDIT: usize = 256;
const MAX_BOOK_BYTES: usize = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 200;
const MAX_RELEASES: usize = 32;
const MAX_URL_BYTES: usize = 2048;
const MAX_KEY_ID_BYTES: usize = 64;
pub(crate) const MAX_CATALOG_BYTES: usize = crate::plugin_catalog::MAX_CATALOG_BYTES;

mod a2a_task_signature;
pub(crate) mod funding;
pub(crate) mod official_task;
pub(crate) mod updatable;
mod upstream_catalog;

use upstream_catalog::{FeedKind, UpstreamDiscovery};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SourceSignatureFormat {
    #[default]
    DetachedZipSha256,
    #[serde(rename = "a2a_task_v1")]
    A2aTaskV1,
}

impl SourceSignatureFormat {
    fn is_detached(&self) -> bool {
        *self == Self::DetachedZipSha256
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum SignatureDeclarationState {
    Absent,
    Malformed,
    Present,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct DeclaredSignature {
    state: SignatureDeclarationState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    algorithm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    value: Option<String>,
}

impl DeclaredSignature {
    fn absent() -> Self {
        Self {
            state: SignatureDeclarationState::Absent,
            algorithm: None,
            key_id: None,
            value: None,
        }
    }

    fn malformed() -> Self {
        Self {
            state: SignatureDeclarationState::Malformed,
            algorithm: None,
            key_id: None,
            value: None,
        }
    }

    fn present(algorithm: String, key_id: String, value: String) -> Self {
        Self {
            state: SignatureDeclarationState::Present,
            algorithm: Some(algorithm),
            key_id: Some(key_id),
            value: Some(value),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SignatureState {
    NotChecked,
    Unsigned,
    SignatureInvalid,
    Verified,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DigestState {
    NotChecked,
    Matched,
    Mismatch,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ModuleDigestState {
    NotChecked,
    MatchedCatalog,
    ComputedBinding,
    Mismatch,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum VerificationState {
    Verified,
    Unsigned,
    SignatureInvalid,
    DigestMismatch,
    LayoutRejected,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PluginState {
    Approved,
    Enabled,
    Disabled,
    Uninstalled,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Category {
    Agent,
    Web,
    ScheduledTask,
    LocalCollector,
}

impl Category {
    fn read(value: Option<&Value>) -> Option<Self> {
        match value {
            None => Some(Self::Agent),
            Some(value) => Self::read_family(value.as_str()?),
        }
    }

    fn read_family(family: &str) -> Option<Self> {
        match family.trim() {
            "" | "agent" | "provider" => Some(Self::Agent),
            "web" => Some(Self::Web),
            "scheduled_task" => Some(Self::ScheduledTask),
            "local_collector" => Some(Self::LocalCollector),
            _ => None,
        }
    }

    pub(crate) fn max_bytes(self) -> u64 {
        match self {
            Self::ScheduledTask => 2 * 1024 * 1024,
            Self::LocalCollector => 16 * 1024 * 1024,
            Self::Agent | Self::Web => 24 * 1024 * 1024,
        }
    }

    pub(crate) fn target(self) -> &'static str {
        match self {
            Self::ScheduledTask => "task-script",
            Self::LocalCollector | Self::Agent | Self::Web => "wasm32-unknown-unknown",
        }
    }

    pub(crate) fn package_kind(self) -> PackageKind {
        match self {
            Self::ScheduledTask => PackageKind::ScheduledTask,
            Self::LocalCollector => PackageKind::LocalCollector,
            Self::Agent | Self::Web => PackageKind::ProviderWasm,
        }
    }

    pub(crate) fn package_kind_name(self) -> &'static str {
        match self {
            Self::ScheduledTask => "scheduled_task",
            Self::LocalCollector => "local_collector",
            Self::Agent | Self::Web => "provider_wasm",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TrustedKey {
    key_id: String,
    public_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TrustedKeyInput {
    key_id: String,
    public_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SourceInput {
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) trusted_keys: Vec<TrustedKeyInput>,
    #[serde(default)]
    pub(crate) signature_format: Option<SourceSignatureFormat>,
    pub(crate) expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevisionInput {
    pub(crate) expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RefreshInput {
    pub(crate) expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VerifyInput {
    pub(crate) plugin_id: String,
    pub(crate) version: String,
    pub(crate) expected_source_revision: u64,
    pub(crate) expected_snapshot_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApproveInput {
    pub(crate) source_id: String,
    pub(crate) version: String,
    pub(crate) expected_install_revision: u64,
    pub(crate) expected_preview_revision: u64,
    #[serde(default)]
    pub(crate) acknowledge_unsigned: bool,
    #[serde(default)]
    pub(crate) confirm_permission_change: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VersionActionInput {
    pub(crate) version: String,
    pub(crate) expected_revision: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DefaultSourcesMarker {
    version: u8,
    seeded_at_utc_ms: i64,
    #[serde(default)]
    seeded_ids: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SourceConfig {
    id: String,
    url: String,
    revision: u64,
    trusted_keys: Vec<TrustedKey>,
    #[serde(default, skip_serializing_if = "SourceSignatureFormat::is_detached")]
    signature_format: SourceSignatureFormat,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CatalogRelease {
    version: String,
    enabled: bool,
    prerelease: bool,
    target: String,
    asset_url: String,
    size: u64,
    sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    module_sha256: Option<String>,
    signature: DeclaredSignature,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CatalogEntry {
    id: String,
    name: Option<String>,
    category: Category,
    enabled: bool,
    releases: Vec<CatalogRelease>,
    #[serde(default)]
    omitted_releases: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Snapshot {
    pub(crate) revision: u64,
    pub(crate) source_revision: u64,
    pub(crate) catalog_sha256: String,
    pub(crate) fetched_at_utc_ms: i64,
    pub(crate) schema_version: u8,
    pub(crate) entries: Vec<CatalogEntry>,
    pub(crate) omitted_entries: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) upstream_discovery: Option<UpstreamDiscovery>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) official_task_transport: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PermissionSet {
    #[serde(default)]
    requires: Vec<String>,
    #[serde(default)]
    origins: Vec<String>,
    #[serde(default)]
    helpers: Vec<String>,
    #[serde(default)]
    domains: Vec<String>,
    #[serde(default)]
    notify: bool,
    #[serde(default)]
    captcha: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    memory_mib: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    concurrency: Option<u64>,
    #[serde(default)]
    additional_fields: Vec<String>,
    #[serde(default)]
    roots: BTreeMap<String, u64>,
    #[serde(default)]
    uninspected_permission_fields: u64,
}

impl PermissionSet {
    /// Manifest capability tokens (`wasm.json` `requires`) of an approved version.
    #[allow(dead_code)] // Consumed by local check-in capability classification (sqlite-kv).
    pub(crate) fn requires(&self) -> &[String] {
        &self.requires
    }

    /// Declared network origins (`wasm.json` `origins`) of an approved version.
    #[allow(dead_code)]
    pub(crate) fn origins(&self) -> &[String] {
        &self.origins
    }

    /// Declared allowed root bucket counts (`wasm.json` `allowed_roots`) of an approved version.
    #[allow(dead_code)]
    pub(crate) fn roots(&self) -> &BTreeMap<String, u64> {
        &self.roots
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PreviewRecord {
    pub(crate) source_id: String,
    pub(crate) plugin_id: String,
    pub(crate) version: String,
    pub(crate) preview_revision: u64,
    pub(crate) source_revision: u64,
    pub(crate) snapshot_revision: u64,
    pub(crate) catalog_sha256: String,
    pub(crate) package_kind: String,
    pub(crate) category: Category,
    pub(crate) target: String,
    pub(crate) archive_sha256: Option<String>,
    pub(crate) archive_bytes: Option<u64>,
    pub(crate) declared_sha256: String,
    pub(crate) declared_bytes: u64,
    pub(crate) module_sha256: Option<String>,
    pub(crate) module_bytes: Option<u64>,
    pub(crate) digest_state: DigestState,
    pub(crate) module_digest_state: ModuleDigestState,
    #[serde(default, skip_serializing_if = "SourceSignatureFormat::is_detached")]
    pub(crate) signature_format: SourceSignatureFormat,
    pub(crate) signature_state: SignatureState,
    pub(crate) signature_detail: String,
    pub(crate) verification_state: VerificationState,
    pub(crate) permissions: Option<PermissionSet>,
    pub(crate) permissions_digest: Option<String>,
    pub(crate) layout_findings: Vec<String>,
    pub(crate) verified_at_utc_ms: i64,
    /// True when the preview was built from a feed discovery candidate
    /// (digest-pinned, never signature-verified) rather than a catalog entry.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) feed_candidate: bool,
}

impl PreviewRecord {
    pub(crate) fn installable(&self) -> bool {
        matches!(
            self.verification_state,
            VerificationState::Verified | VerificationState::Unsigned
        )
    }

    fn unsigned(&self) -> bool {
        self.verification_state == VerificationState::Unsigned
    }
}

/// Reserved pseudo-source id recorded on locally uploaded / directly fetched
/// packages. Local packages are digest-pinned by their own archive SHA-256 and
/// re-verified from the content-addressed artifact store on approval; they are
/// never auto-updated from a remote feed source.
pub(crate) const LOCAL_UPLOAD_SOURCE_ID: &str = "local-upload";
const LOCAL_PREVIEWS_KEY: &str = "plugin_local_previews:v1";
const MAX_LOCAL_PREVIEWS: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LocalPackagePreviewRecord {
    pub(crate) preview: PreviewRecord,
    pub(crate) expected_install_revision: u64,
    pub(crate) previous_permissions: Option<PermissionSet>,
    pub(crate) permission_change_from: Option<String>,
}

type LocalPreviewMap = BTreeMap<String, LocalPackagePreviewRecord>;

/// Upper bound for local package uploads / direct URL downloads (24 MiB, the
/// largest package kind limit). Per-kind limits are enforced again after the
/// package kind is identified from its manifest.
pub(crate) fn local_package_max_bytes() -> usize {
    PackageKind::ProviderWasm.max_bytes()
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct PluginCompatibilityItem {
    pub(crate) plugin_id: String,
    pub(crate) state: PluginState,
    pub(crate) active_version: Option<String>,
    pub(crate) package_compatible: bool,
    pub(crate) runtime_ready: bool,
    pub(crate) runner_attached: bool,
    pub(crate) runtime_authorized: bool,
    pub(crate) issues: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ApprovalRecord {
    pub(crate) approved_by: String,
    pub(crate) approved_at_utc_ms: i64,
    pub(crate) revision: u64,
    pub(crate) permissions_digest: String,
    pub(crate) archive_sha256: String,
    pub(crate) module_sha256: String,
    #[serde(default, skip_serializing_if = "SourceSignatureFormat::is_detached")]
    pub(crate) signature_format: SourceSignatureFormat,
    pub(crate) signature_state: SignatureState,
    pub(crate) permission_change_confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) permission_change_from: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VersionRecord {
    pub(crate) version: String,
    pub(crate) package_kind: String,
    pub(crate) category: Category,
    pub(crate) source_id: String,
    pub(crate) source_revision: u64,
    pub(crate) snapshot_revision: u64,
    pub(crate) catalog_sha256: String,
    pub(crate) archive_sha256: String,
    pub(crate) archive_bytes: u64,
    pub(crate) module_sha256: String,
    pub(crate) module_bytes: u64,
    #[serde(default, skip_serializing_if = "SourceSignatureFormat::is_detached")]
    pub(crate) signature_format: SourceSignatureFormat,
    pub(crate) signature_state: SignatureState,
    pub(crate) signature_detail: String,
    pub(crate) verification_state: VerificationState,
    pub(crate) permissions: PermissionSet,
    pub(crate) permissions_digest: String,
    pub(crate) approval: ApprovalRecord,
    pub(crate) installed: bool,
    pub(crate) installed_at_utc_ms: Option<i64>,
    pub(crate) last_activated_at_utc_ms: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct InstallRecord {
    pub(crate) plugin_id: String,
    pub(crate) revision: u64,
    pub(crate) state: PluginState,
    pub(crate) active_version: Option<String>,
    pub(crate) versions: BTreeMap<String, VersionRecord>,
}

impl InstallRecord {
    pub(crate) fn enabled(&self) -> bool {
        self.state == PluginState::Enabled
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AuditEvent {
    seq: u64,
    at_utc_ms: i64,
    actor_id: String,
    action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plugin_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    revision: Option<u64>,
    #[serde(default)]
    detail: BTreeMap<String, String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    schema: u8,
    instance_id: String,
    sources: BTreeMap<String, SourceConfig>,
    snapshots: BTreeMap<String, Snapshot>,
    previews: BTreeMap<String, PreviewRecord>,
    installs: BTreeMap<String, InstallRecord>,
    audit_seq: u64,
    audit: Vec<AuditEvent>,
}

impl Book {
    fn new() -> Self {
        Self {
            schema: 1,
            instance_id: Uuid::new_v4().to_string(),
            sources: BTreeMap::new(),
            snapshots: BTreeMap::new(),
            previews: BTreeMap::new(),
            installs: BTreeMap::new(),
            audit_seq: 0,
            audit: Vec::new(),
        }
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1
                && canonical_uuid(&self.instance_id)
                && self.sources.len() <= MAX_SOURCES
                && self.snapshots.len() <= MAX_SOURCES
                && self.previews.len() <= MAX_PREVIEWS
                && self.installs.len() <= MAX_INSTALLS
                && self.audit.len() <= MAX_AUDIT,
            Refusal::Corrupt
        );
        let mut previous_seq = 0;
        for event in &self.audit {
            anyhow::ensure!(
                event.seq > previous_seq
                    && event.seq <= self.audit_seq
                    && actor_valid(&event.actor_id)
                    && action_valid(&event.action)
                    && event.detail.len() <= 16
                    && event
                        .detail
                        .iter()
                        .all(|(k, v)| k.len() <= 64 && v.len() <= 256),
                Refusal::Corrupt
            );
            previous_seq = event.seq;
        }
        for (id, source) in &self.sources {
            anyhow::ensure!(
                id == &source.id
                    && valid_slug_id(id)
                    && source.revision >= 1
                    && validate_https_url(&source.url).is_ok()
                    && trusted_keys_valid(&source.trusted_keys)
                    && (source.signature_format != SourceSignatureFormat::A2aTaskV1
                        || !source.trusted_keys.is_empty()),
                Refusal::Corrupt
            );
        }
        for (source_id, snapshot) in &self.snapshots {
            anyhow::ensure!(
                self.sources.contains_key(source_id)
                    && snapshot.revision >= 1
                    && snapshot.source_revision >= 1
                    && is_digest(&snapshot.catalog_sha256)
                    && matches!(snapshot.schema_version, 1 | 2)
                    && snapshot.entries.len() <= MAX_ENTRIES
                    && snapshot.omitted_entries <= MAX_ENTRIES
                    && snapshot.entries.iter().all(entry_valid)
                    && snapshot
                        .upstream_discovery
                        .as_ref()
                        .is_none_or(|discovery| {
                            snapshot.entries.is_empty()
                                && !discovery.packages.is_empty()
                                && discovery.packages.len() <= MAX_ENTRIES
                        })
                    && (!snapshot.official_task_transport
                        || snapshot
                            .upstream_discovery
                            .as_ref()
                            .is_some_and(|discovery| discovery.feed_kind == FeedKind::Official)),
                Refusal::Corrupt
            );
        }
        for (key, preview) in &self.previews {
            anyhow::ensure!(
                self.sources.contains_key(&preview.source_id)
                    && key
                        == &preview_key(&preview.source_id, &preview.plugin_id, &preview.version)
                    && valid_id_like(&preview.plugin_id)
                    && super::valid_version(&preview.version)
                    && preview.preview_revision >= 1
                    && is_digest(&preview.catalog_sha256)
                    && is_digest(&preview.declared_sha256)
                    && preview.declared_bytes > 0
                    && preview.archive_sha256.as_deref().is_none_or(is_digest)
                    && preview.module_sha256.as_deref().is_none_or(is_digest)
                    && preview.permissions_digest.as_deref().is_none_or(is_digest),
                Refusal::Corrupt
            );
        }
        for (plugin_id, install) in &self.installs {
            anyhow::ensure!(
                plugin_id == &install.plugin_id
                    && valid_id_like(plugin_id)
                    && install.revision >= 1
                    && install.versions.len() <= MAX_VERSIONS_PER_PLUGIN,
                Refusal::Corrupt
            );
            match install.state {
                PluginState::Uninstalled => anyhow::ensure!(
                    install.active_version.is_none() && install.versions.is_empty(),
                    Refusal::Corrupt
                ),
                PluginState::Approved => {
                    anyhow::ensure!(install.active_version.is_none(), Refusal::Corrupt)
                }
                PluginState::Enabled | PluginState::Disabled => {
                    let active = install
                        .active_version
                        .as_ref()
                        .and_then(|version| install.versions.get(version))
                        .ok_or(Refusal::Corrupt)?;
                    anyhow::ensure!(active.installed, Refusal::Corrupt);
                }
            }
            for (version, record) in &install.versions {
                anyhow::ensure!(
                    version == &record.version
                        && super::valid_version(version)
                        && is_digest(&record.catalog_sha256)
                        && is_digest(&record.archive_sha256)
                        && record.archive_bytes > 0
                        && is_digest(&record.module_sha256)
                        && record.module_bytes > 0
                        && is_digest(&record.permissions_digest)
                        && is_digest(&record.approval.permissions_digest)
                        && is_digest(&record.approval.archive_sha256)
                        && is_digest(&record.approval.module_sha256)
                        && valid_actor_id(&record.approval.approved_by)
                        && record.approval.revision >= 1,
                    Refusal::Corrupt
                );
            }
        }
        anyhow::ensure!(
            serde_json::to_vec(self)?.len() <= MAX_BOOK_BYTES,
            Refusal::Corrupt
        );
        Ok(())
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("plugin center requires local SQLite storage")]
    Storage,
    #[error("invalid plugin center input")]
    Input,
    #[error("plugin source URL is invalid")]
    InvalidUrl,
    #[error("plugin catalog is invalid")]
    InvalidCatalog,
    #[error("plugin source or install record not found")]
    NotFound,
    #[error("plugin source or snapshot revision changed")]
    Conflict,
    #[error("plugin catalog snapshot is missing or stale")]
    SnapshotMissing,
    #[error("plugin preview is missing or stale")]
    PreviewMissing,
    #[error("exact plugin version not found or disabled")]
    ReleaseNotFound,
    #[error("plugin package did not pass verification")]
    NotInstallable,
    #[error("unsigned plugin package requires explicit acknowledgement")]
    UnsignedNotAcknowledged,
    #[error("plugin permissions changed; explicit re-approval is required")]
    PermissionChangeRequiresApproval,
    #[error("this plugin version is already approved with different evidence")]
    VersionEvidenceConflict,
    #[error("plugin approval is stale; re-approval is required")]
    ApprovalStale,
    #[error("plugin state does not permit this operation")]
    InvalidState,
    #[error("plugin center capacity reached")]
    Capacity,
    #[error("plugin package exceeds size limits")]
    PackageTooLarge,
    #[error("plugin package artifact could not be stored")]
    Artifact,
    #[error("feed plugin download metadata requires a source refresh")]
    FeedRefreshRequired,
    #[error("official task packages require the custody verification path")]
    FeedCustodyRequired,
    #[error("plugin center metadata integrity error")]
    Corrupt,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct SourceView {
    pub(crate) id: String,
    pub(crate) url: String,
    pub(crate) revision: u64,
    pub(crate) trusted_keys: Vec<TrustedKey>,
    pub(crate) signature_format: SourceSignatureFormat,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot: Option<Snapshot>,
}

/// True for a built-in default source whose snapshot has not captured any
/// upstream discovery package yet. The admin list handler uses this to schedule
/// a one-shot background refresh; a failed fetch leaves the snapshot absent
/// instead of fabricating an empty one.
pub(crate) fn default_source_needs_refresh(source: &SourceView) -> bool {
    DEFAULT_SOURCES
        .iter()
        .any(|(id, url)| source.id == *id && source.url == *url)
        && source
            .snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.upstream_discovery.as_ref())
            .is_none_or(|discovery| discovery.packages.is_empty())
}

impl SourceView {
    fn from_book(book: &Book, source: &SourceConfig) -> Self {
        Self {
            id: source.id.clone(),
            url: source.url.clone(),
            revision: source.revision,
            trusted_keys: source.trusted_keys.clone(),
            signature_format: source.signature_format,
            snapshot: book.snapshots.get(&source.id).cloned(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct RefreshTarget {
    source_id: String,
    url: String,
    revision: u64,
    previous_snapshot_revision: u64,
    official_task_transport: bool,
}

impl RefreshTarget {
    pub(crate) fn source_url(&self) -> &str {
        &self.url
    }

    pub(crate) fn needs_official_task_transport(&self) -> bool {
        self.official_task_transport
    }
}

#[derive(Clone)]
pub(crate) struct PackageTarget {
    source_id: String,
    source_revision: u64,
    snapshot_revision: u64,
    catalog_sha256: String,
    trusted_keys: Vec<TrustedKey>,
    plugin_id: String,
    version: String,
    category: Category,
    kind: PackageKind,
    asset_url: String,
    declared_bytes: u64,
    declared_sha256: String,
    declared_module_sha256: Option<String>,
    declared_signature: DeclaredSignature,
    signature_format: SourceSignatureFormat,
    /// Feed discovery candidate: pinned by snapshot size/SHA-256 only. Never
    /// signature-verified, so its preview stays `unsigned` and needs explicit
    /// administrator acknowledgement before approval.
    feed_candidate: bool,
}

impl PackageTarget {
    pub(crate) fn asset_url(&self) -> &str {
        &self.asset_url
    }

    pub(crate) fn max_download_bytes(&self) -> usize {
        self.kind.max_bytes()
    }

    #[cfg(test)]
    pub(crate) fn is_feed_candidate(&self) -> bool {
        self.feed_candidate
    }
}

pub(crate) struct Registry<'a> {
    store: &'a FileStore,
    artifacts: Option<ArtifactStore>,
}

impl<'a> Registry<'a> {
    #[cfg(test)]
    pub(crate) fn new(store: &'a FileStore) -> anyhow::Result<Self> {
        anyhow::ensure!(store.supports_plugin_metadata(), Refusal::Storage);
        Ok(Self {
            store,
            artifacts: None,
        })
    }

    /// Read-only handle for callers that only need the install book and its
    /// update assessment (never artifact file access), e.g. the installed-script
    /// inventory shared with automatic maintenance.
    pub(crate) fn read_only(store: &'a FileStore) -> anyhow::Result<Self> {
        anyhow::ensure!(store.supports_plugin_metadata(), Refusal::Storage);
        Ok(Self {
            store,
            artifacts: None,
        })
    }

    pub(crate) fn with_artifacts(
        store: &'a FileStore,
        data_dir: impl AsRef<std::path::Path>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(store.supports_plugin_metadata(), Refusal::Storage);
        Ok(Self {
            store,
            artifacts: Some(ArtifactStore::new(data_dir.as_ref())),
        })
    }

    fn load_book(&self) -> anyhow::Result<Option<Book>> {
        let Some(book) = self.store.get::<Book>(KEY)? else {
            return Ok(None);
        };
        book.validate()?;
        Ok(Some(book))
    }

    /// Idempotently seed the built-in A2A official/community feeds exactly once.
    ///
    /// The marker key is written atomically with the seeded sources. Once it
    /// exists, admin deletions or edits of the defaults stick across requests
    /// and restarts. Existing sources are never overwritten; a default is
    /// skipped when its id is already taken or its URL is already configured
    /// under another id.
    pub(crate) fn ensure_default_sources(&self) -> anyhow::Result<bool> {
        if self
            .store
            .get::<DefaultSourcesMarker>(DEFAULT_SOURCES_MARKER_KEY)?
            .is_some()
        {
            return Ok(false);
        }
        let marker_key = DEFAULT_SOURCES_MARKER_KEY;
        let result = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.unwrap_or_else(Book::new);
                book.validate()?;
                let now = now_utc_ms();
                let mut seeded_ids = Vec::new();
                for (id, url) in DEFAULT_SOURCES {
                    if book.sources.contains_key(id)
                        || book.sources.values().any(|source| source.url == url)
                    {
                        continue;
                    }
                    anyhow::ensure!(book.sources.len() < MAX_SOURCES, Refusal::Capacity);
                    validate_https_url(url)?;
                    book.sources.insert(
                        id.to_owned(),
                        SourceConfig {
                            id: id.to_owned(),
                            url: url.to_owned(),
                            revision: 1,
                            trusted_keys: Vec::new(),
                            signature_format: SourceSignatureFormat::DetachedZipSha256,
                        },
                    );
                    push_audit(
                        &mut book,
                        DEFAULT_SOURCE_ACTOR,
                        "source_configured",
                        Some(id),
                        None,
                        None,
                        Some(1),
                        detail([
                            ("changed_url", "true".to_owned()),
                            ("trusted_key_count", "0".to_owned()),
                            ("seeded_default", "true".to_owned()),
                        ])?,
                        now,
                    )?;
                    seeded_ids.push(id.to_owned());
                }
                book.validate()?;
                let marker = DefaultSourcesMarker {
                    version: 1,
                    seeded_at_utc_ms: now,
                    seeded_ids,
                };
                Ok((
                    book,
                    vec![(marker_key.to_owned(), serde_json::to_value(&marker)?)],
                ))
            });
        match result {
            Ok(_) => Ok(true),
            Err(error) => {
                // A concurrent request may have seeded first: the marker write
                // is insert-only, so its presence proves another transaction won.
                if self
                    .store
                    .get::<DefaultSourcesMarker>(DEFAULT_SOURCES_MARKER_KEY)?
                    .is_some()
                {
                    Ok(false)
                } else {
                    Err(error)
                }
            }
        }
    }

    pub(crate) fn list_sources(&self) -> anyhow::Result<Vec<SourceView>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        Ok(book
            .sources
            .values()
            .map(|source| SourceView::from_book(&book, source))
            .collect())
    }

    /// Catalog display names keyed by plugin id, across every source snapshot.
    /// Missing/blank names are omitted so callers can fall back to the id.
    ///
    /// A snapshot carries either signed `entries` or an `upstream_discovery`
    /// package list (the official feed production shape, where `entries` is
    /// empty and display names live in `upstream_discovery.packages`).
    /// Entry names take priority; discovery package names fill the remaining
    /// ids. Read-only projection: installs, locks and pre-enrollments are not
    /// touched.
    pub(crate) fn catalog_names(&self) -> anyhow::Result<BTreeMap<String, String>> {
        let Some(book) = self.load_book()? else {
            return Ok(BTreeMap::new());
        };
        let mut names = BTreeMap::new();
        for snapshot in book.snapshots.values() {
            for entry in &snapshot.entries {
                if let Some(name) = entry.name.as_deref().map(str::trim) {
                    if !name.is_empty() {
                        names
                            .entry(entry.id.clone())
                            .or_insert_with(|| name.to_owned());
                    }
                }
            }
        }
        for snapshot in book.snapshots.values() {
            let Some(discovery) = snapshot.upstream_discovery.as_ref() else {
                continue;
            };
            for package in &discovery.packages {
                let name = package.name.trim();
                if !name.is_empty() {
                    names
                        .entry(package.id.clone())
                        .or_insert_with(|| name.to_owned());
                }
            }
        }
        Ok(names)
    }

    pub(crate) fn save_source(
        &self,
        id: String,
        input: SourceInput,
        actor: String,
    ) -> anyhow::Result<SourceView> {
        anyhow::ensure!(valid_slug_id(&id) && valid_actor_id(&actor), Refusal::Input);
        validate_https_url(&input.url)?;
        anyhow::ensure!(input.trusted_keys.len() <= MAX_TRUSTED_KEYS, Refusal::Input);
        let mut trusted_keys = input
            .trusted_keys
            .iter()
            .map(|key| {
                anyhow::ensure!(valid_key_id(&key.key_id), Refusal::Input);
                let public_key =
                    normalize_public_key(&key.public_key).map_err(|_| Refusal::Input)?;
                Ok(TrustedKey {
                    key_id: key.key_id.clone(),
                    public_key,
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        trusted_keys.sort_by(|a, b| a.key_id.cmp(&b.key_id));
        anyhow::ensure!(
            trusted_keys
                .windows(2)
                .all(|pair| pair[0].key_id != pair[1].key_id),
            Refusal::Input
        );
        let return_id = id.clone();
        let url = input.url;
        let expected_revision = input.expected_revision;
        let requested_format = input.signature_format;
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.unwrap_or_else(Book::new);
                book.validate()?;
                let now = now_utc_ms();
                let existing = book.sources.get(&id).cloned();
                let signature_format = if let Some(old) = &existing {
                    anyhow::ensure!(
                        requested_format.is_none_or(|format| format == old.signature_format),
                        Refusal::Conflict
                    );
                    old.signature_format
                } else {
                    requested_format.unwrap_or_default()
                };
                anyhow::ensure!(
                    signature_format != SourceSignatureFormat::A2aTaskV1
                        || !trusted_keys.is_empty(),
                    Refusal::Input
                );
                let changed_url = existing.as_ref().is_some_and(|source| source.url != url);
                match existing {
                    Some(mut source) => {
                        anyhow::ensure!(
                            source.revision == expected_revision && expected_revision >= 1,
                            Refusal::Conflict
                        );
                        source.revision =
                            source.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                        source.url = url;
                        source.trusted_keys = trusted_keys;
                        let revision = source.revision;
                        book.sources.insert(id.clone(), source);
                        if changed_url {
                            book.snapshots.remove(&id);
                            book.previews.retain(|_, preview| preview.source_id != id);
                        }
                        let key_count = book
                            .sources
                            .get(&id)
                            .map(|source| source.trusted_keys.len())
                            .unwrap_or(0);
                        push_audit(
                            &mut book,
                            &actor,
                            "source_updated",
                            Some(&id),
                            None,
                            None,
                            Some(revision),
                            detail([
                                ("changed_url", changed_url.to_string()),
                                ("trusted_key_count", key_count.to_string()),
                            ])?,
                            now,
                        )?;
                    }
                    None => {
                        anyhow::ensure!(expected_revision == 0, Refusal::Conflict);
                        anyhow::ensure!(book.sources.len() < MAX_SOURCES, Refusal::Capacity);
                        let source = SourceConfig {
                            id: id.clone(),
                            url,
                            revision: 1,
                            trusted_keys,
                            signature_format,
                        };
                        let revision = source.revision;
                        let key_count = source.trusted_keys.len();
                        book.sources.insert(id.clone(), source);
                        push_audit(
                            &mut book,
                            &actor,
                            "source_configured",
                            Some(&id),
                            None,
                            None,
                            Some(revision),
                            detail([
                                ("changed_url", "true".to_owned()),
                                ("trusted_key_count", key_count.to_string()),
                            ])?,
                            now,
                        )?;
                    }
                }
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.sources
            .get(&return_id)
            .map(|source| SourceView::from_book(&book, source))
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn remove_source(
        &self,
        source_id: String,
        input: RevisionInput,
        actor: String,
    ) -> anyhow::Result<SourceView> {
        anyhow::ensure!(
            valid_slug_id(&source_id) && valid_actor_id(&actor) && input.expected_revision >= 1,
            Refusal::Input
        );
        let before = self.load_book()?.ok_or(Refusal::NotFound)?;
        let source = before
            .sources
            .get(&source_id)
            .cloned()
            .ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            source.revision == input.expected_revision,
            Refusal::Conflict
        );
        let return_id = source_id.clone();
        let removed = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let source = book
                    .sources
                    .get(&return_id)
                    .cloned()
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    source.revision == input.expected_revision,
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    !book.installs.values().any(|install| {
                        install.state != PluginState::Uninstalled
                            && install
                                .versions
                                .values()
                                .any(|version| version.source_id.as_str() == return_id.as_str())
                    }),
                    Refusal::InvalidState
                );
                let removed_snapshot = usize::from(book.snapshots.remove(&return_id).is_some());
                let previews_before = book.previews.len();
                book.previews
                    .retain(|_, preview| preview.source_id != return_id);
                let removed_previews = previews_before - book.previews.len();
                book.sources.remove(&return_id);
                push_audit(
                    &mut book,
                    &actor,
                    "source_removed",
                    Some(&return_id),
                    None,
                    None,
                    Some(source.revision),
                    detail([
                        ("removed_snapshot", removed_snapshot.to_string()),
                        ("removed_previews", removed_previews.to_string()),
                    ])?,
                    now_utc_ms(),
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        let _ = removed;
        Ok(SourceView {
            id: source.id,
            url: source.url,
            revision: source.revision,
            trusted_keys: source.trusted_keys,
            signature_format: source.signature_format,
            snapshot: None,
        })
    }

    pub(crate) fn prepare_refresh(
        &self,
        source_id: &str,
        input: RefreshInput,
    ) -> anyhow::Result<RefreshTarget> {
        anyhow::ensure!(
            valid_slug_id(source_id) && input.expected_revision >= 1,
            Refusal::Input
        );
        let book = self.load_book()?.ok_or(Refusal::NotFound)?;
        let source = book.sources.get(source_id).ok_or(Refusal::NotFound)?;
        anyhow::ensure!(
            source.revision == input.expected_revision,
            Refusal::Conflict
        );
        Ok(RefreshTarget {
            source_id: source.id.clone(),
            url: source.url.clone(),
            revision: source.revision,
            official_task_transport: source.url == official_task::CATALOG_URL
                && source.signature_format == SourceSignatureFormat::A2aTaskV1,
            previous_snapshot_revision: book
                .snapshots
                .get(source_id)
                .map_or(0, |snapshot| snapshot.revision),
        })
    }

    pub(crate) fn record_refresh(
        &self,
        target: RefreshTarget,
        catalog_bytes: &[u8],
        actor: String,
    ) -> anyhow::Result<SourceView> {
        anyhow::ensure!(
            !target.needs_official_task_transport(),
            Refusal::NotInstallable
        );
        self.record_refresh_inner(target, catalog_bytes, actor)
    }

    pub(crate) fn record_official_task_refresh(
        &self,
        target: RefreshTarget,
        catalog: official_task::DirectCatalog,
        actor: String,
    ) -> anyhow::Result<SourceView> {
        anyhow::ensure!(
            target.needs_official_task_transport(),
            Refusal::NotInstallable
        );
        self.record_refresh_inner(target, catalog.bytes(), actor)
    }

    fn record_refresh_inner(
        &self,
        target: RefreshTarget,
        catalog_bytes: &[u8],
        actor: String,
    ) -> anyhow::Result<SourceView> {
        anyhow::ensure!(valid_actor_id(&actor), Refusal::Input);
        let parsed = parse_catalog_for_feed(catalog_bytes, FeedKind::from_url(&target.url))?;
        if target.official_task_transport {
            anyhow::ensure!(
                parsed.upstream_discovery.as_ref().is_some_and(|row| {
                    row.feed_kind == FeedKind::Official
                        && row.reported_revision.is_some_and(|revision| revision > 0)
                }),
                Refusal::InvalidCatalog
            );
        }
        let return_id = target.source_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let source_revision = book
                    .sources
                    .get(&target.source_id)
                    .map(|source| source.revision)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    source_revision == target.revision && target.revision >= 1,
                    Refusal::Conflict
                );
                let previous = book.snapshots.get(&target.source_id);
                let previous_revision = previous.map_or(0, |snapshot| snapshot.revision);
                // Two fetches can start at the same source configuration
                // revision. Do not let the slower response overwrite the winner.
                anyhow::ensure!(
                    previous_revision == target.previous_snapshot_revision,
                    Refusal::Conflict
                );
                if let Some(previous) = previous {
                    if let Some(reported) = previous
                        .upstream_discovery
                        .as_ref()
                        .and_then(|old| old.reported_revision)
                    {
                        anyhow::ensure!(
                            parsed
                                .upstream_discovery
                                .as_ref()
                                .and_then(|new| new.reported_revision)
                                .is_some_and(|next| {
                                    next >= reported
                                        && (!previous.official_task_transport
                                            || next > reported
                                            || previous.catalog_sha256 == parsed.catalog_sha256)
                                }),
                            Refusal::Conflict
                        );
                    }
                    if previous.source_revision == source_revision
                        && previous.catalog_sha256 == parsed.catalog_sha256
                        && previous.official_task_transport == target.official_task_transport
                        && previous
                            .upstream_discovery
                            .as_ref()
                            .map(|row| row.feed_kind)
                            == parsed.upstream_discovery.as_ref().map(|row| row.feed_kind)
                    {
                        // Identical payload doesn't invalidate review tokens.
                        return Ok((book, Vec::new()));
                    }
                }
                let revision = previous_revision.checked_add(1).ok_or(Refusal::Capacity)?;
                let now = now_utc_ms();
                let entry_count = parsed.entries.len();
                let snapshot = Snapshot {
                    revision,
                    source_revision,
                    catalog_sha256: parsed.catalog_sha256.clone(),
                    fetched_at_utc_ms: now,
                    schema_version: parsed.schema_version,
                    entries: parsed.entries,
                    omitted_entries: parsed.omitted_entries,
                    upstream_discovery: parsed.upstream_discovery,
                    official_task_transport: target.official_task_transport,
                };
                book.snapshots.insert(target.source_id.clone(), snapshot);
                push_audit(
                    &mut book,
                    &actor,
                    "source_catalog_refreshed",
                    Some(&target.source_id),
                    None,
                    None,
                    Some(revision),
                    detail([
                        ("catalog_sha256", parsed.catalog_sha256),
                        ("entry_count", entry_count.to_string()),
                        ("source_revision", source_revision.to_string()),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.sources
            .get(&return_id)
            .map(|source| SourceView::from_book(&book, source))
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn prepare_verify(
        &self,
        source_id: String,
        input: VerifyInput,
    ) -> anyhow::Result<PackageTarget> {
        anyhow::ensure!(
            valid_slug_id(&source_id)
                && valid_id_like(&input.plugin_id)
                && super::valid_version(&input.version)
                && input.expected_source_revision >= 1
                && input.expected_snapshot_revision >= 1,
            Refusal::Input
        );
        let book = self.load_book()?.ok_or(Refusal::NotFound)?;
        lookup_package_target(&book, &source_id, &input)
    }

    pub(crate) fn record_verify(
        &self,
        target: PackageTarget,
        package_bytes: &[u8],
        actor: String,
    ) -> anyhow::Result<PreviewRecord> {
        anyhow::ensure!(valid_actor_id(&actor), Refusal::Input);
        let PackageInspection {
            preview: mut draft,
            module_bytes,
            ..
        } = verify_package_bytes(&target, package_bytes)?;
        let artifacts = self.artifacts.as_ref().filter(|_| draft.installable());
        if let Some(artifacts) = artifacts {
            let archive_sha256 = draft
                .archive_sha256
                .as_deref()
                .ok_or(Refusal::NotInstallable)?;
            let archive_bytes = draft.archive_bytes.ok_or(Refusal::NotInstallable)?;
            let module_sha256 = draft
                .module_sha256
                .as_deref()
                .ok_or(Refusal::NotInstallable)?;
            let module_len = draft.module_bytes.ok_or(Refusal::NotInstallable)?;
            let module_slice = module_bytes.as_deref().ok_or(Refusal::NotInstallable)?;
            let stored_archive = artifacts
                .put_archive(package_bytes, target.kind)
                .map_err(|_| Refusal::Artifact)?;
            anyhow::ensure!(
                stored_archive == archive_sha256 && package_bytes.len() as u64 == archive_bytes,
                Refusal::Artifact
            );
            let stored_module = artifacts
                .put_module(module_slice, target.kind)
                .map_err(|_| Refusal::Artifact)?;
            anyhow::ensure!(
                stored_module == module_sha256 && module_slice.len() as u64 == module_len,
                Refusal::Artifact
            );
        }
        let key = preview_key(&target.source_id, &target.plugin_id, &target.version);
        let return_key = key.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let source = book
                    .sources
                    .get(&target.source_id)
                    .cloned()
                    .ok_or(Refusal::NotFound)?;
                let snapshot = book
                    .snapshots
                    .get(&target.source_id)
                    .ok_or(Refusal::SnapshotMissing)?;
                anyhow::ensure!(
                    source.revision == target.source_revision
                        && snapshot.revision == target.snapshot_revision
                        && snapshot.catalog_sha256 == target.catalog_sha256,
                    Refusal::Conflict
                );
                // The exact release must still identify the same declared evidence.
                let current = if target.feed_candidate {
                    lookup_discovery_target(
                        &target.source_id,
                        &source,
                        snapshot,
                        &target.plugin_id,
                        &target.version,
                        target.source_revision,
                        target.snapshot_revision,
                    )?
                } else {
                    lookup_release_from_snapshot(
                        &target.source_id,
                        &source,
                        snapshot,
                        &target.plugin_id,
                        &target.version,
                        target.source_revision,
                        target.snapshot_revision,
                    )?
                };
                anyhow::ensure!(
                    current.feed_candidate == target.feed_candidate
                        && current.category == target.category
                        && current.declared_sha256 == target.declared_sha256
                        && current.declared_bytes == target.declared_bytes
                        && current.declared_module_sha256 == target.declared_module_sha256
                        && current.signature_format == target.signature_format
                        && current.asset_url == target.asset_url,
                    Refusal::Conflict
                );
                let previous_revision = book
                    .previews
                    .get(&key)
                    .map(|preview| preview.preview_revision)
                    .unwrap_or(0);
                if !book.previews.contains_key(&key) {
                    anyhow::ensure!(book.previews.len() < MAX_PREVIEWS, Refusal::Capacity);
                }
                let preview_revision = previous_revision.checked_add(1).ok_or(Refusal::Capacity)?;
                let now = now_utc_ms();
                draft.preview_revision = preview_revision;
                draft.verified_at_utc_ms = now;
                let verification_state = draft.verification_state;
                let digest_state = draft.digest_state;
                let module_digest_state = draft.module_digest_state;
                let signature_state = draft.signature_state;
                book.previews.insert(key.clone(), draft.clone());
                push_audit(
                    &mut book,
                    &actor,
                    "package_previewed",
                    Some(&target.source_id),
                    Some(&target.plugin_id),
                    Some(&target.version),
                    None,
                    detail([
                        ("preview_revision", preview_revision.to_string()),
                        ("verification_state", serialized_name(verification_state)),
                        ("digest_state", serialized_name(digest_state)),
                        ("module_digest_state", serialized_name(module_digest_state)),
                        ("signature_state", serialized_name(signature_state)),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.previews
            .get(&return_key)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn list_installs(&self) -> anyhow::Result<Vec<InstallRecord>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        Ok(book.installs.values().cloned().collect())
    }

    /// Verify an uploaded (or directly fetched) ZIP package against its own
    /// SHA-256, manifest identity, layout and current runner policy, stage its
    /// artifacts by content digest, and record a pending local preview.
    pub(crate) fn preview_local_package(
        &self,
        bytes: &[u8],
        actor: String,
    ) -> anyhow::Result<LocalPackagePreviewRecord> {
        anyhow::ensure!(valid_actor_id(&actor), Refusal::Input);
        anyhow::ensure!(
            !bytes.is_empty() && bytes.len() <= local_package_max_bytes(),
            if bytes.is_empty() {
                Refusal::Input
            } else {
                Refusal::PackageTooLarge
            }
        );
        let artifacts = self.artifacts.as_ref().ok_or(Refusal::Storage)?;
        let digest: [u8; 32] = Sha256::digest(bytes).into();
        let digest_hex = hex::encode(digest);

        let mut chosen: Option<(PackageKind, String, String, Category)> = None;
        for kind in [
            PackageKind::ProviderWasm,
            PackageKind::LocalCollector,
            PackageKind::ScheduledTask,
        ] {
            let Some(inspection) = super::inspect(bytes, Some(digest), kind) else {
                continue;
            };
            if inspection.layout != super::Layout::Recognized || !inspection.findings.is_empty() {
                continue;
            }
            let found = if let Some(pack) = inspection.pack.as_ref() {
                let category = if pack.provider_category.as_deref() == Some("web") {
                    Category::Web
                } else {
                    Category::Agent
                };
                Some((pack.id.clone(), pack.version.clone(), category))
            } else if let Some(collector) = inspection.local_collector.as_ref() {
                Some((
                    collector.id.clone(),
                    collector.version.clone(),
                    Category::LocalCollector,
                ))
            } else {
                inspection.scheduled_task.as_ref().map(|task| {
                    (
                        task.id.clone(),
                        task.version.clone(),
                        Category::ScheduledTask,
                    )
                })
            };
            if let Some((id, version, category)) = found {
                chosen = Some((kind, id, version, category));
                break;
            }
        }
        let (kind, plugin_id, version, category) = chosen.ok_or(Refusal::NotInstallable)?;
        anyhow::ensure!(
            valid_id_like(&plugin_id) && super::valid_version(&version),
            Refusal::InvalidCatalog
        );
        anyhow::ensure!(bytes.len() <= kind.max_bytes(), Refusal::PackageTooLarge);

        let target = PackageTarget {
            source_id: LOCAL_UPLOAD_SOURCE_ID.to_owned(),
            source_revision: 1,
            snapshot_revision: 1,
            catalog_sha256: digest_hex.clone(),
            trusted_keys: Vec::new(),
            plugin_id: plugin_id.clone(),
            version: version.clone(),
            category,
            kind,
            asset_url: String::new(),
            declared_bytes: bytes.len() as u64,
            declared_sha256: digest_hex.clone(),
            declared_module_sha256: None,
            declared_signature: DeclaredSignature::absent(),
            signature_format: SourceSignatureFormat::DetachedZipSha256,
            feed_candidate: true,
        };
        let PackageInspection {
            preview: mut draft,
            module_bytes,
            ..
        } = verify_package_bytes(&target, bytes)?;

        if draft.installable() {
            let archive_sha256 = draft
                .archive_sha256
                .clone()
                .ok_or(Refusal::NotInstallable)?;
            let module_sha256 = draft.module_sha256.clone().ok_or(Refusal::NotInstallable)?;
            let module_slice = module_bytes.as_deref().ok_or(Refusal::NotInstallable)?;
            let stored_archive = artifacts
                .put_archive(bytes, kind)
                .map_err(|_| Refusal::Artifact)?;
            anyhow::ensure!(
                stored_archive == archive_sha256 && draft.archive_bytes == Some(bytes.len() as u64),
                Refusal::Artifact
            );
            let stored_module = artifacts
                .put_module(module_slice, kind)
                .map_err(|_| Refusal::Artifact)?;
            anyhow::ensure!(stored_module == module_sha256, Refusal::Artifact);
        }

        let existing = self
            .load_book()?
            .and_then(|book| book.installs.get(&plugin_id).cloned());
        let expected_install_revision =
            existing.as_ref().map(|record| record.revision).unwrap_or(0);
        let active_permissions = existing.as_ref().and_then(|record| {
            record
                .active_version
                .as_ref()
                .and_then(|v| record.versions.get(v))
                .or_else(|| record.versions.values().find(|v| v.installed))
                .map(|version| version.permissions.clone())
        });
        let permissions_digest = draft.permissions_digest.clone();
        let permission_change_from = existing.as_ref().and_then(|record| {
            permissions_digest.as_ref().and_then(|digest| {
                record
                    .versions
                    .values()
                    .find(|version| version.permissions_digest != *digest)
                    .map(|version| version.version.clone())
            })
        });
        draft.verified_at_utc_ms = now_utc_ms();
        let record = LocalPackagePreviewRecord {
            preview: draft,
            expected_install_revision,
            previous_permissions: active_permissions,
            permission_change_from,
        };
        let map_key = preview_key(LOCAL_UPLOAD_SOURCE_ID, &plugin_id, &version);
        let closure_key = map_key.clone();
        let stored = self.store.mutate_with_writes(
            LOCAL_PREVIEWS_KEY,
            move |prior: Option<LocalPreviewMap>| {
                let mut map = prior.unwrap_or_default();
                let previous_revision = map
                    .get(&closure_key)
                    .map(|item| item.preview.preview_revision)
                    .unwrap_or(0);
                if !map.contains_key(&closure_key) && map.len() >= MAX_LOCAL_PREVIEWS {
                    if let Some(oldest) = map
                        .iter()
                        .min_by_key(|(_, item)| item.preview.verified_at_utc_ms)
                        .map(|(key, _)| key.clone())
                    {
                        map.remove(&oldest);
                    }
                }
                let mut item = record;
                item.preview.preview_revision =
                    previous_revision.checked_add(1).ok_or(Refusal::Capacity)?;
                item.preview.verified_at_utc_ms = now_utc_ms();
                map.insert(closure_key.clone(), item);
                Ok((map, Vec::new()))
            },
        )?;
        stored
            .get(&map_key)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    /// Approve a local package preview into `book.installs`. Requires explicit
    /// unsigned acknowledgement and permission-change confirmation, and
    /// re-verifies staged archive/module digests and runner policy before commit.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn approve_local_package(
        &self,
        plugin_id: String,
        version: String,
        expected_preview_revision: u64,
        expected_install_revision: u64,
        acknowledge_unsigned: bool,
        confirm_permission_change: bool,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        anyhow::ensure!(
            valid_id_like(&plugin_id)
                && super::valid_version(&version)
                && valid_actor_id(&actor)
                && expected_preview_revision >= 1,
            Refusal::Input
        );
        let key = preview_key(LOCAL_UPLOAD_SOURCE_ID, &plugin_id, &version);
        let map: LocalPreviewMap = self.store.get(LOCAL_PREVIEWS_KEY)?.unwrap_or_default();
        let entry = map.get(&key).cloned().ok_or(Refusal::PreviewMissing)?;
        let preview = entry.preview.clone();
        anyhow::ensure!(
            preview.preview_revision == expected_preview_revision
                && entry.expected_install_revision == expected_install_revision,
            Refusal::Conflict
        );
        anyhow::ensure!(preview.installable(), Refusal::NotInstallable);
        anyhow::ensure!(
            preview.digest_state == DigestState::Matched
                && matches!(
                    preview.module_digest_state,
                    ModuleDigestState::MatchedCatalog | ModuleDigestState::ComputedBinding
                )
                && preview.signature_state == SignatureState::Unsigned,
            Refusal::NotInstallable
        );
        anyhow::ensure!(
            !preview.unsigned() || acknowledge_unsigned,
            Refusal::UnsignedNotAcknowledged
        );
        let archive_sha256 = preview
            .archive_sha256
            .clone()
            .ok_or(Refusal::NotInstallable)?;
        let archive_bytes = preview.archive_bytes.ok_or(Refusal::NotInstallable)?;
        let module_sha256 = preview
            .module_sha256
            .clone()
            .ok_or(Refusal::NotInstallable)?;
        let module_bytes = preview.module_bytes.ok_or(Refusal::NotInstallable)?;
        let permissions = preview.permissions.clone().ok_or(Refusal::NotInstallable)?;
        let permissions_digest = preview
            .permissions_digest
            .clone()
            .ok_or(Refusal::NotInstallable)?;
        let kind = preview.category.package_kind();
        let artifacts = self.artifacts.clone().ok_or(Refusal::Storage)?;
        artifacts
            .verify_archive(&archive_sha256, archive_bytes, kind)
            .map_err(|_| Refusal::NotInstallable)?;
        artifacts
            .verify_module(&module_sha256, module_bytes, kind)
            .map_err(|_| Refusal::NotInstallable)?;
        let archive = artifacts
            .read_archive(&archive_sha256, kind)
            .map_err(|_| Refusal::NotInstallable)?;
        let module = artifacts
            .read_module(&module_sha256, kind)
            .map_err(|_| Refusal::NotInstallable)?;
        anyhow::ensure!(
            runtime_policy_rejection(&archive, kind, &module).is_none(),
            Refusal::NotInstallable
        );

        let return_id = plugin_id.clone();
        self.store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.unwrap_or_else(Book::new);
                book.validate()?;
                let existing = book.installs.get(&plugin_id).cloned();
                if let Some(record) = &existing {
                    anyhow::ensure!(
                        record.revision == expected_install_revision,
                        Refusal::Conflict
                    );
                    if let Some(v) = record.versions.get(&version) {
                        let same_evidence = v.source_id == LOCAL_UPLOAD_SOURCE_ID
                            && v.archive_sha256 == archive_sha256
                            && v.module_sha256 == module_sha256
                            && v.permissions_digest == permissions_digest;
                        if same_evidence && approval_valid(v).is_ok() {
                            return Ok((book, Vec::new()));
                        }
                    }
                    anyhow::ensure!(
                        record.versions.len() < MAX_VERSIONS_PER_PLUGIN,
                        Refusal::Capacity
                    );
                } else {
                    anyhow::ensure!(expected_install_revision == 0, Refusal::Conflict);
                    anyhow::ensure!(book.installs.len() < MAX_INSTALLS, Refusal::Capacity);
                }

                let permission_change_from = existing.as_ref().and_then(|record| {
                    record
                        .active_version
                        .as_ref()
                        .and_then(|active| record.versions.get(active))
                        .filter(|v| v.permissions_digest != permissions_digest)
                        .map(|v| v.version.clone())
                        .or_else(|| {
                            record
                                .versions
                                .values()
                                .find(|v| v.permissions_digest != permissions_digest)
                                .map(|v| v.version.clone())
                        })
                });
                let permission_change = permission_change_from.is_some();
                anyhow::ensure!(
                    !permission_change || confirm_permission_change,
                    Refusal::PermissionChangeRequiresApproval
                );

                let now = now_utc_ms();
                let (previous_revision, mut record) = match existing {
                    Some(record) => (record.revision, record),
                    None => (
                        0,
                        InstallRecord {
                            plugin_id: plugin_id.clone(),
                            revision: 0,
                            state: PluginState::Approved,
                            active_version: None,
                            versions: BTreeMap::new(),
                        },
                    ),
                };
                let revision = previous_revision.checked_add(1).ok_or(Refusal::Capacity)?;
                let version_record = VersionRecord {
                    version: version.clone(),
                    package_kind: preview.package_kind.clone(),
                    category: preview.category,
                    source_id: LOCAL_UPLOAD_SOURCE_ID.to_owned(),
                    source_revision: 1,
                    snapshot_revision: 1,
                    catalog_sha256: archive_sha256.clone(),
                    archive_sha256: archive_sha256.clone(),
                    archive_bytes,
                    module_sha256: module_sha256.clone(),
                    module_bytes,
                    signature_format: preview.signature_format,
                    signature_state: preview.signature_state,
                    signature_detail: preview.signature_detail.clone(),
                    verification_state: preview.verification_state,
                    permissions,
                    permissions_digest: permissions_digest.clone(),
                    approval: ApprovalRecord {
                        approved_by: actor.clone(),
                        approved_at_utc_ms: now,
                        revision,
                        permissions_digest: permissions_digest.clone(),
                        archive_sha256,
                        module_sha256,
                        signature_format: preview.signature_format,
                        signature_state: preview.signature_state,
                        permission_change_confirmed: permission_change,
                        permission_change_from: permission_change_from.clone(),
                    },
                    installed: false,
                    installed_at_utc_ms: None,
                    last_activated_at_utc_ms: None,
                };
                record.revision = revision;
                if record.state == PluginState::Uninstalled {
                    record.state = PluginState::Approved;
                    record.active_version = None;
                }
                record.versions.insert(version.clone(), version_record);
                book.installs.insert(plugin_id.clone(), record);
                push_audit(
                    &mut book,
                    &actor,
                    "install_approved",
                    Some(LOCAL_UPLOAD_SOURCE_ID),
                    Some(&plugin_id),
                    Some(&version),
                    Some(revision),
                    detail([
                        ("permissions_digest", permissions_digest),
                        ("source_kind", "local_upload".to_owned()),
                        ("permission_change_confirmed", permission_change.to_string()),
                        (
                            "permission_change_from",
                            permission_change_from.unwrap_or_default(),
                        ),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        self.load_book()?
            .and_then(|book| book.installs.get(&return_id).cloned())
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    /// Re-evaluate installed active packages against the CURRENT gateway
    /// sandbox policy, artifact store and approval binding. Read-only.
    pub(crate) fn compatibility_items(
        &self,
        runner_flags_for: impl Fn(&str) -> (bool, bool),
    ) -> anyhow::Result<Vec<PluginCompatibilityItem>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        let mut items = Vec::new();
        for install in book.installs.values() {
            if install.state == PluginState::Uninstalled {
                continue;
            }
            let (runner_attached, runtime_authorized) = runner_flags_for(&install.plugin_id);
            let active = install
                .active_version
                .as_ref()
                .and_then(|v| install.versions.get(v))
                .or_else(|| install.versions.values().find(|v| v.installed));
            let mut issues: Vec<String> = Vec::new();
            if let Some(record) = active {
                if check_approval(record).is_err() {
                    issues.push("approval_stale".to_owned());
                }
                match permission_digest(&record.permissions) {
                    Ok(digest) if digest == record.permissions_digest => {}
                    _ => issues.push("permissions_digest_mismatch".to_owned()),
                }
                let kind = record.category.package_kind();
                match self.artifacts.as_ref().and_then(|store| {
                    let archive = store.read_archive(&record.archive_sha256, kind).ok()?;
                    let module = store.read_module(&record.module_sha256, kind).ok()?;
                    Some((archive, module))
                }) {
                    Some((archive, module)) => {
                        if let Some(code) = runtime_policy_rejection(&archive, kind, &module) {
                            issues.push(code.to_owned());
                        }
                    }
                    None => issues.push("artifact_missing".to_owned()),
                }
            } else {
                issues.push("no_installed_version".to_owned());
            }
            let package_compatible = issues.is_empty();
            let runtime_ready =
                install.state == PluginState::Enabled && runner_attached && runtime_authorized;
            items.push(PluginCompatibilityItem {
                plugin_id: install.plugin_id.clone(),
                state: install.state,
                active_version: active.map(|v| v.version.clone()),
                package_compatible,
                runtime_ready,
                runner_attached,
                runtime_authorized,
                issues,
            });
        }
        items.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        Ok(items)
    }

    /// Evaluate real `updatable` state for every install record without
    /// mutating the book, with every channel enabled (unit-test helper).
    #[cfg(test)]
    pub(crate) fn plugin_update_assessments(
        &self,
    ) -> anyhow::Result<Vec<updatable::PluginUpdateAssessment>> {
        self.plugin_update_assessments_with_channel(true)
    }

    /// Channel-aware update assessment: `allow_prerelease == false` (stable
    /// channel only) hides verified prerelease candidates from update results.
    pub(crate) fn plugin_update_assessments_with_channel(
        &self,
        allow_prerelease: bool,
    ) -> anyhow::Result<Vec<updatable::PluginUpdateAssessment>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        Ok(book
            .installs
            .values()
            .map(|install| {
                updatable::assess_install(
                    install,
                    &book.sources,
                    &book.snapshots,
                    &book.previews,
                    allow_prerelease,
                )
            })
            .collect())
    }

    /// Install records with computed update fields for `GET /api/plugins/installs`.
    /// Loads the book once so installs and assessments always come from the
    /// same snapshot even while concurrent writers commit new revisions.
    pub(crate) fn list_installs_with_updates(
        &self,
    ) -> anyhow::Result<Vec<updatable::InstallWithUpdate>> {
        self.list_installs_with_updates_with_channel(true)
    }

    /// Channel-aware install list: `allow_prerelease == false` (stable channel
    /// only) hides verified prerelease candidates from `updatable`/`update`.
    pub(crate) fn list_installs_with_updates_with_channel(
        &self,
        allow_prerelease: bool,
    ) -> anyhow::Result<Vec<updatable::InstallWithUpdate>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        Ok(book
            .installs
            .values()
            .map(|install| {
                let assessment = updatable::assess_install(
                    install,
                    &book.sources,
                    &book.snapshots,
                    &book.previews,
                    allow_prerelease,
                );
                updatable::InstallWithUpdate {
                    install: install.clone(),
                    updatable: assessment.update.is_some(),
                    update_status: assessment.status.as_str(),
                    update: assessment.update,
                }
            })
            .collect())
    }

    pub(crate) fn approve(
        &self,
        plugin_id: String,
        input: ApproveInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        anyhow::ensure!(
            valid_id_like(&plugin_id)
                && valid_slug_id(&input.source_id)
                && super::valid_version(&input.version)
                && valid_actor_id(&actor)
                && input.expected_preview_revision >= 1,
            Refusal::Input
        );
        let return_id = plugin_id.clone();
        let artifacts = self.artifacts.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let source = book
                    .sources
                    .get(&input.source_id)
                    .cloned()
                    .ok_or(Refusal::NotFound)?;
                let snapshot = book
                    .snapshots
                    .get(&input.source_id)
                    .cloned()
                    .ok_or(Refusal::SnapshotMissing)?;
                let key = preview_key(&input.source_id, &plugin_id, &input.version);
                let preview = book
                    .previews
                    .get(&key)
                    .cloned()
                    .ok_or(Refusal::PreviewMissing)?;
                anyhow::ensure!(
                    preview.source_revision == source.revision
                        && preview.snapshot_revision == snapshot.revision
                        && preview.catalog_sha256 == snapshot.catalog_sha256
                        && (preview.feed_candidate
                            || preview.signature_format == source.signature_format),
                    Refusal::Conflict
                );
                if preview.feed_candidate {
                    // Feed candidates are digest-pinned, never signature-verified.
                    // Re-resolve the exact discovery release against the current
                    // snapshot before approving so stale or altered feed metadata
                    // can never be approved.
                    let current = lookup_discovery_target(
                        &input.source_id,
                        &source,
                        &snapshot,
                        &plugin_id,
                        &input.version,
                        source.revision,
                        snapshot.revision,
                    )?;
                    anyhow::ensure!(
                        current.category == preview.category
                            && current.declared_sha256 == preview.declared_sha256
                            && current.declared_bytes == preview.declared_bytes
                            && current.signature_format == preview.signature_format,
                        Refusal::Conflict
                    );
                }
                anyhow::ensure!(
                    preview.preview_revision == input.expected_preview_revision,
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    preview.verification_state != VerificationState::SignatureInvalid
                        && preview.verification_state != VerificationState::DigestMismatch
                        && preview.verification_state != VerificationState::LayoutRejected
                        && preview.installable(),
                    Refusal::NotInstallable
                );
                anyhow::ensure!(
                    preview.digest_state == DigestState::Matched
                        && matches!(
                            preview.module_digest_state,
                            ModuleDigestState::MatchedCatalog | ModuleDigestState::ComputedBinding
                        )
                        && matches!(
                            preview.signature_state,
                            SignatureState::Verified | SignatureState::Unsigned
                        ),
                    Refusal::NotInstallable
                );
                if preview.signature_format == SourceSignatureFormat::A2aTaskV1 {
                    anyhow::ensure!(
                        preview.category == Category::ScheduledTask
                            && preview.signature_state == SignatureState::Verified
                            && preview.module_digest_state == ModuleDigestState::MatchedCatalog,
                        Refusal::NotInstallable
                    );
                }
                if preview.unsigned() {
                    anyhow::ensure!(input.acknowledge_unsigned, Refusal::UnsignedNotAcknowledged);
                }
                let archive_sha256 = preview
                    .archive_sha256
                    .clone()
                    .ok_or(Refusal::NotInstallable)?;
                let archive_bytes = preview.archive_bytes.ok_or(Refusal::NotInstallable)?;
                let module_sha256 = preview
                    .module_sha256
                    .clone()
                    .ok_or(Refusal::NotInstallable)?;
                let module_bytes = preview.module_bytes.ok_or(Refusal::NotInstallable)?;
                let permissions = preview.permissions.clone().ok_or(Refusal::NotInstallable)?;
                let permissions_digest = preview
                    .permissions_digest
                    .clone()
                    .ok_or(Refusal::NotInstallable)?;
                if let Some(artifacts) = &artifacts {
                    let kind = preview.category.package_kind();
                    artifacts
                        .verify_archive(&archive_sha256, archive_bytes, kind)
                        .map_err(|_| Refusal::NotInstallable)?;
                    artifacts
                        .verify_module(&module_sha256, module_bytes, kind)
                        .map_err(|_| Refusal::NotInstallable)?;
                    // Re-run the runner's manifest policy gate so a preview
                    // recorded before the gate existed can never be approved
                    // for a package the runner would refuse to assemble.
                    let archive = artifacts
                        .read_archive(&archive_sha256, kind)
                        .map_err(|_| Refusal::NotInstallable)?;
                    let module = artifacts
                        .read_module(&module_sha256, kind)
                        .map_err(|_| Refusal::NotInstallable)?;
                    anyhow::ensure!(
                        runtime_policy_rejection(&archive, kind, &module).is_none(),
                        Refusal::NotInstallable
                    );
                }

                let existing = book.installs.get(&plugin_id).cloned();
                if let Some(record) = &existing {
                    anyhow::ensure!(
                        record.revision == input.expected_install_revision,
                        Refusal::Conflict
                    );
                    if let Some(version) = record.versions.get(&input.version) {
                        // Approval is bound to the recorded source and exact
                        // package evidence: the same version string from a
                        // different source or with altered bytes must not
                        // inherit the existing approval.
                        let same_evidence = version.source_id == input.source_id
                            && version.archive_sha256 == archive_sha256
                            && version.module_sha256 == module_sha256
                            && version.permissions_digest == permissions_digest
                            && version.signature_format == preview.signature_format
                            && version.signature_state == preview.signature_state
                            && version.verification_state == preview.verification_state;
                        if same_evidence && approval_valid(version).is_ok() {
                            return Ok((book, Vec::new()));
                        }
                        return Err(Refusal::VersionEvidenceConflict.into());
                    }
                    anyhow::ensure!(
                        record.versions.len() < MAX_VERSIONS_PER_PLUGIN,
                        Refusal::Capacity
                    );
                } else {
                    anyhow::ensure!(input.expected_install_revision == 0, Refusal::Conflict);
                    anyhow::ensure!(book.installs.len() < MAX_INSTALLS, Refusal::Capacity);
                }
                let permission_change_from = existing.as_ref().and_then(|record| {
                    record
                        .active_version
                        .as_ref()
                        .and_then(|active| record.versions.get(active))
                        .filter(|version| version.permissions_digest != permissions_digest)
                        .map(|version| version.version.clone())
                        .or_else(|| {
                            record
                                .versions
                                .values()
                                .find(|version| version.permissions_digest != permissions_digest)
                                .map(|version| version.version.clone())
                        })
                });
                let permission_change = permission_change_from.is_some();
                anyhow::ensure!(
                    !permission_change || input.confirm_permission_change,
                    Refusal::PermissionChangeRequiresApproval
                );
                let now = now_utc_ms();
                let (previous_revision, mut record) = match existing {
                    Some(record) => (record.revision, record),
                    None => (
                        0,
                        InstallRecord {
                            plugin_id: plugin_id.clone(),
                            revision: 0,
                            state: PluginState::Approved,
                            active_version: None,
                            versions: BTreeMap::new(),
                        },
                    ),
                };
                let revision = previous_revision.checked_add(1).ok_or(Refusal::Capacity)?;
                let version_record = VersionRecord {
                    version: input.version.clone(),
                    package_kind: preview.package_kind.clone(),
                    category: preview.category,
                    source_id: input.source_id.clone(),
                    source_revision: preview.source_revision,
                    snapshot_revision: preview.snapshot_revision,
                    catalog_sha256: preview.catalog_sha256.clone(),
                    archive_sha256: archive_sha256.clone(),
                    archive_bytes,
                    module_sha256: module_sha256.clone(),
                    module_bytes,
                    signature_format: preview.signature_format,
                    signature_state: preview.signature_state,
                    signature_detail: preview.signature_detail.clone(),
                    verification_state: preview.verification_state,
                    permissions,
                    permissions_digest: permissions_digest.clone(),
                    approval: ApprovalRecord {
                        approved_by: actor.clone(),
                        approved_at_utc_ms: now,
                        revision,
                        permissions_digest: permissions_digest.clone(),
                        archive_sha256,
                        module_sha256,
                        signature_format: preview.signature_format,
                        signature_state: preview.signature_state,
                        permission_change_confirmed: permission_change,
                        permission_change_from: permission_change_from.clone(),
                    },
                    installed: false,
                    installed_at_utc_ms: None,
                    last_activated_at_utc_ms: None,
                };
                record.revision = revision;
                if record.state == PluginState::Uninstalled {
                    record.state = PluginState::Approved;
                    record.active_version = None;
                }
                record
                    .versions
                    .insert(input.version.clone(), version_record);
                book.installs.insert(plugin_id.clone(), record);
                push_audit(
                    &mut book,
                    &actor,
                    "install_approved",
                    Some(&input.source_id),
                    Some(&plugin_id),
                    Some(&input.version),
                    Some(revision),
                    detail([
                        ("permissions_digest", permissions_digest),
                        ("signature_state", serialized_name(preview.signature_state)),
                        (
                            "verification_state",
                            serialized_name(preview.verification_state),
                        ),
                        ("permission_change_confirmed", permission_change.to_string()),
                        (
                            "permission_change_from",
                            permission_change_from.unwrap_or_default(),
                        ),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.installs
            .get(&return_id)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn enable(
        &self,
        plugin_id: String,
        input: VersionActionInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        self.activate_version(plugin_id, input, actor, "install_enabled", false)
    }

    pub(crate) fn upgrade(
        &self,
        plugin_id: String,
        input: VersionActionInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        self.activate_version(plugin_id, input, actor, "install_upgraded", true)
    }

    pub(crate) fn rollback(
        &self,
        plugin_id: String,
        input: VersionActionInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        let return_id = plugin_id.clone();
        anyhow::ensure!(
            valid_id_like(&plugin_id)
                && super::valid_version(&input.version)
                && valid_actor_id(&actor),
            Refusal::Input
        );
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let record = book.installs.get_mut(&plugin_id).ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    record.revision == input.expected_revision && record.revision >= 1,
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    matches!(record.state, PluginState::Enabled | PluginState::Disabled),
                    Refusal::InvalidState
                );
                let from_version = record.active_version.clone().ok_or(Refusal::InvalidState)?;
                let target = record
                    .versions
                    .get(&input.version)
                    .ok_or(Refusal::InvalidState)?;
                anyhow::ensure!(target.version != from_version, Refusal::InvalidState);
                anyhow::ensure!(target.installed, Refusal::InvalidState);
                check_approval(target)?;
                let source_id = target.source_id.clone();
                let now = now_utc_ms();
                let revision = record.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                record.revision = revision;
                record.active_version = Some(input.version.clone());
                let state = record.state;
                let target = record
                    .versions
                    .get_mut(&input.version)
                    .ok_or(Refusal::Corrupt)?;
                target.last_activated_at_utc_ms = Some(now);
                push_audit(
                    &mut book,
                    &actor,
                    "install_rolled_back",
                    Some(&source_id),
                    Some(&plugin_id),
                    Some(&input.version),
                    Some(revision),
                    detail([
                        ("from_version", from_version),
                        ("to_version", input.version.clone()),
                        (
                            "state",
                            if state == PluginState::Disabled {
                                "disabled"
                            } else {
                                "enabled"
                            }
                            .to_owned(),
                        ),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.installs
            .get(&return_id)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    fn activate_version(
        &self,
        plugin_id: String,
        input: VersionActionInput,
        actor: String,
        action: &'static str,
        is_upgrade: bool,
    ) -> anyhow::Result<InstallRecord> {
        let return_id = plugin_id.clone();
        anyhow::ensure!(
            valid_id_like(&plugin_id)
                && super::valid_version(&input.version)
                && valid_actor_id(&actor),
            Refusal::Input
        );
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let record = book.installs.get_mut(&plugin_id).ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    record.revision == input.expected_revision && record.revision >= 1,
                    Refusal::Conflict
                );
                if !is_upgrade
                    && record.state == PluginState::Enabled
                    && record.active_version.as_deref() == Some(input.version.as_str())
                {
                    return Ok((book, Vec::new()));
                }
                if is_upgrade {
                    anyhow::ensure!(
                        matches!(record.state, PluginState::Enabled | PluginState::Disabled),
                        Refusal::InvalidState
                    );
                    anyhow::ensure!(
                        record.active_version.as_deref() != Some(input.version.as_str()),
                        Refusal::InvalidState
                    );
                } else {
                    anyhow::ensure!(
                        matches!(record.state, PluginState::Approved | PluginState::Disabled),
                        Refusal::InvalidState
                    );
                    if let Some(active) = record.active_version.as_deref() {
                        anyhow::ensure!(active == input.version, Refusal::InvalidState);
                    }
                }
                let from_version = record
                    .active_version
                    .clone()
                    .filter(|from| from != &input.version);
                let prior_state = record.state;
                let (source_id, already_installed) = {
                    let target = record
                        .versions
                        .get(&input.version)
                        .ok_or(Refusal::InvalidState)?;
                    check_approval(target)?;
                    (target.source_id.clone(), target.installed)
                };
                let now = now_utc_ms();
                let revision = record.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                record.revision = revision;
                record.active_version = Some(input.version.clone());
                record.state = if prior_state == PluginState::Disabled && is_upgrade {
                    PluginState::Disabled
                } else {
                    PluginState::Enabled
                };
                let state = record.state;
                let target = record
                    .versions
                    .get_mut(&input.version)
                    .ok_or(Refusal::Corrupt)?;
                if !already_installed {
                    target.installed = true;
                    target.installed_at_utc_ms = Some(now);
                }
                target.last_activated_at_utc_ms = Some(now);
                push_audit(
                    &mut book,
                    &actor,
                    action,
                    Some(&source_id),
                    Some(&plugin_id),
                    Some(&input.version),
                    Some(revision),
                    detail([
                        ("from_version", from_version.unwrap_or_default()),
                        ("to_version", input.version.clone()),
                        (
                            "state",
                            if state == PluginState::Enabled {
                                "enabled"
                            } else {
                                "disabled"
                            }
                            .to_owned(),
                        ),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.installs
            .get(&return_id)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn disable(
        &self,
        plugin_id: String,
        input: RevisionInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        let return_id = plugin_id.clone();
        anyhow::ensure!(
            valid_id_like(&plugin_id) && valid_actor_id(&actor) && input.expected_revision >= 1,
            Refusal::Input
        );
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let record = book.installs.get_mut(&plugin_id).ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    record.revision == input.expected_revision,
                    Refusal::Conflict
                );
                if record.state == PluginState::Disabled {
                    return Ok((book, Vec::new()));
                }
                anyhow::ensure!(record.state == PluginState::Enabled, Refusal::InvalidState);
                let active = record.active_version.clone().ok_or(Refusal::InvalidState)?;
                let source_id = record
                    .versions
                    .get(&active)
                    .map(|version| version.source_id.clone())
                    .ok_or(Refusal::Corrupt)?;
                let now = now_utc_ms();
                let revision = record.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                record.revision = revision;
                record.state = PluginState::Disabled;
                push_audit(
                    &mut book,
                    &actor,
                    "install_disabled",
                    Some(&source_id),
                    Some(&plugin_id),
                    Some(&active),
                    Some(revision),
                    detail([("active_version", active.clone())])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.installs
            .get(&return_id)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn uninstall(
        &self,
        plugin_id: String,
        input: RevisionInput,
        actor: String,
    ) -> anyhow::Result<InstallRecord> {
        let return_id = plugin_id.clone();
        anyhow::ensure!(
            valid_id_like(&plugin_id) && valid_actor_id(&actor) && input.expected_revision >= 1,
            Refusal::Input
        );
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let record = book.installs.get_mut(&plugin_id).ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    record.revision == input.expected_revision,
                    Refusal::Conflict
                );
                if record.state == PluginState::Uninstalled {
                    return Ok((book, Vec::new()));
                }
                let active = record.active_version.clone().unwrap_or_default();
                let version_count = record.versions.len();
                let source_id = record
                    .active_version
                    .as_ref()
                    .and_then(|version| record.versions.get(version))
                    .or_else(|| record.versions.values().next())
                    .map(|version| version.source_id.clone());
                let now = now_utc_ms();
                let revision = record.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                record.revision = revision;
                record.state = PluginState::Uninstalled;
                record.active_version = None;
                record.versions.clear();
                push_audit(
                    &mut book,
                    &actor,
                    "install_uninstalled",
                    source_id.as_deref(),
                    Some(&plugin_id),
                    None,
                    Some(revision),
                    detail([
                        ("previous_active_version", active),
                        ("removed_version_count", version_count.to_string()),
                    ])?,
                    now,
                )?;
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        book.installs
            .get(&return_id)
            .cloned()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn audit(&self) -> anyhow::Result<Vec<AuditEvent>> {
        let Some(book) = self.load_book()? else {
            return Ok(Vec::new());
        };
        let mut events = book.audit;
        events.reverse();
        Ok(events)
    }

    /// Undo a lifecycle mutation whose runner synchronization failed.
    ///
    /// `prior` is the exact install record captured before the mutation and
    /// `failed_revision` is the revision it returned. The prior record is
    /// restored only while the install still carries `failed_revision`, so a
    /// concurrent lifecycle mutation always wins and is left untouched. The
    /// current record is returned afterwards for diagnostics.
    pub(crate) fn restore_install_after_runner_failure(
        &self,
        plugin_id: String,
        prior: Option<InstallRecord>,
        failed_revision: u64,
        actor: String,
    ) -> anyhow::Result<Option<InstallRecord>> {
        anyhow::ensure!(
            valid_id_like(&plugin_id) && valid_actor_id(&actor) && failed_revision >= 1,
            Refusal::Input
        );
        if let Some(record) = &prior {
            anyhow::ensure!(record.plugin_id == plugin_id, Refusal::Corrupt);
        }
        let return_id = plugin_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior_book: Option<Book>| {
                let mut book = prior_book.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let current = book.installs.get(&plugin_id).ok_or(Refusal::NotFound)?;
                anyhow::ensure!(current.revision == failed_revision, Refusal::Conflict);
                match prior {
                    Some(record) => {
                        book.installs.insert(plugin_id.clone(), record);
                    }
                    None => {
                        book.installs.remove(&plugin_id);
                    }
                }
                book.validate()?;
                Ok((book, Vec::new()))
            })?;
        Ok(book.installs.get(&return_id).cloned())
    }
}

pub(crate) fn check_approval(version: &VersionRecord) -> anyhow::Result<()> {
    if !matches!(
        version.verification_state,
        VerificationState::Verified | VerificationState::Unsigned
    ) || !matches!(
        version.signature_state,
        SignatureState::Verified | SignatureState::Unsigned
    ) {
        return Err(Refusal::ApprovalStale.into());
    }
    if version.signature_format == SourceSignatureFormat::A2aTaskV1 {
        anyhow::ensure!(
            version.signature_state == SignatureState::Verified
                && version.verification_state == VerificationState::Verified
                && version.category == Category::ScheduledTask,
            Refusal::ApprovalStale
        );
    }
    if version.approval.permissions_digest != version.permissions_digest {
        return Err(Refusal::PermissionChangeRequiresApproval.into());
    }
    anyhow::ensure!(
        version.approval.archive_sha256 == version.archive_sha256
            && version.approval.module_sha256 == version.module_sha256
            && version.approval.signature_state == version.signature_state
            && version.approval.signature_format == version.signature_format,
        Refusal::ApprovalStale
    );
    Ok(())
}

fn approval_valid(version: &VersionRecord) -> anyhow::Result<()> {
    check_approval(version)
}

fn lookup_package_target(
    book: &Book,
    source_id: &str,
    input: &VerifyInput,
) -> anyhow::Result<PackageTarget> {
    let source = book.sources.get(source_id).ok_or(Refusal::NotFound)?;
    let snapshot = book
        .snapshots
        .get(source_id)
        .ok_or(Refusal::SnapshotMissing)?;
    anyhow::ensure!(
        source.revision == input.expected_source_revision
            && snapshot.revision == input.expected_snapshot_revision,
        Refusal::Conflict
    );
    if snapshot.upstream_discovery.is_some() {
        return lookup_discovery_target(
            source_id,
            source,
            snapshot,
            &input.plugin_id,
            &input.version,
            input.expected_source_revision,
            input.expected_snapshot_revision,
        );
    }
    lookup_release_from_snapshot(
        source_id,
        source,
        snapshot,
        &input.plugin_id,
        &input.version,
        input.expected_source_revision,
        input.expected_snapshot_revision,
    )
}

/// Resolve an exact discovery release to a download/verification target. The
/// snapshot pins the package size and SHA-256; feed assets are never treated
/// as signature-verified. Scheduled-task releases stay on the separate custody
/// path and are refused here.
#[allow(clippy::too_many_arguments)]
fn lookup_discovery_target(
    source_id: &str,
    source: &SourceConfig,
    snapshot: &Snapshot,
    plugin_id: &str,
    version: &str,
    expected_source_revision: u64,
    expected_snapshot_revision: u64,
) -> anyhow::Result<PackageTarget> {
    anyhow::ensure!(
        source.revision == expected_source_revision
            && snapshot.revision == expected_snapshot_revision,
        Refusal::Conflict
    );
    let discovery = snapshot
        .upstream_discovery
        .as_ref()
        .ok_or(Refusal::SnapshotMissing)?;
    let package = discovery
        .packages
        .iter()
        .find(|package| package.id == plugin_id)
        .ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        package.enabled && package.status == upstream_catalog::DiscoveryStatus::ListedOnly,
        Refusal::ReleaseNotFound
    );
    let category = Category::read_family(&package.family).ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        category != Category::ScheduledTask,
        Refusal::FeedCustodyRequired
    );
    let mut matches = package.releases.iter().filter(|release| {
        release
            .artifact
            .as_ref()
            .is_some_and(|artifact| artifact.version == version)
    });
    let release = matches.next().ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(matches.next().is_none(), Refusal::VersionEvidenceConflict);
    let artifact = release.artifact.as_ref().ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        artifact.target == category.target()
            && artifact.size > 0
            && artifact.size <= category.max_bytes(),
        Refusal::ReleaseNotFound
    );
    let asset_url = release
        .asset_url(discovery.feed_kind, &package.id)
        .ok_or(Refusal::FeedRefreshRequired)?;
    validate_https_url_with(&asset_url, false).map_err(|_| Refusal::InvalidCatalog)?;
    Ok(PackageTarget {
        source_id: source_id.to_owned(),
        source_revision: source.revision,
        snapshot_revision: snapshot.revision,
        catalog_sha256: snapshot.catalog_sha256.clone(),
        trusted_keys: source.trusted_keys.clone(),
        plugin_id: plugin_id.to_owned(),
        version: version.to_owned(),
        category,
        kind: category.package_kind(),
        asset_url,
        declared_bytes: artifact.size,
        declared_sha256: artifact.sha256.clone(),
        declared_module_sha256: None,
        declared_signature: DeclaredSignature::absent(),
        signature_format: SourceSignatureFormat::DetachedZipSha256,
        feed_candidate: true,
    })
}

#[allow(clippy::too_many_arguments)]
fn lookup_release_from_snapshot(
    source_id: &str,
    source: &SourceConfig,
    snapshot: &Snapshot,
    plugin_id: &str,
    version: &str,
    expected_source_revision: u64,
    expected_snapshot_revision: u64,
) -> anyhow::Result<PackageTarget> {
    anyhow::ensure!(
        source.revision == expected_source_revision
            && snapshot.revision == expected_snapshot_revision,
        Refusal::Conflict
    );
    let entry = snapshot
        .entries
        .iter()
        .find(|entry| entry.id == plugin_id)
        .ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(entry.enabled, Refusal::ReleaseNotFound);
    let release = entry
        .releases
        .iter()
        .find(|release| release.version == version)
        .ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(release.enabled, Refusal::ReleaseNotFound);
    if source.signature_format == SourceSignatureFormat::A2aTaskV1 {
        anyhow::ensure!(
            entry.category == Category::ScheduledTask && release.module_sha256.is_some(),
            Refusal::NotInstallable
        );
    }
    Ok(PackageTarget {
        source_id: source_id.to_owned(),
        source_revision: source.revision,
        snapshot_revision: snapshot.revision,
        catalog_sha256: snapshot.catalog_sha256.clone(),
        trusted_keys: source.trusted_keys.clone(),
        plugin_id: plugin_id.to_owned(),
        version: version.to_owned(),
        category: entry.category,
        kind: entry.category.package_kind(),
        asset_url: release.asset_url.clone(),
        declared_bytes: release.size,
        declared_sha256: release.sha256.clone(),
        declared_module_sha256: release.module_sha256.clone(),
        declared_signature: release.signature.clone(),
        signature_format: source.signature_format,
        feed_candidate: false,
    })
}

#[derive(Debug)]
struct ParsedCatalog {
    catalog_sha256: String,
    schema_version: u8,
    entries: Vec<CatalogEntry>,
    omitted_entries: usize,
    upstream_discovery: Option<UpstreamDiscovery>,
}

#[cfg(test)]
fn parse_catalog(bytes: &[u8]) -> Result<ParsedCatalog, Refusal> {
    parse_catalog_for_feed(bytes, None)
}

fn parse_catalog_for_feed(bytes: &[u8], feed: Option<FeedKind>) -> Result<ParsedCatalog, Refusal> {
    if bytes.is_empty() || bytes.len() > MAX_CATALOG_BYTES {
        return Err(Refusal::InvalidCatalog);
    }
    let catalog_sha256 = hex::encode(Sha256::digest(bytes));
    let root = parse_unique_json(bytes).map_err(|_| Refusal::InvalidCatalog)?;
    let object = root.as_object().ok_or(Refusal::InvalidCatalog)?;
    let schema_version = (match (object.get("schemaVersion"), object.get("schema")) {
        (Some(value), None) | (None, Some(value)) => value.as_u64(),
        _ => return Err(Refusal::InvalidCatalog),
    })
    .filter(|version| matches!(*version, 1 | 2))
    .ok_or(Refusal::InvalidCatalog)? as u8;
    match object.get("enabled") {
        None | Some(Value::Bool(true)) => {}
        _ => return Err(Refusal::InvalidCatalog),
    }
    if let Some(feed) = feed {
        return Ok(ParsedCatalog {
            catalog_sha256,
            schema_version,
            entries: Vec::new(),
            omitted_entries: 0,
            upstream_discovery: Some(feed.parse(object, schema_version)?),
        });
    }
    let rows = object
        .get("plugins")
        .and_then(Value::as_array)
        .ok_or(Refusal::InvalidCatalog)?;
    if rows.len() > MAX_ENTRIES {
        return Err(Refusal::InvalidCatalog);
    }
    let mut entries = Vec::new();
    let mut omitted_entries = 0;
    let mut seen = HashSet::new();
    for row in rows {
        match parse_catalog_entry(row, schema_version) {
            Some(entry) => {
                if !seen.insert(entry.id.clone()) {
                    return Err(Refusal::InvalidCatalog);
                }
                entries.push(entry);
            }
            None => omitted_entries += 1,
        }
    }
    Ok(ParsedCatalog {
        catalog_sha256,
        schema_version,
        entries,
        omitted_entries,
        upstream_discovery: None,
    })
}

fn parse_catalog_entry(row: &Value, _schema_version: u8) -> Option<CatalogEntry> {
    let object = row.as_object()?;
    let enabled = match object.get("enabled") {
        None => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => return None,
    };
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| id.trim() == *id && valid_id_like(id))?;
    let category = Category::read(object.get("category"))?;
    if interface_version(object, "protocol") != Some(1)
        || interface_version(object, "abi") != Some(1)
    {
        return None;
    }
    let name = Some(
        object
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| name.chars().take(128).collect::<String>())
            .unwrap_or_else(|| id.to_owned()),
    );
    let has_releases = object.contains_key("releases");
    let has_top_level = object.contains_key("version") || object.contains_key("asset");
    if has_releases && has_top_level {
        return None;
    }
    let mut releases = Vec::new();
    let mut omitted_releases = 0;
    if let Some(list) = object.get("releases") {
        let list = list.as_array()?;
        if list.len() > MAX_RELEASES {
            return None;
        }
        for release in list {
            match parse_catalog_release(release, category) {
                Some(release) => releases.push(release),
                None => omitted_releases += 1,
            }
        }
    } else if has_top_level {
        match parse_catalog_release(row, category) {
            Some(release) => releases.push(release),
            None => omitted_releases += 1,
        }
    }
    Some(CatalogEntry {
        id: id.to_owned(),
        name,
        category,
        enabled,
        releases,
        omitted_releases,
    })
}

fn parse_catalog_release(item: &Value, category: Category) -> Option<CatalogRelease> {
    let object = item.as_object()?;
    let enabled = match object.get("enabled") {
        None => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => return None,
    };
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .filter(|version| super::valid_version(version))?;
    let prerelease = object.get("prerelease").and_then(Value::as_bool) == Some(true)
        || version
            .split('+')
            .next()
            .is_some_and(|part| part.contains('-'));
    let asset = object.get("asset")?.as_object()?;
    let expected_target = category.target();
    let target = match asset.get("target") {
        None => expected_target,
        Some(value) => value.as_str()?,
    };
    if target != expected_target {
        return None;
    }
    let asset_url = asset.get("url").and_then(Value::as_str)?;
    validate_https_url(asset_url).ok()?;
    let size = asset
        .get("size")
        .and_then(Value::as_u64)
        .filter(|size| *size > 0 && *size <= category.max_bytes())?;
    let sha256 = normalize_digest(asset.get("sha256").and_then(Value::as_str)?)?;
    let module_sha256 = match asset.get("module_sha256") {
        None | Some(Value::Null) => None,
        Some(value) => Some(normalize_digest(value.as_str()?)?),
    };
    let signature = parse_declared_signature(object.get("signature"));
    Some(CatalogRelease {
        version: version.to_owned(),
        enabled,
        prerelease,
        target: target.to_owned(),
        asset_url: asset_url.to_owned(),
        size,
        sha256,
        module_sha256,
        signature,
    })
}

fn parse_declared_signature(value: Option<&Value>) -> DeclaredSignature {
    let Some(value) = value else {
        return DeclaredSignature::absent();
    };
    if value.is_null() {
        return DeclaredSignature::absent();
    }
    let Some(object) = value.as_object() else {
        return DeclaredSignature::malformed();
    };
    let Some(algorithm) = object.get("algorithm").and_then(Value::as_str) else {
        return DeclaredSignature::malformed();
    };
    if algorithm != "ed25519" {
        return DeclaredSignature::malformed();
    }
    let Some(key_id) = object
        .get("key_id")
        .and_then(Value::as_str)
        .filter(|key_id| valid_key_id(key_id))
    else {
        return DeclaredSignature::malformed();
    };
    let raw = object
        .get("signature")
        .and_then(Value::as_str)
        .or_else(|| object.get("value").and_then(Value::as_str));
    let Some(raw) = raw else {
        return DeclaredSignature::malformed();
    };
    let Some(bytes) = decode_material(raw, 64) else {
        return DeclaredSignature::malformed();
    };
    DeclaredSignature::present(algorithm.to_owned(), key_id.to_owned(), hex::encode(bytes))
}

fn interface_version(object: &Map<String, Value>, field: &str) -> Option<u64> {
    match object.get(field) {
        None => Some(1),
        Some(value) => value.as_u64(),
    }
}

struct PackageInspection {
    preview: PreviewRecord,
    module_bytes: Option<Vec<u8>>,
    publisher: Option<a2a_task_signature::VerifiedPublisher>,
}

impl PackageInspection {
    fn not_verified(preview: PreviewRecord) -> Self {
        Self {
            preview,
            module_bytes: None,
            publisher: None,
        }
    }
}

fn verify_package_bytes(
    target: &PackageTarget,
    bytes: &[u8],
) -> Result<PackageInspection, Refusal> {
    if bytes.len() > target.kind.max_bytes() {
        return Err(Refusal::PackageTooLarge);
    }
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    let digest_hex = hex::encode(digest);
    let digest_state =
        if bytes.len() as u64 == target.declared_bytes && digest_hex == target.declared_sha256 {
            DigestState::Matched
        } else {
            DigestState::Mismatch
        };
    let mut preview = PreviewRecord {
        source_id: target.source_id.clone(),
        plugin_id: target.plugin_id.clone(),
        version: target.version.clone(),
        preview_revision: 0,
        source_revision: target.source_revision,
        snapshot_revision: target.snapshot_revision,
        catalog_sha256: target.catalog_sha256.clone(),
        package_kind: target.category.package_kind_name().to_owned(),
        category: target.category,
        target: target.category.target().to_owned(),
        archive_sha256: None,
        archive_bytes: None,
        declared_sha256: target.declared_sha256.clone(),
        declared_bytes: target.declared_bytes,
        module_sha256: None,
        module_bytes: None,
        digest_state,
        module_digest_state: ModuleDigestState::NotChecked,
        signature_format: target.signature_format,
        signature_state: SignatureState::NotChecked,
        signature_detail: String::new(),
        verification_state: VerificationState::DigestMismatch,
        permissions: None,
        permissions_digest: None,
        layout_findings: Vec::new(),
        verified_at_utc_ms: 0,
        feed_candidate: target.feed_candidate,
    };
    if digest_state != DigestState::Matched {
        preview.signature_detail = "not_checked_digest_mismatch".to_owned();
        return Ok(PackageInspection::not_verified(preview));
    }
    preview.archive_sha256 = Some(digest_hex);
    preview.archive_bytes = Some(bytes.len() as u64);
    let inspection =
        super::inspect(bytes, Some(digest), target.kind).ok_or(Refusal::PackageTooLarge)?;
    let findings = finding_names(&inspection.findings);
    if !matches!(inspection.layout, super::Layout::Recognized) || !inspection.findings.is_empty() {
        preview.layout_findings = findings;
        preview.verification_state = VerificationState::LayoutRejected;
        preview.signature_state = SignatureState::NotChecked;
        preview.signature_detail = "not_checked_layout_rejected".to_owned();
        return Ok(PackageInspection::not_verified(preview));
    }
    if !identity_matches(&inspection, target) {
        preview.layout_findings = vec!["package_identity_mismatch".to_owned()];
        preview.verification_state = VerificationState::LayoutRejected;
        preview.signature_state = SignatureState::NotChecked;
        preview.signature_detail = "not_checked_identity_mismatch".to_owned();
        return Ok(PackageInspection::not_verified(preview));
    }
    let (module_sha256, module_byte_count, module_bytes) =
        extract_module(bytes, target.kind, &inspection).map_err(|_| Refusal::NotInstallable)?;
    preview.module_sha256 = Some(module_sha256.clone());
    preview.module_bytes = Some(module_byte_count);
    preview.module_digest_state = match &target.declared_module_sha256 {
        Some(expected) if expected == &module_sha256 => ModuleDigestState::MatchedCatalog,
        Some(_) => ModuleDigestState::Mismatch,
        None => ModuleDigestState::ComputedBinding,
    };
    if preview.module_digest_state == ModuleDigestState::Mismatch {
        preview.verification_state = VerificationState::DigestMismatch;
        preview.signature_state = SignatureState::NotChecked;
        preview.signature_detail = "not_checked_module_digest_mismatch".to_owned();
        return Ok(PackageInspection::not_verified(preview));
    }
    if let Some(finding) = runtime_policy_rejection(bytes, target.kind, &module_bytes) {
        preview.layout_findings = vec![finding.to_owned()];
        preview.verification_state = VerificationState::LayoutRejected;
        preview.signature_state = SignatureState::NotChecked;
        preview.signature_detail = "not_checked_runtime_policy_rejected".to_owned();
        return Ok(PackageInspection::not_verified(preview));
    }
    let permissions = permission_set(target.kind, &inspection)?;
    let permissions_digest = permission_digest(&permissions)?;
    preview.permissions_digest = Some(permissions_digest);
    preview.permissions = Some(permissions);
    let mut publisher = None;
    let (signature_state, signature_detail) = if target.feed_candidate {
        feed_signature_state(package_signature_present(bytes, target.kind))
    } else {
        match target.signature_format {
            SourceSignatureFormat::DetachedZipSha256 => classify_signature(
                &target.declared_signature,
                package_signature_present(bytes, target.kind),
                &target.trusted_keys,
                &digest,
            ),
            SourceSignatureFormat::A2aTaskV1 => match a2a_task_signature::verify(
                bytes,
                &module_bytes,
                &target.plugin_id,
                &target.version,
                &target.trusted_keys,
                &target.declared_signature,
            ) {
                Ok(verified) => {
                    publisher = Some(verified);
                    (SignatureState::Verified, "verified_a2a_task_v1".to_owned())
                }
                Err(reason) => (SignatureState::SignatureInvalid, reason.to_owned()),
            },
        }
    };
    preview.signature_state = signature_state;
    preview.signature_detail = signature_detail;
    preview.verification_state = match signature_state {
        SignatureState::Verified => VerificationState::Verified,
        SignatureState::Unsigned => VerificationState::Unsigned,
        SignatureState::SignatureInvalid | SignatureState::NotChecked => {
            VerificationState::SignatureInvalid
        }
    };
    Ok(PackageInspection {
        preview,
        module_bytes: Some(module_bytes),
        publisher,
    })
}

/// Match the runner assembly gate during verification: a package whose
/// manifests would make the runner's `PermissionPolicy` / `TaskSpec` parsing
/// fail can never be enabled, so it must not obtain an installable preview.
fn runtime_policy_rejection(
    bytes: &[u8],
    kind: PackageKind,
    module_bytes: &[u8],
) -> Option<&'static str> {
    match kind {
        PackageKind::ProviderWasm | PackageKind::LocalCollector => {
            let (Some(pack), Some(wasm)) = (
                super::read_json_entry(bytes, kind, "pack.json"),
                super::read_json_entry(bytes, kind, "wasm.json"),
            ) else {
                return Some("runtime_policy_manifests_unreadable");
            };
            let policy = match kind {
                PackageKind::ProviderWasm => {
                    crate::plugin_runtime::policy::PermissionPolicy::provider_from_manifests(
                        &pack, &wasm,
                    )
                }
                PackageKind::LocalCollector => {
                    crate::plugin_runtime::policy::PermissionPolicy::collector_from_manifests(
                        &pack, &wasm,
                    )
                }
                PackageKind::ScheduledTask => return Some("runtime_task_policy_rejected"),
            };
            policy.err().map(|_| match kind {
                PackageKind::ProviderWasm => "runtime_provider_policy_rejected",
                PackageKind::LocalCollector => "runtime_collector_policy_rejected",
                PackageKind::ScheduledTask => "runtime_task_policy_rejected",
            })
        }
        PackageKind::ScheduledTask => match std::str::from_utf8(module_bytes) {
            Ok(script) => crate::plugin_runtime::task::TaskSpec::parse(script)
                .err()
                .map(|_| "runtime_task_policy_rejected"),
            Err(_) => Some("runtime_task_policy_rejected"),
        },
    }
}

fn identity_matches(inspection: &Inspection, target: &PackageTarget) -> bool {
    match target.kind {
        PackageKind::ProviderWasm => inspection.pack.as_ref().is_some_and(|pack| {
            pack.id == target.plugin_id
                && pack.version == target.version
                && match target.category {
                    Category::Agent => {
                        matches!(pack.provider_category.as_deref(), None | Some("agent"))
                    }
                    Category::Web => pack.provider_category.as_deref() == Some("web"),
                    _ => false,
                }
        }),
        PackageKind::ScheduledTask => inspection
            .scheduled_task
            .as_ref()
            .is_some_and(|task| task.id == target.plugin_id && task.version == target.version),
        PackageKind::LocalCollector => {
            inspection
                .local_collector
                .as_ref()
                .is_some_and(|collector| {
                    collector.id == target.plugin_id && collector.version == target.version
                })
        }
    }
}

fn extract_module(
    bytes: &[u8],
    kind: PackageKind,
    inspection: &Inspection,
) -> Result<(String, u64, Vec<u8>), Refusal> {
    let module_bytes = match kind {
        PackageKind::ProviderWasm => {
            let pack = inspection.pack.as_ref().ok_or(Refusal::NotInstallable)?;
            let path = pack
                .entry
                .get(super::TARGET)
                .ok_or(Refusal::NotInstallable)?;
            let mut archive = super::open_checked_archive(bytes, kind.max_declared_bytes())
                .map_err(|_| Refusal::NotInstallable)?;
            read_archive_entry(&mut archive, path, super::MAX_WASM_BYTES)?
        }
        PackageKind::LocalCollector => {
            #[derive(Deserialize)]
            struct Manifest {
                entry: BTreeMap<String, String>,
            }
            let mut archive = super::open_checked_archive(bytes, kind.max_declared_bytes())
                .map_err(|_| Refusal::NotInstallable)?;
            let pack: Manifest = super::read_manifest(
                &mut archive,
                "pack.json",
                Finding::MissingPack,
                Finding::InvalidPack,
            )
            .map_err(|_| Refusal::NotInstallable)?;
            let path = pack
                .entry
                .get(super::TARGET)
                .ok_or(Refusal::NotInstallable)?;
            read_archive_entry(&mut archive, path, super::MAX_WASM_BYTES)?
        }
        PackageKind::ScheduledTask => {
            let mut archive = super::open_checked_archive(bytes, kind.max_declared_bytes())
                .map_err(|_| Refusal::NotInstallable)?;
            let mut path = None;
            for name in ["script.js", "plugin.js"] {
                if archive.by_name(name).is_ok() {
                    path = Some(name);
                    break;
                }
            }
            let path = path.ok_or(Refusal::NotInstallable)?;
            read_archive_entry(&mut archive, path, super::TASK_SCRIPT_MAX_BYTES as u64)?
        }
    };
    let digest: [u8; 32] = Sha256::digest(&module_bytes).into();
    let len = module_bytes.len() as u64;
    Ok((hex::encode(digest), len, module_bytes))
}

fn read_archive_entry(
    archive: &mut super::Archive<'_>,
    name: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, Refusal> {
    let entry = archive.by_name(name).map_err(|_| Refusal::NotInstallable)?;
    if entry.is_dir() {
        return Err(Refusal::NotInstallable);
    }
    let declared = entry.size();
    if declared == 0 || declared > max_bytes {
        return Err(Refusal::NotInstallable);
    }
    let mut bytes = Vec::new();
    let read = entry
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Refusal::NotInstallable)?;
    if read as u64 != declared || read as u64 > max_bytes || bytes.is_empty() {
        return Err(Refusal::NotInstallable);
    }
    Ok(bytes)
}

fn permission_set(kind: PackageKind, inspection: &Inspection) -> Result<PermissionSet, Refusal> {
    match kind {
        PackageKind::ProviderWasm => {
            let permissions = inspection
                .permissions
                .as_ref()
                .ok_or(Refusal::NotInstallable)?;
            Ok(PermissionSet {
                requires: permissions.requires.clone(),
                origins: permissions.origins.clone(),
                helpers: permissions.helpers.clone(),
                domains: Vec::new(),
                notify: false,
                captcha: false,
                memory_mib: permissions.memory_mib,
                concurrency: permissions.concurrency,
                additional_fields: permissions.additional_fields.clone(),
                roots: BTreeMap::new(),
                uninspected_permission_fields: 0,
            })
        }
        PackageKind::ScheduledTask => {
            let task = inspection
                .scheduled_task
                .as_ref()
                .ok_or(Refusal::NotInstallable)?;
            let value = serde_json::to_value(task).map_err(|_| Refusal::NotInstallable)?;
            let permissions = value
                .get("permissions")
                .and_then(Value::as_object)
                .ok_or(Refusal::NotInstallable)?;
            let additional_fields = string_array(permissions.get("additional_fields"));
            Ok(PermissionSet {
                requires: Vec::new(),
                origins: Vec::new(),
                helpers: Vec::new(),
                domains: string_array(permissions.get("domains")),
                notify: permissions
                    .get("notify")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                captcha: permissions
                    .get("captcha")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                memory_mib: None,
                concurrency: None,
                additional_fields,
                roots: BTreeMap::new(),
                uninspected_permission_fields: 0,
            })
        }
        PackageKind::LocalCollector => {
            let collector = inspection
                .local_collector
                .as_ref()
                .ok_or(Refusal::NotInstallable)?;
            let value = serde_json::to_value(collector).map_err(|_| Refusal::NotInstallable)?;
            let requires = string_array(value.get("declaredCapabilities"));
            let mut roots = BTreeMap::new();
            if let Some(counts) = value.get("rootCategoryCounts").and_then(Value::as_object) {
                for (key, count) in counts {
                    let count = count.as_u64().ok_or(Refusal::NotInstallable)?;
                    roots.insert(key.clone(), count);
                }
            }
            let uninspected_permission_fields = value
                .get("uninspectedPermissionFields")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok(PermissionSet {
                requires,
                origins: Vec::new(),
                helpers: Vec::new(),
                domains: Vec::new(),
                notify: false,
                captcha: false,
                memory_mib: None,
                concurrency: None,
                additional_fields: Vec::new(),
                roots,
                uninspected_permission_fields,
            })
        }
    }
}

pub(crate) fn permission_digest(permissions: &PermissionSet) -> Result<String, Refusal> {
    let bytes = serde_json::to_vec(permissions).map_err(|_| Refusal::NotInstallable)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn package_signature_present(bytes: &[u8], kind: PackageKind) -> bool {
    let Ok(mut archive) = super::open_checked_archive(bytes, kind.max_declared_bytes()) else {
        return false;
    };
    let has_pack = { archive.by_name("pack.json").is_ok() };
    if !has_pack {
        return false;
    }
    #[derive(Deserialize)]
    struct SignaturePack {
        #[serde(default)]
        signature: Option<Value>,
    }
    match super::read_manifest::<SignaturePack>(
        &mut archive,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    ) {
        Ok(pack) => matches!(pack.signature, Some(value) if !value.is_null()),
        Err(_) => false,
    }
}

/// Feed assets are pinned only by the directory snapshot's exact size and
/// SHA-256. An embedded package signature can be seen but AIGX has no approved
/// detached publisher signature over the archive digest, so the package stays
/// `unsigned` and requires explicit administrator acknowledgement.
fn feed_signature_state(package_signed: bool) -> (SignatureState, String) {
    (
        SignatureState::Unsigned,
        if package_signed {
            "feed_embedded_signature_unverified"
        } else {
            "feed_digest_only"
        }
        .to_owned(),
    )
}

fn classify_signature(
    declared: &DeclaredSignature,
    package_signed: bool,
    trusted_keys: &[TrustedKey],
    digest: &[u8; 32],
) -> (SignatureState, String) {
    match declared.state {
        SignatureDeclarationState::Malformed => {
            return (SignatureState::SignatureInvalid, "malformed".to_owned())
        }
        SignatureDeclarationState::Absent => {
            return if package_signed {
                (
                    SignatureState::SignatureInvalid,
                    "package_signature_requires_catalog_detached_signature".to_owned(),
                )
            } else {
                (SignatureState::Unsigned, "not_declared".to_owned())
            };
        }
        SignatureDeclarationState::Present => {}
    }
    if declared.algorithm.as_deref() != Some("ed25519") {
        return (SignatureState::SignatureInvalid, "malformed".to_owned());
    }
    let Some(key_id) = declared.key_id.as_deref() else {
        return (SignatureState::SignatureInvalid, "malformed".to_owned());
    };
    let Some(value) = declared.value.as_deref() else {
        return (SignatureState::SignatureInvalid, "malformed".to_owned());
    };
    let Some(key) = trusted_keys.iter().find(|key| key.key_id == key_id) else {
        return (SignatureState::SignatureInvalid, "unknown_key".to_owned());
    };
    let Ok(public_key) = hex::decode(&key.public_key) else {
        return (
            SignatureState::SignatureInvalid,
            "invalid_trusted_key".to_owned(),
        );
    };
    let Ok(signature) = hex::decode(value) else {
        return (SignatureState::SignatureInvalid, "malformed".to_owned());
    };
    if public_key.len() != 32 || signature.len() != 64 {
        return (SignatureState::SignatureInvalid, "malformed".to_owned());
    }
    if verify_ed25519(&public_key, digest, &signature) {
        (SignatureState::Verified, "verified".to_owned())
    } else {
        (SignatureState::SignatureInvalid, "bad_signature".to_owned())
    }
}

fn verify_ed25519(public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    let verifier = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public_key);
    verifier.verify(message, signature).is_ok()
}

fn finding_names(findings: &[Finding]) -> Vec<String> {
    serde_json::to_value(findings)
        .ok()
        .and_then(|value| value.as_array().cloned())
        .into_iter()
        .flatten()
        .filter_map(|value| value.as_str().map(str::to_owned))
        .collect()
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn preview_key(source_id: &str, plugin_id: &str, version: &str) -> String {
    format!("{source_id}:{plugin_id}:{version}")
}

fn entry_valid(entry: &CatalogEntry) -> bool {
    valid_id_like(&entry.id)
        && entry.releases.len() <= MAX_RELEASES
        && entry.omitted_releases <= MAX_RELEASES
        && entry.releases.iter().all(|release| {
            super::valid_version(&release.version)
                && release.target == entry.category.target()
                && validate_https_url(&release.asset_url).is_ok()
                && release.size > 0
                && release.size <= entry.category.max_bytes()
                && is_digest(&release.sha256)
                && release.module_sha256.as_deref().is_none_or(is_digest)
                && signature_valid(&release.signature)
        })
}

fn signature_valid(signature: &DeclaredSignature) -> bool {
    match signature.state {
        SignatureDeclarationState::Absent | SignatureDeclarationState::Malformed => true,
        SignatureDeclarationState::Present => {
            signature.algorithm.as_deref() == Some("ed25519")
                && signature.key_id.as_deref().is_some_and(valid_key_id)
                && signature
                    .value
                    .as_deref()
                    .is_some_and(|value| value.len() == 128 && is_hex(value))
        }
    }
}

fn trusted_keys_valid(keys: &[TrustedKey]) -> bool {
    keys.len() <= MAX_TRUSTED_KEYS
        && keys.iter().all(|key| {
            valid_key_id(&key.key_id) && key.public_key.len() == 64 && is_hex(&key.public_key)
        })
        && keys
            .iter()
            .enumerate()
            .all(|(index, key)| keys[..index].iter().all(|prior| prior.key_id != key.key_id))
}

#[allow(clippy::too_many_arguments)]
fn push_audit(
    book: &mut Book,
    actor: &str,
    action: &str,
    source_id: Option<&str>,
    plugin_id: Option<&str>,
    version: Option<&str>,
    revision: Option<u64>,
    detail: BTreeMap<String, String>,
    now: i64,
) -> anyhow::Result<()> {
    let seq = book.audit_seq.checked_add(1).ok_or(Refusal::Capacity)?;
    book.audit_seq = seq;
    book.audit.push(AuditEvent {
        seq,
        at_utc_ms: now,
        actor_id: actor.to_owned(),
        action: action.to_owned(),
        source_id: source_id.map(str::to_owned),
        plugin_id: plugin_id.map(str::to_owned),
        version: version.map(str::to_owned),
        revision,
        detail,
    });
    if book.audit.len() > MAX_AUDIT {
        let excess = book.audit.len() - MAX_AUDIT;
        book.audit.drain(0..excess);
    }
    Ok(())
}

fn detail<const N: usize>(pairs: [(&str, String); N]) -> anyhow::Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    for (key, value) in pairs {
        anyhow::ensure!(key.len() <= 64 && value.len() <= 256, Refusal::Capacity);
        map.insert(key.to_owned(), value);
    }
    Ok(map)
}

fn serialized_name<T: Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

fn now_utc_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn canonical_uuid(value: &str) -> bool {
    Uuid::parse_str(value)
        .is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == value)
}

fn valid_id_like(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn valid_slug_id(id: &str) -> bool {
    valid_id_like(id)
}

fn valid_key_id(key_id: &str) -> bool {
    !key_id.is_empty()
        && key_id.len() <= MAX_KEY_ID_BYTES
        && key_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn actor_valid(actor: &str) -> bool {
    !actor.is_empty() && actor.len() <= 128 && !actor.chars().any(char::is_control)
}

fn valid_actor_id(actor: &str) -> bool {
    actor_valid(actor)
}

fn action_valid(action: &str) -> bool {
    !action.is_empty() && action.len() <= 64 && !action.chars().any(char::is_control)
}

fn is_hex(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn normalize_digest(value: &str) -> Option<String> {
    if !is_digest(value) {
        return None;
    }
    Some(value.to_ascii_lowercase())
}

fn decode_material(raw: &str, expected_len: usize) -> Option<Vec<u8>> {
    let raw = raw.trim();
    if raw.len() == expected_len * 2 && is_hex(raw) {
        if let Ok(bytes) = hex::decode(raw) {
            if bytes.len() == expected_len {
                return Some(bytes);
            }
        }
    }
    fn decode_with<E: base64::Engine>(
        engine: &E,
        raw: &str,
        expected_len: usize,
    ) -> Option<Vec<u8>> {
        let bytes = engine.decode(raw).ok()?;
        (bytes.len() == expected_len).then_some(bytes)
    }
    decode_with(&general_purpose::STANDARD, raw, expected_len)
        .or_else(|| decode_with(&general_purpose::URL_SAFE_NO_PAD, raw, expected_len))
        .or_else(|| decode_with(&general_purpose::URL_SAFE, raw, expected_len))
}

fn normalize_public_key(raw: &str) -> Result<String, Refusal> {
    let bytes = decode_material(raw, 32).ok_or(Refusal::Input)?;
    Ok(hex::encode(bytes))
}

fn validate_https_url(raw: &str) -> Result<(), Refusal> {
    validate_https_url_with(raw, super::e2e_loopback_source_enabled())
}

fn validate_https_url_with(raw: &str, allow_loopback: bool) -> Result<(), Refusal> {
    if raw.is_empty()
        || raw.len() > MAX_URL_BYTES
        || raw.trim() != raw
        || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(Refusal::InvalidUrl);
    }
    let parsed = url::Url::parse(raw).map_err(|_| Refusal::InvalidUrl)?;
    if allow_loopback && super::is_e2e_loopback_http_url(&parsed) {
        return Ok(());
    }
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.host(), Some(url::Host::Domain(domain)) if !domain.is_empty())
    {
        return Err(Refusal::InvalidUrl);
    }
    Ok(())
}

fn parse_unique_json(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    struct UniqueValue(Value);

    impl<'de> Deserialize<'de> for UniqueValue {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct Unique;
            impl<'de> Visitor<'de> for Unique {
                type Value = UniqueValue;
                fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                    formatter.write_str("JSON with unique object keys")
                }
                fn visit_map<A: MapAccess<'de>>(
                    self,
                    mut input: A,
                ) -> Result<Self::Value, A::Error> {
                    let mut object = Map::new();
                    while let Some(key) = input.next_key::<String>()? {
                        if object.contains_key(&key) {
                            return Err(de::Error::custom("duplicate JSON field"));
                        }
                        object.insert(key, input.next_value::<UniqueValue>()?.0);
                    }
                    Ok(UniqueValue(Value::Object(object)))
                }
                fn visit_seq<A: SeqAccess<'de>>(
                    self,
                    mut input: A,
                ) -> Result<Self::Value, A::Error> {
                    let mut array = Vec::new();
                    while let Some(item) = input.next_element::<UniqueValue>()? {
                        array.push(item.0);
                    }
                    Ok(UniqueValue(Value::Array(array)))
                }
                fn visit_bool<E: de::Error>(self, value: bool) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::Bool(value)))
                }
                fn visit_u64<E: de::Error>(self, value: u64) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::from(value)))
                }
                fn visit_i64<E: de::Error>(self, value: i64) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::from(value)))
                }
                fn visit_f64<E: de::Error>(self, value: f64) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::from(value)))
                }
                fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::String(value.to_owned())))
                }
                fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                    Ok(UniqueValue(Value::Null))
                }
            }
            deserializer.deserialize_any(Unique)
        }
    }
    let unique: UniqueValue = serde_json::from_slice(bytes)?;
    Ok(unique.0)
}

#[cfg(test)]
mod tests;

// Acceptance-only until a separately authorized operator boundary is wired.
#[cfg(test)]
mod inactive_atomcode;
