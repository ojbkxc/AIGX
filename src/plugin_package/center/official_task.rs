//! Read-only verification against one explicitly trusted, directly fetched feed.
//! Neither a request nor upstream JSON can supply an arbitrary download URL.
use std::{collections::BTreeSet, net::SocketAddr, time::Duration};

use reqwest::{header, StatusCode};
use serde::{Deserialize, Serialize};

use super::{
    verify_package_bytes, Book, Category, DeclaredSignature, DigestState, FeedKind, PackageTarget,
    Refusal, Registry, SignatureState, SourceSignatureFormat, VerificationState,
};
use crate::plugin_package::PackageKind;

pub(crate) const CATALOG_URL: &str =
    "https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json";
const CATALOG_HOST: &str = "cdn.agent2api.dev";
const ARTIFACT_HOST: &str = "agent2api.dev";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESOLVED_ADDRESSES: usize = 32;

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum FetchError {
    Address,
    Transport,
    RejectedResponse,
    Size,
    Timeout,
}

pub(crate) struct DirectCatalog(Vec<u8>);

impl DirectCatalog {
    pub(super) fn bytes(&self) -> &[u8] {
        &self.0
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct VerifyOfficialTaskInput {
    plugin_id: String,
    version: String,
    release_ref: String,
    archive_sha256: String,
    expected_source_revision: u64,
    expected_snapshot_revision: u64,
    expected_catalog_sha256: String,
}

pub(crate) struct OfficialTaskTarget {
    package: PackageTarget,
    selected: VerifyOfficialTaskInput,
}

#[derive(Serialize)]
pub(crate) struct OfficialTaskEvidence {
    source_id: String,
    source_revision: u64,
    snapshot_revision: u64,
    catalog_sha256: String,
    plugin_id: String,
    version: String,
    release_ref: String,
    declared_archive_sha256: String,
    declared_archive_bytes: u64,
    archive_sha256: Option<String>,
    archive_bytes: Option<u64>,
    module_sha256: Option<String>,
    module_bytes: Option<u64>,
    module_binding: Option<&'static str>,
    verification_state: VerificationState,
    signature_state: SignatureState,
    signature_detail: String,
    permissions_digest: Option<String>,
}

pub(super) fn segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
}

pub(super) fn exact_delivery_url(id: &str, tag: &str, version: &str) -> Option<String> {
    if !super::valid_id_like(id) || !segment(tag) || !segment(version) {
        return None;
    }
    Some(format!(
        "https://{ARTIFACT_HOST}/downloads/plugins/{id}/{tag}/{id}-{version}-task-script.zip"
    ))
}

fn canonical_sha256(s: &str) -> bool {
    // Staged input uses the canonical lowercase representation, never a loose
    // comparison or a default release.
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn target(
    book: &Book,
    source_id: &str,
    input: VerifyOfficialTaskInput,
) -> anyhow::Result<OfficialTaskTarget> {
    anyhow::ensure!(
        super::valid_slug_id(source_id)
            && super::valid_id_like(&input.plugin_id)
            && segment(&input.version)
            && segment(&input.release_ref)
            && canonical_sha256(&input.archive_sha256)
            && canonical_sha256(&input.expected_catalog_sha256)
            && input.expected_source_revision > 0
            && input.expected_snapshot_revision > 0,
        Refusal::Input
    );
    let source = book.sources.get(source_id).ok_or(Refusal::NotFound)?;
    anyhow::ensure!(
        source.url == CATALOG_URL
            && source.signature_format == SourceSignatureFormat::A2aTaskV1
            && !source.trusted_keys.is_empty(),
        Refusal::NotInstallable
    );
    let snapshot = book
        .snapshots
        .get(source_id)
        .ok_or(Refusal::SnapshotMissing)?;
    anyhow::ensure!(
        snapshot.official_task_transport
            && snapshot.source_revision == source.revision
            && source.revision == input.expected_source_revision
            && snapshot.revision == input.expected_snapshot_revision
            && snapshot.catalog_sha256 == input.expected_catalog_sha256,
        Refusal::Conflict
    );
    let discovery = snapshot
        .upstream_discovery
        .as_ref()
        .filter(|row| row.feed_kind == FeedKind::Official)
        .ok_or(Refusal::ReleaseNotFound)?;
    let entry = discovery
        .packages
        .iter()
        .find(|row| {
            row.id == input.plugin_id
                && row.family == "scheduled_task"
                && row.enabled
                && row.require_signed == Some(true)
                && row.status == super::upstream_catalog::DiscoveryStatus::ListedOnly
        })
        .ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        entry
            .releases
            .iter()
            .filter(|release| release.release_ref == input.release_ref)
            .count()
            == 1,
        Refusal::ReleaseNotFound
    );
    let mut same_version = entry.releases.iter().filter(|release| {
        !release.prerelease
            && release
                .artifact
                .as_ref()
                .is_some_and(|artifact| artifact.version == input.version)
    });
    let release = same_version.next().ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        same_version.next().is_none(),
        Refusal::VersionEvidenceConflict
    );
    let asset = release.artifact.as_ref().ok_or(Refusal::ReleaseNotFound)?;
    anyhow::ensure!(
        release.official_task_delivery
            && release.release_ref == input.release_ref
            && asset.target == "task-script"
            && asset.sha256 == input.archive_sha256
            && asset.size > 0
            && asset.size <= Category::ScheduledTask.max_bytes(),
        Refusal::ReleaseNotFound
    );
    if let Some(installed) = book
        .installs
        .get(&input.plugin_id)
        .and_then(|record| record.versions.get(&input.version))
    {
        anyhow::ensure!(
            installed.archive_sha256 == asset.sha256 && installed.archive_bytes == asset.size,
            Refusal::VersionEvidenceConflict
        );
    }
    let key = super::preview_key(source_id, &input.plugin_id, &input.version);
    if let Some(past) = book.previews.get(&key) {
        anyhow::ensure!(
            past.declared_sha256 == asset.sha256 && past.declared_bytes == asset.size,
            Refusal::VersionEvidenceConflict
        );
    }
    let url = exact_delivery_url(&entry.id, &release.release_ref, &asset.version)
        .ok_or(Refusal::ReleaseNotFound)?;
    Ok(OfficialTaskTarget {
        package: PackageTarget {
            source_id: source_id.to_owned(),
            source_revision: source.revision,
            snapshot_revision: snapshot.revision,
            catalog_sha256: snapshot.catalog_sha256.clone(),
            trusted_keys: source.trusted_keys.clone(),
            plugin_id: entry.id.clone(),
            version: asset.version.clone(),
            category: Category::ScheduledTask,
            kind: PackageKind::ScheduledTask,
            asset_url: url,
            declared_bytes: asset.size,
            declared_sha256: asset.sha256.clone(),
            declared_module_sha256: None,
            declared_signature: DeclaredSignature::absent(),
            signature_format: SourceSignatureFormat::A2aTaskV1,
            feed_candidate: false,
        },
        selected: input,
    })
}

