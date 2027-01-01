//! Read-only update assessment for installed Agent2API native plugins.
//!
//! `updatable` compares the currently enabled installed version with a newer
//! candidate from the same explicitly trusted source whose identity matches
//! and whose package verification evidence is still current. A verified
//! candidate does not need an approval; discovering an update never approves
//! or installs it. Any missing or ambiguous evidence fails closed.
use std::collections::BTreeMap;

use serde::Serialize;

use super::{
    check_approval, preview_key, trusted_keys_valid, upstream_catalog::DiscoveredRelease,
    upstream_catalog::DiscoveryArtifact, upstream_catalog::DiscoveryStatus,
    upstream_catalog::FeedKind, upstream_catalog::UpstreamDiscovery, CatalogEntry, CatalogRelease,
    Category, DigestState, InstallRecord, ModuleDigestState, PluginState, PreviewRecord,
    SignatureState, Snapshot, SourceConfig, SourceSignatureFormat, VerificationState,
    VersionRecord,
};

/// Evidence for a newer verified candidate. Informational only: it never
/// grants approval, installation or runtime authority.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct PluginUpdateCandidate {
    pub(crate) current_version: String,
    pub(crate) candidate_version: String,
    pub(crate) source_id: String,
    pub(crate) archive_sha256: String,
    pub(crate) archive_bytes: u64,
    pub(crate) already_approved: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UpdateStatus {
    Updatable,
    NotEnabled,
    CurrentUnverified,
    UntrustedSource,
    SnapshotMissing,
    SnapshotStale,
    NotInCatalog,
    IdentityMismatch,
    UpToDate,
    UnverifiedCandidate,
    Undetermined,
}

impl UpdateStatus {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Updatable => "updatable",
            Self::NotEnabled => "not_enabled",
            Self::CurrentUnverified => "current_unverified",
            Self::UntrustedSource => "untrusted_source",
            Self::SnapshotMissing => "snapshot_missing",
            Self::SnapshotStale => "snapshot_stale",
            Self::NotInCatalog => "not_in_catalog",
            Self::IdentityMismatch => "identity_mismatch",
            Self::UpToDate => "up_to_date",
            Self::UnverifiedCandidate => "unverified_candidate",
            Self::Undetermined => "undetermined",
        }
    }
}

/// Per-install assessment consumed by the installs API and by maintenance
/// checks such as `pluginCatalogCheck`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PluginUpdateAssessment {
    pub(crate) plugin_id: String,
    pub(crate) status: UpdateStatus,
    pub(crate) update: Option<PluginUpdateCandidate>,
}

impl PluginUpdateAssessment {
    fn without_update(plugin_id: &str, status: UpdateStatus) -> Self {
        Self {
            plugin_id: plugin_id.to_owned(),
            status,
            update: None,
        }
    }
}

/// Existing install record plus the computed update assessment, serialized by
/// `GET /api/plugins/installs`. Existing fields remain flat at the top level.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct InstallWithUpdate {
    #[serde(flatten)]
    pub(crate) install: InstallRecord,
    pub(crate) updatable: bool,
    pub(crate) update_status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) update: Option<PluginUpdateCandidate>,
}

pub(super) fn assess_install(
    install: &InstallRecord,
    sources: &BTreeMap<String, SourceConfig>,
    snapshots: &BTreeMap<String, Snapshot>,
    previews: &BTreeMap<String, PreviewRecord>,
    allow_prerelease: bool,
) -> PluginUpdateAssessment {
    let plugin_id = install.plugin_id.as_str();
    if install.state != PluginState::Enabled {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotEnabled);
    }
    let Some(active_version) = install.active_version.as_deref() else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotEnabled);
    };
    let Some(current) = install.versions.get(active_version) else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotEnabled);
    };
    if !current.installed || current.version.as_str() != active_version {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotEnabled);
    }
    if check_approval(current).is_err() {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::CurrentUnverified);
    }
    let Some(source) = sources.get(&current.source_id) else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::UntrustedSource);
    };
    // Feed sources are anchored by their fixed HTTPS directory URL, not by an
    // administrator-supplied trusted key. Custom sources still require keys.
    let feed_kind = FeedKind::from_url(&source.url);
    if source.id != current.source_id
        || (feed_kind.is_none()
            && (source.trusted_keys.is_empty() || !trusted_keys_valid(&source.trusted_keys)))
    {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::UntrustedSource);
    }
    let Some(snapshot) = snapshots.get(&source.id) else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::SnapshotMissing);
    };
    if snapshot.source_revision != source.revision {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::SnapshotStale);
    }
    if let Some(discovery) = &snapshot.upstream_discovery {
        return assess_feed_install(
            install,
            current,
            source,
            snapshot,
            discovery,
            previews,
            allow_prerelease,
        );
    }
    let Some(entry) = snapshot
        .entries
        .iter()
        .find(|entry| entry.id.as_str() == plugin_id)
    else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    };
    if !entry.enabled {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    }
    if entry.category != current.category {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::IdentityMismatch);
    }
    let mut has_newer_release = false;
    let mut undetermined = false;
    let mut best: Option<(&CatalogRelease, &PreviewRecord)> = None;
    // Update channel: when the beta channel is off, prerelease catalog
    // releases are not offered as update candidates. They stay in the
    // snapshot and remain installable explicitly; they are only skipped here.
    for release in entry
        .releases
        .iter()
        .filter(|release| release.enabled && (allow_prerelease || !release.prerelease))
    {
        match crate::update::compare_versions(&release.version, &current.version) {
            Some(1) => {
                has_newer_release = true;
                let key = preview_key(&source.id, plugin_id, &release.version);
                let Some(preview) = previews.get(&key) else {
                    continue;
                };
                if !verified_candidate(plugin_id, source, snapshot, entry, release, preview) {
                    continue;
                }
                let replace = match best {
                    None => true,
                    Some((existing, _)) => {
                        crate::update::compare_versions(&release.version, &existing.version)
                            == Some(1)
                    }
                };
                if replace {
                    best = Some((release, preview));
                }
            }
            Some(_) => {}
            None => undetermined = true,
        }
    }
    if let Some((release, preview)) = best {
        return PluginUpdateAssessment {
            plugin_id: plugin_id.to_owned(),
            status: UpdateStatus::Updatable,
            update: Some(PluginUpdateCandidate {
                current_version: current.version.clone(),
                candidate_version: release.version.clone(),
                source_id: source.id.clone(),
                archive_sha256: release.sha256.clone(),
                archive_bytes: release.size,
                already_approved: already_approved(install, &source.id, release, preview),
            }),
        };
    }
    let status = if has_newer_release {
        UpdateStatus::UnverifiedCandidate
    } else if undetermined {
        UpdateStatus::Undetermined
    } else {
        UpdateStatus::UpToDate
    };
    PluginUpdateAssessment::without_update(plugin_id, status)
}