impl Registry<'_> {
    pub(crate) fn prepare_official_task(
        &self,
        source_id: &str,
        input: VerifyOfficialTaskInput,
    ) -> anyhow::Result<OfficialTaskTarget> {
        let book = self.load_book()?.ok_or(Refusal::NotFound)?;
        target(&book, source_id, input)
    }

    pub(crate) fn verify_official_task_read_only(
        &self,
        incoming: OfficialTaskTarget,
        archive: &[u8],
    ) -> anyhow::Result<OfficialTaskEvidence> {
        // Do not use record_verify: that creates an approval token and admits
        // bytes to the content store. This path only returns detached evidence.
        let preview = verify_package_bytes(&incoming.package, archive)?.preview;
        // Read the published source, snapshot and conflict fences again after
        // fetching/verifying. A concurrently changed epoch cannot obtain proof.
        let current = self.prepare_official_task(&incoming.package.source_id, incoming.selected)?;
        let release_ref = current.selected.release_ref;
        let current = current.package;
        anyhow::ensure!(
            current.asset_url == incoming.package.asset_url
                && current.declared_bytes == incoming.package.declared_bytes
                && current.declared_sha256 == incoming.package.declared_sha256,
            Refusal::Conflict
        );
        let matched = preview.digest_state == DigestState::Matched
            && preview.signature_state == SignatureState::Verified
            && preview.verification_state == VerificationState::Verified;
        // These digests are evidence only after the publisher authenticates the
        // exact script bytes, and are never called matched_catalog.
        Ok(OfficialTaskEvidence {
            source_id: preview.source_id,
            source_revision: preview.source_revision,
            snapshot_revision: preview.snapshot_revision,
            catalog_sha256: preview.catalog_sha256,
            plugin_id: preview.plugin_id,
            version: preview.version,
            release_ref,
            declared_archive_sha256: current.declared_sha256,
            declared_archive_bytes: current.declared_bytes,
            archive_sha256: preview.archive_sha256,
            archive_bytes: preview.archive_bytes,
            module_sha256: preview.module_sha256.filter(|_| matched),
            module_bytes: preview.module_bytes.filter(|_| matched),
            module_binding: matched.then_some("matched_publisher_signature"),
            verification_state: preview.verification_state,
            signature_state: preview.signature_state,
            signature_detail: preview.signature_detail,
            permissions_digest: preview.permissions_digest.filter(|_| matched),
        })
    }
}