/// Assess an install whose source snapshot came from an official/community
/// feed. Discovery candidates are digest-pinned unsigned packages, so a newer
/// release only counts once its exact preview exists with matching evidence.
/// Scheduled tasks stay on the custody path and are not assessed here.
fn assess_feed_install(
    install: &InstallRecord,
    current: &VersionRecord,
    source: &SourceConfig,
    snapshot: &Snapshot,
    discovery: &UpstreamDiscovery,
    previews: &BTreeMap<String, PreviewRecord>,
    allow_prerelease: bool,
) -> PluginUpdateAssessment {
    let plugin_id = install.plugin_id.as_str();
    let Some(package) = discovery
        .packages
        .iter()
        .find(|package| package.id == plugin_id)
    else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    };
    if !package.enabled || package.status != DiscoveryStatus::ListedOnly {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    }
    let Some(category) = Category::read_family(&package.family) else {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    };
    if category == Category::ScheduledTask {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::NotInCatalog);
    }
    if category != current.category {
        return PluginUpdateAssessment::without_update(plugin_id, UpdateStatus::IdentityMismatch);
    }
    let mut has_newer_release = false;
    let mut undetermined = false;
    let mut best: Option<(&DiscoveryArtifact, &PreviewRecord)> = None;
    for release in &package.releases {
        if !allow_prerelease && release.prerelease {
            continue;
        }
        let Some(artifact) = release.artifact.as_ref() else {
            continue;
        };
        match crate::update::compare_versions(&artifact.version, &current.version) {
            Some(1) => {
                has_newer_release = true;
                let key = preview_key(&source.id, plugin_id, &artifact.version);
                let Some(preview) = previews.get(&key) else {
                    continue;
                };
                if release
                    .asset_url(discovery.feed_kind, &package.id)
                    .is_none()
                {
                    continue;
                }
                if !verified_feed_candidate(
                    plugin_id,
                    source,
                    snapshot,
                    category,
                    discovery.feed_kind,
                    release,
                    artifact,
                    preview,
                ) {
                    continue;
                }
                let replace = match best {
                    None => true,
                    Some((existing, _)) => {
                        crate::update::compare_versions(&artifact.version, &existing.version)
                            == Some(1)
                    }
                };
                if replace {
                    best = Some((artifact, preview));
                }
            }
            Some(_) => {}
            None => undetermined = true,
        }
    }
    if let Some((artifact, preview)) = best {
        return PluginUpdateAssessment {
            plugin_id: plugin_id.to_owned(),
            status: UpdateStatus::Updatable,
            update: Some(PluginUpdateCandidate {
                current_version: current.version.clone(),
                candidate_version: artifact.version.clone(),
                source_id: source.id.clone(),
                archive_sha256: artifact.sha256.clone(),
                archive_bytes: artifact.size,
                already_approved: already_approved_feed(install, &source.id, artifact, preview),
            }),
        };
    }
    let status = if has_newer_release {
        UpdateStatus::UnverifiedCandidate
    } else if undetermined {
        UpdateStatus::Undetermined
    } else {
        UpdateStatus::UpToDate
    };
    PluginUpdateAssessment::without_update(plugin_id, status)
}

#[allow(clippy::too_many_arguments)]
fn verified_feed_candidate(
    plugin_id: &str,
    source: &SourceConfig,
    snapshot: &Snapshot,
    category: Category,
    feed_kind: FeedKind,
    release: &DiscoveredRelease,
    artifact: &DiscoveryArtifact,
    preview: &PreviewRecord,
) -> bool {
    release.asset_url(feed_kind, plugin_id).is_some()
        && preview.source_id.as_str() == source.id.as_str()
        && preview.plugin_id.as_str() == plugin_id
        && preview.version.as_str() == artifact.version.as_str()
        && preview.source_revision == source.revision
        && preview.snapshot_revision == snapshot.revision
        && preview.catalog_sha256.as_str() == snapshot.catalog_sha256.as_str()
        && preview.signature_format == SourceSignatureFormat::DetachedZipSha256
        && preview.feed_candidate
        && preview.verification_state == VerificationState::Unsigned
        && preview.signature_state == SignatureState::Unsigned
        && preview.digest_state == DigestState::Matched
        && matches!(
            preview.module_digest_state,
            ModuleDigestState::MatchedCatalog | ModuleDigestState::ComputedBinding
        )
        && preview.layout_findings.is_empty()
        && preview.permissions.is_some()
        && preview.permissions_digest.is_some()
        && preview.archive_sha256.as_deref() == Some(artifact.sha256.as_str())
        && preview.archive_bytes == Some(artifact.size)
        && preview.module_sha256.is_some()
        && preview.module_bytes.is_some()
        && preview.category == category
        && preview.package_kind.as_str() == category.package_kind_name()
        && preview.target.as_str() == artifact.target.as_str()
}

fn already_approved_feed(
    install: &InstallRecord,
    source_id: &str,
    artifact: &DiscoveryArtifact,
    preview: &PreviewRecord,
) -> bool {
    let Some(existing) = install.versions.get(&artifact.version) else {
        return false;
    };
    existing.version.as_str() == artifact.version.as_str()
        && existing.source_id.as_str() == source_id
        && existing.archive_sha256.as_str() == artifact.sha256.as_str()
        && existing.archive_bytes == artifact.size
        && preview.module_sha256.as_deref() == Some(existing.module_sha256.as_str())
        && check_approval(existing).is_ok()
}

fn verified_candidate(
    plugin_id: &str,
    source: &SourceConfig,
    snapshot: &Snapshot,
    entry: &CatalogEntry,
    release: &CatalogRelease,
    preview: &PreviewRecord,
) -> bool {
    preview.source_id.as_str() == source.id.as_str()
        && preview.plugin_id.as_str() == plugin_id
        && preview.version.as_str() == release.version.as_str()
        && preview.source_revision == source.revision
        && preview.snapshot_revision == snapshot.revision
        && preview.catalog_sha256.as_str() == snapshot.catalog_sha256.as_str()
        && preview.signature_format == source.signature_format
        && preview.verification_state == VerificationState::Verified
        && preview.signature_state == SignatureState::Verified
        && preview.digest_state == DigestState::Matched
        && matches!(
            preview.module_digest_state,
            ModuleDigestState::MatchedCatalog | ModuleDigestState::ComputedBinding
        )
        && preview.layout_findings.is_empty()
        && preview.permissions.is_some()
        && preview.permissions_digest.is_some()
        && preview.archive_sha256.as_deref() == Some(release.sha256.as_str())
        && preview.archive_bytes == Some(release.size)
        && preview.module_sha256.is_some()
        && preview.module_bytes.is_some()
        && release
            .module_sha256
            .as_deref()
            .is_none_or(|expected| preview.module_sha256.as_deref() == Some(expected))
        && preview.category == entry.category
        && preview.package_kind.as_str() == entry.category.package_kind_name()
        && preview.target.as_str() == release.target.as_str()
}