pub(crate) async fn download_catalog() -> Result<DirectCatalog, FetchError> {
    fetch(CATALOG_HOST, CATALOG_URL, super::MAX_CATALOG_BYTES, None)
        .await
        .map(DirectCatalog)
}

impl OfficialTaskTarget {
    pub(crate) async fn download(&self) -> Result<Vec<u8>, FetchError> {
        let expected = self.package.declared_bytes;
        let limit = self.package.max_download_bytes();
        if expected == 0 || expected > limit as u64 {
            return Err(FetchError::Size);
        }
        #[cfg(all(test, target_os = "linux"))]
        if let Some(result) = browser_fixture::download(&self.selected, expected) {
            return result;
        }
        fetch(
            ARTIFACT_HOST,
            &self.package.asset_url,
            expected as usize,
            Some(expected),
        )
        .await
    }
}

fn vetted_addresses(
    addrs: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, FetchError> {
    let mut out = BTreeSet::new();
    for addr in addrs {
        let ip = addr.ip();
        let globally_routed = match ip {
            std::net::IpAddr::V4(v4) => {
                let [a, b, _, _] = v4.octets();
                a > 0 && a < 224 && !(a == 198 && (b == 18 || b == 19))
            }
            std::net::IpAddr::V6(v6) => {
                let seg = v6.segments();
                seg[0] & 0xe000 == 0x2000 && !(seg[0] == 0x2001 && seg[1] == 0x0db8)
            }
        };
        if addr.port() != 443 || !globally_routed || crate::net_guard::is_forbidden_ip(ip) {
            return Err(FetchError::Address);
        }
        out.insert(addr);
        if out.len() > MAX_RESOLVED_ADDRESSES {
            return Err(FetchError::Address);
        }
    }
    if out.is_empty() {
        return Err(FetchError::Address);
    }
    Ok(out.into_iter().collect())
}

fn validate_response(
    status: StatusCode,
    headers: &header::HeaderMap,
    content_length: Option<u64>,
    limit: usize,
    exact: Option<u64>,
) -> Result<(), FetchError> {
    if status != StatusCode::OK
        || headers.contains_key(header::CONTENT_RANGE)
        || headers
            .get_all(header::CONTENT_ENCODING)
            .iter()
            .any(|value| value.as_bytes() != b"identity")
    {
        return Err(FetchError::RejectedResponse);
    }
    if content_length.is_some_and(|bytes| {
        bytes > limit as u64 || exact.is_some_and(|expected| expected != bytes)
    }) {
        return Err(FetchError::Size);
    }
    Ok(())
}

async fn fetch(
    host: &'static str,
    url: &str,
    limit: usize,
    exact: Option<u64>,
) -> Result<Vec<u8>, FetchError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| FetchError::Address)?;
    if parsed.as_str() != url
        || parsed.scheme() != "https"
        || parsed.host_str() != Some(host)
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(FetchError::Address);
    }
    tokio::time::timeout(REQUEST_TIMEOUT, async {
        let addresses = vetted_addresses(
            tokio::net::lookup_host((host, 443))
                .await
                .map_err(|_| FetchError::Address)?,
        )?;
        // Same checked addresses are given directly to reqwest; the URI still
        // carries the official DNS host for independent TLS verification.
        let client = reqwest::Client::builder()
            .resolve_to_addrs(host, &addresses)
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .user_agent("AIGX-OfficialTask/1.0")
            .build()
            .map_err(|_| FetchError::Transport)?;
        let mut response = client
            .get(parsed)
            .header(header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|_| FetchError::Transport)?;
        if !response
            .remote_addr()
            .is_some_and(|addr| addresses.contains(&addr))
        {
            return Err(FetchError::Address);
        }
        validate_response(
            response.status(),
            response.headers(),
            response.content_length(),
            limit,
            exact,
        )?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| FetchError::Transport)? {
            if chunk.len() > limit.saturating_sub(bytes.len()) {
                return Err(FetchError::Size);
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() || exact.is_some_and(|expected| bytes.len() as u64 != expected) {
            return Err(FetchError::Size);
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| FetchError::Timeout)?
}

mod staging;
#[cfg(target_os = "linux")]
pub(crate) use staging::private_install_offline;
pub(crate) use staging::{
    manual_custody_snapshot, ApproveOfficialTaskInput, CustodyApprovalRefusal, CustodyReceiptInput,
    CustodyRevocationRefusal, PrivateInstallInput, PrivateInstallRefusal, RevokeOfficialTaskInput,
    StageRefusal,
};

#[cfg(test)]
mod tests;

#[cfg(all(test, target_os = "linux"))]
pub(crate) mod browser_fixture {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::sync::OnceLock;

    const ID: &str = "synthetic-browser-custody";
    const VERSION: &str = "1.2.3";
    const TAG: &str = "v1.2.3";
    static FIXTURE: OnceLock<(String, Vec<u8>)> = OnceLock::new();

    pub(crate) fn seed(registry: &Registry<'_>) {
        use super::tests::*;
        let configured = source(registry, Some(SourceSignatureFormat::A2aTaskV1));
        let archive = zip(ID, VERSION);
        let raw = feed(ID, 900, &[release(ID, TAG, VERSION, &archive)]);
        let published = refresh(registry, configured.revision, raw);
        let digest = published.snapshot.as_ref().unwrap().catalog_sha256.clone();
        assert!(FIXTURE.set((digest, archive)).is_ok());
    }

    pub(super) fn download(
        input: &VerifyOfficialTaskInput,
        sizes: u64,
    ) -> Option<Result<Vec<u8>, FetchError>> {
        let (catalog, bytes) = FIXTURE.get()?;
        Some(
            if input.plugin_id == ID
                && input.version == VERSION
                && input.release_ref == TAG
                && input.expected_catalog_sha256 == *catalog
                && sizes == bytes.len() as u64
                && input.archive_sha256 == hex::encode(Sha256::digest(bytes))
            {
                Ok(bytes.clone())
            } else {
                Err(FetchError::Address)
            },
        )
    }
}