fn already_approved(
    install: &InstallRecord,
    source_id: &str,
    release: &CatalogRelease,
    preview: &PreviewRecord,
) -> bool {
    let Some(existing) = install.versions.get(&release.version) else {
        return false;
    };
    existing.version.as_str() == release.version.as_str()
        && existing.source_id.as_str() == source_id
        && existing.archive_sha256.as_str() == release.sha256.as_str()
        && existing.archive_bytes == release.size
        && preview.module_sha256.as_deref() == Some(existing.module_sha256.as_str())
        && check_approval(existing).is_ok()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::super::{
        preview_key, ApprovalRecord, CatalogEntry, CatalogRelease, Category, DeclaredSignature,
        DigestState, InstallRecord, ModuleDigestState, PermissionSet, PluginState, PreviewRecord,
        SignatureState, Snapshot, SourceConfig, SourceSignatureFormat, TrustedKey,
        VerificationState, VersionRecord,
    };
    use super::{
        assess_install, InstallWithUpdate, PluginUpdateAssessment, PluginUpdateCandidate,
        UpdateStatus,
    };

    const SOURCE: &str = "custom";
    const PLUGIN: &str = "fixture";
    const TARGET: &str = "wasm32-unknown-unknown";
    const CURRENT: &str = "1.0.0";
    const CANDIDATE: &str = "1.1.0";

    fn hex(value: char) -> String {
        value.to_string().repeat(64)
    }

    fn permissions_digest() -> String {
        hex('e')
    }

    fn trusted_source() -> SourceConfig {
        SourceConfig {
            id: SOURCE.to_owned(),
            url: "https://plugins.example.test/catalog.json".to_owned(),
            revision: 1,
            trusted_keys: vec![TrustedKey {
                key_id: "release-key".to_owned(),
                public_key: hex('a'),
            }],
            signature_format: SourceSignatureFormat::DetachedZipSha256,
        }
    }

    fn release(version: &str, sha: char) -> CatalogRelease {
        CatalogRelease {
            version: version.to_owned(),
            enabled: true,
            prerelease: false,
            target: TARGET.to_owned(),
            asset_url: "https://plugins.example.test/package.zip".to_owned(),
            size: 10,
            sha256: hex(sha),
            module_sha256: Some(hex('d')),
            signature: DeclaredSignature::absent(),
        }
    }

    fn preview(version: &str, sha: char, catalog_sha: char) -> PreviewRecord {
        PreviewRecord {
            source_id: SOURCE.to_owned(),
            plugin_id: PLUGIN.to_owned(),
            version: version.to_owned(),
            preview_revision: 1,
            source_revision: 1,
            snapshot_revision: 1,
            catalog_sha256: hex(catalog_sha),
            package_kind: "provider_wasm".to_owned(),
            category: Category::Agent,
            target: TARGET.to_owned(),
            archive_sha256: Some(hex(sha)),
            archive_bytes: Some(10),
            declared_sha256: hex(sha),
            declared_bytes: 10,
            module_sha256: Some(hex('d')),
            module_bytes: Some(8),
            digest_state: DigestState::Matched,
            module_digest_state: ModuleDigestState::MatchedCatalog,
            signature_format: SourceSignatureFormat::DetachedZipSha256,
            signature_state: SignatureState::Verified,
            signature_detail: "verified".to_owned(),
            verification_state: VerificationState::Verified,
            permissions: Some(PermissionSet::default()),
            permissions_digest: Some(permissions_digest()),
            layout_findings: Vec::new(),
            verified_at_utc_ms: 1,
            feed_candidate: false,
        }
    }

    fn version_record(version: &str, sha: char, installed: bool) -> VersionRecord {
        VersionRecord {
            version: version.to_owned(),
            package_kind: "provider_wasm".to_owned(),
            category: Category::Agent,
            source_id: SOURCE.to_owned(),
            source_revision: 1,
            snapshot_revision: 1,
            catalog_sha256: hex('b'),
            archive_sha256: hex(sha),
            archive_bytes: 10,
            module_sha256: hex('d'),
            module_bytes: 8,
            signature_format: SourceSignatureFormat::DetachedZipSha256,
            signature_state: SignatureState::Verified,
            signature_detail: "verified".to_owned(),
            verification_state: VerificationState::Verified,
            permissions: PermissionSet::default(),
            permissions_digest: permissions_digest(),
            approval: ApprovalRecord {
                approved_by: "admin-a".to_owned(),
                approved_at_utc_ms: 1,
                revision: 1,
                permissions_digest: permissions_digest(),
                archive_sha256: hex(sha),
                module_sha256: hex('d'),
                signature_format: SourceSignatureFormat::DetachedZipSha256,
                signature_state: SignatureState::Verified,
                permission_change_confirmed: false,
                permission_change_from: None,
            },
            installed,
            installed_at_utc_ms: installed.then_some(2),
            last_activated_at_utc_ms: installed.then_some(2),
        }
    }

    struct Fixture {
        sources: BTreeMap<String, SourceConfig>,
        snapshots: BTreeMap<String, Snapshot>,
        previews: BTreeMap<String, PreviewRecord>,
        install: InstallRecord,
    }

    impl Fixture {
        fn new() -> Self {
            let mut sources = BTreeMap::new();
            sources.insert(SOURCE.to_owned(), trusted_source());
            let mut snapshots = BTreeMap::new();
            snapshots.insert(
                SOURCE.to_owned(),
                Snapshot {
                    revision: 1,
                    source_revision: 1,
                    catalog_sha256: hex('b'),
                    fetched_at_utc_ms: 1,
                    schema_version: 2,
                    entries: vec![CatalogEntry {
                        id: PLUGIN.to_owned(),
                        name: Some("Fixture".to_owned()),
                        category: Category::Agent,
                        enabled: true,
                        releases: vec![release(CURRENT, 'c'), release(CANDIDATE, 'e')],
                        omitted_releases: 0,
                    }],
                    omitted_entries: 0,
                    upstream_discovery: None,
                    official_task_transport: false,
                },
            );
            let mut previews = BTreeMap::new();
            previews.insert(
                preview_key(SOURCE, PLUGIN, CANDIDATE),
                preview(CANDIDATE, 'e', 'b'),
            );
            let mut versions = BTreeMap::new();
            versions.insert(CURRENT.to_owned(), version_record(CURRENT, 'c', true));
            let install = InstallRecord {
                plugin_id: PLUGIN.to_owned(),
                revision: 2,
                state: PluginState::Enabled,
                active_version: Some(CURRENT.to_owned()),
                versions,
            };
            Self {
                sources,
                snapshots,
                previews,
                install,
            }
        }

        fn assess(&self) -> PluginUpdateAssessment {
            self.assess_with_channel(true)
        }

        fn assess_with_channel(&self, allow_prerelease: bool) -> PluginUpdateAssessment {
            assess_install(
                &self.install,
                &self.sources,
                &self.snapshots,
                &self.previews,
                allow_prerelease,
            )
        }
    }

    #[test]
    fn verified_newer_same_source_candidate_is_updatable_without_approval() {
        let fixture = Fixture::new();
        let assessment = fixture.assess();
        assert_eq!(assessment.plugin_id, PLUGIN);
        assert_eq!(assessment.status, UpdateStatus::Updatable);
        assert_eq!(
            assessment.update,
            Some(PluginUpdateCandidate {
                current_version: CURRENT.to_owned(),
                candidate_version: CANDIDATE.to_owned(),
                source_id: SOURCE.to_owned(),
                archive_sha256: hex('e'),
                archive_bytes: 10,
                already_approved: false,
            })
        );
        assert_eq!(assessment.status.as_str(), "updatable");
    }

    #[test]
    fn prerelease_candidate_requires_the_beta_channel() {
        let mut fixture = Fixture::new();
        {
            let snapshot = fixture.snapshots.get_mut(SOURCE).unwrap();
            let entry = snapshot.entries.first_mut().unwrap();
            let candidate = entry
                .releases
                .iter_mut()
                .find(|release| release.version == CANDIDATE)
                .unwrap();
            candidate.prerelease = true;
        }
        // Stable-only channel: the verified prerelease candidate is not
        // offered; the install is reported up to date, not as a failure.
        let stable = fixture.assess_with_channel(false);
        assert_eq!(stable.status, UpdateStatus::UpToDate);
        assert!(stable.update.is_none());
        // Beta channel: the same snapshot and preview offer it again.
        let beta = fixture.assess_with_channel(true);
        assert_eq!(beta.status, UpdateStatus::Updatable);
        assert_eq!(beta.update.unwrap().candidate_version, CANDIDATE);
    }

    #[test]
    fn candidate_approval_is_reported_but_never_required() {
        let mut fixture = Fixture::new();
        let approved = version_record(CANDIDATE, 'e', false);
        fixture
            .install
            .versions
            .insert(CANDIDATE.to_owned(), approved);
        let assessment = fixture.assess();
        assert_eq!(assessment.status, UpdateStatus::Updatable);
        assert!(assessment.update.unwrap().already_approved);

        let mut stale = Fixture::new();
        stale
            .install
            .versions
            .insert(CANDIDATE.to_owned(), version_record(CANDIDATE, 'e', false));
        stale
            .install
            .versions
            .get_mut(CANDIDATE)
            .unwrap()
            .approval
            .archive_sha256 = hex('f');
        let stale_assessment = stale.assess();
        assert_eq!(stale_assessment.status, UpdateStatus::Updatable);
        assert!(!stale_assessment.update.unwrap().already_approved);
    }

    #[test]
    fn unverified_or_stale_candidate_evidence_is_rejected() {
        let mut unsigned = Fixture::new();
        {
            let preview = unsigned
                .previews
                .get_mut(&preview_key(SOURCE, PLUGIN, CANDIDATE))
                .unwrap();
            preview.verification_state = VerificationState::Unsigned;
            preview.signature_state = SignatureState::Unsigned;
        }
        assert_eq!(unsigned.assess().status, UpdateStatus::UnverifiedCandidate);

        let mut signature_invalid = Fixture::new();
        signature_invalid
            .previews
            .get_mut(&preview_key(SOURCE, PLUGIN, CANDIDATE))
            .unwrap()
            .signature_state = SignatureState::SignatureInvalid;
        assert_eq!(
            signature_invalid.assess().status,
            UpdateStatus::UnverifiedCandidate
        );

        let mut missing = Fixture::new();
        missing
            .previews
            .remove(&preview_key(SOURCE, PLUGIN, CANDIDATE));
        assert_eq!(missing.assess().status, UpdateStatus::UnverifiedCandidate);

        let mut stale_snapshot = Fixture::new();
        stale_snapshot
            .previews
            .get_mut(&preview_key(SOURCE, PLUGIN, CANDIDATE))
            .unwrap()
            .snapshot_revision = 2;
        assert_eq!(
            stale_snapshot.assess().status,
            UpdateStatus::UnverifiedCandidate
        );

        let mut digest_mismatch = Fixture::new();
        digest_mismatch
            .previews
            .get_mut(&preview_key(SOURCE, PLUGIN, CANDIDATE))
            .unwrap()
            .archive_sha256 = Some(hex('f'));
        assert_eq!(
            digest_mismatch.assess().status,
            UpdateStatus::UnverifiedCandidate
        );

        let mut wrong_identity = Fixture::new();
        wrong_identity
            .previews
            .get_mut(&preview_key(SOURCE, PLUGIN, CANDIDATE))
            .unwrap()
            .plugin_id = "other".to_owned();
        assert_eq!(
            wrong_identity.assess().status,
            UpdateStatus::UnverifiedCandidate
        );
    }

    #[test]
    fn source_trust_snapshot_and_identity_must_all_match() {
        let mut untrusted = Fixture::new();
        untrusted
            .sources
            .get_mut(SOURCE)
            .unwrap()
            .trusted_keys
            .clear();
        assert_eq!(untrusted.assess().status, UpdateStatus::UntrustedSource);

        let mut missing_source = Fixture::new();
        missing_source.sources.clear();
        assert_eq!(
            missing_source.assess().status,
            UpdateStatus::UntrustedSource
        );

        let mut missing_snapshot = Fixture::new();
        missing_snapshot.snapshots.clear();
        assert_eq!(
            missing_snapshot.assess().status,
            UpdateStatus::SnapshotMissing
        );

        let mut stale_snapshot = Fixture::new();
        stale_snapshot
            .snapshots
            .get_mut(SOURCE)
            .unwrap()
            .source_revision = 2;
        assert_eq!(stale_snapshot.assess().status, UpdateStatus::SnapshotStale);

        let mut other_entry = Fixture::new();
        other_entry.snapshots.get_mut(SOURCE).unwrap().entries[0].id = "other".to_owned();
        assert_eq!(other_entry.assess().status, UpdateStatus::NotInCatalog);

        let mut disabled_entry = Fixture::new();
        disabled_entry.snapshots.get_mut(SOURCE).unwrap().entries[0].enabled = false;
        assert_eq!(disabled_entry.assess().status, UpdateStatus::NotInCatalog);

        let mut category_mismatch = Fixture::new();
        category_mismatch.snapshots.get_mut(SOURCE).unwrap().entries[0].category = Category::Web;
        assert_eq!(
            category_mismatch.assess().status,
            UpdateStatus::IdentityMismatch
        );
    }

    #[test]
    fn disabled_or_unapproved_current_install_is_never_updatable() {
        let mut disabled = Fixture::new();
        disabled.install.state = PluginState::Disabled;
        assert_eq!(disabled.assess().status, UpdateStatus::NotEnabled);

        let mut approved = Fixture::new();
        approved.install.state = PluginState::Approved;
        approved.install.active_version = None;
        assert_eq!(approved.assess().status, UpdateStatus::NotEnabled);

        let mut stale = Fixture::new();
        stale
            .install
            .versions
            .get_mut(CURRENT)
            .unwrap()
            .approval
            .archive_sha256 = hex('f');
        assert_eq!(stale.assess().status, UpdateStatus::CurrentUnverified);
    }

    #[test]
    fn latest_verified_candidate_wins_and_older_or_disabled_releases_are_ignored() {
        let mut multiple = Fixture::new();
        let entry = &mut multiple.snapshots.get_mut(SOURCE).unwrap().entries[0];
        entry.releases.push(release("1.2.0", '7'));
        entry.releases.push(release("1.3.0", '8'));
        multiple.previews.insert(
            preview_key(SOURCE, PLUGIN, "1.2.0"),
            preview("1.2.0", '7', 'b'),
        );
        multiple.previews.insert(
            preview_key(SOURCE, PLUGIN, "1.3.0"),
            preview("1.3.0", '8', 'b'),
        );
        let assessment = multiple.assess();
        assert_eq!(assessment.status, UpdateStatus::Updatable);
        assert_eq!(assessment.update.unwrap().candidate_version, "1.3.0");

        let mut highest_unverified = Fixture::new();
        let entry = &mut highest_unverified
            .snapshots
            .get_mut(SOURCE)
            .unwrap()
            .entries[0];
        entry.releases.push(release("1.2.0", '7'));
        let assessment = highest_unverified.assess();
        assert_eq!(assessment.status, UpdateStatus::Updatable);
        assert_eq!(assessment.update.unwrap().candidate_version, CANDIDATE);

        let mut disabled_candidate = Fixture::new();
        disabled_candidate
            .snapshots
            .get_mut(SOURCE)
            .unwrap()
            .entries[0]
            .releases[1]
            .enabled = false;
        assert_eq!(disabled_candidate.assess().status, UpdateStatus::UpToDate);

        let mut older_only = Fixture::new();
        let entry = &mut older_only.snapshots.get_mut(SOURCE).unwrap().entries[0];
        entry.releases = vec![release("0.9.0", '9')];
        assert_eq!(older_only.assess().status, UpdateStatus::UpToDate);
    }

    #[test]
    fn unparseable_versions_fail_closed_as_undetermined() {
        let mut fixture = Fixture::new();
        let mut record = fixture.install.versions.remove(CURRENT).unwrap();
        record.version = "1".to_owned();
        fixture.install.active_version = Some("1".to_owned());
        fixture.install.versions.insert("1".to_owned(), record);
        assert_eq!(fixture.assess().status, UpdateStatus::Undetermined);
    }

    #[test]
    fn serialized_install_view_keeps_existing_fields_flat_and_omits_absent_update() {
        let fixture = Fixture::new();
        let assessment = fixture.assess();
        let view = InstallWithUpdate {
            install: fixture.install.clone(),
            updatable: assessment.update.is_some(),
            update_status: assessment.status.as_str(),
            update: assessment.update,
        };
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["plugin_id"], PLUGIN);
        assert_eq!(json["state"], "enabled");
        assert_eq!(json["active_version"], CURRENT);
        assert_eq!(json["updatable"], true);
        assert_eq!(json["update_status"], "updatable");
        assert_eq!(json["update"]["candidate_version"], CANDIDATE);

        let empty = InstallWithUpdate {
            install: fixture.install.clone(),
            updatable: false,
            update_status: "up_to_date",
            update: None,
        };
        let json = serde_json::to_value(&empty).unwrap();
        assert!(json.get("update").is_none());
        assert_eq!(json["updatable"], false);
    }
}
