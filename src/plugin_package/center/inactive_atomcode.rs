//! Inactive runner assembly for one approved, independently pinned original.
//! Deliberately not wired to an HTTP handler or the global runner registry.

use std::{io::Read, sync::Arc};

use super::{
    approval_valid, permission_digest, permission_set, Category, Finding, PackageKind, PluginState,
    Refusal, Registry,
};
use crate::{
    plugin_package::{self, Layout, MAX_WASM_BYTES, TARGET},
    plugin_runtime::{
        install_approved_runner, policy::PermissionPolicy, registry::RunnerRegistry,
        ApprovedRunnerInstall, ArtifactSource, DenyHost, InstalledRunner, PluginFamily,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) const PLUGIN: &str = "agent2api-wasm-atomcode";
pub(super) const VERSION: &str = "0.1.0-beta.2";

// Agent2Providers release v3.5.0-beta.2; also pinned by the compatibility
// matrix. These are byte-identity pins, not a publisher signature or approval.
pub(super) const ORIGINAL: Pins<'static> = Pins {
    archive: "3a507e30bc32df58335e904c961f57f08203fe48dd159f363b70b4ced781c3ce",
    module: "69079d0b482cf43c3e5ec875edcfbd708d6397cd9e455c1276e3919335a26df1",
};

pub(super) struct Pins<'a> {
    pub(super) archive: &'a str,
    pub(super) module: &'a str,
}

impl Registry<'_> {
    /// Assemble the pinned package into a private, inactive registry. Only
    /// immutable evidence leaves this operation; the registry is dropped,
    /// so a caller receives no worker, host authority or routing capability.
    pub(crate) fn verify_inactive_atomcode_assembly(
        &self,
        expected_revision: u64,
        archive: Vec<u8>,
    ) -> anyhow::Result<InstalledRunner> {
        self.assemble_atomcode(
            &RunnerRegistry::new(),
            expected_revision,
            archive,
            &ORIGINAL,
        )
    }

    pub(super) fn assemble_atomcode(
        &self,
        runners: &RunnerRegistry,
        expected_revision: u64,
        archive: Vec<u8>,
        pins: &Pins<'_>,
    ) -> anyhow::Result<InstalledRunner> {
        let book = self.load_book()?.ok_or(Refusal::NotFound)?;
        let current = book.installs.get(PLUGIN).ok_or(Refusal::NotFound)?;
        anyhow::ensure!(current.revision == expected_revision, Refusal::Conflict);
        anyhow::ensure!(
            matches!(current.state, PluginState::Approved | PluginState::Disabled),
            Refusal::InvalidState
        );
        let version = current
            .versions
            .get(VERSION)
            .ok_or(Refusal::ReleaseNotFound)?;
        approval_valid(version)?;
        anyhow::ensure!(
            version.category == Category::Agent
                && version.archive_sha256 == pins.archive
                && version.module_sha256 == pins.module,
            Refusal::ApprovalStale
        );
        let kind = PackageKind::ProviderWasm;
        anyhow::ensure!(archive.len() <= kind.max_bytes(), Refusal::PackageTooLarge);
        let digest: [u8; 32] = Sha256::digest(&archive).into();
        anyhow::ensure!(
            archive.len() as u64 == version.archive_bytes && hex::encode(digest) == pins.archive,
            Refusal::NotInstallable
        );

        let inspection = plugin_package::inspect(&archive, Some(digest), kind)
            .ok_or(Refusal::PackageTooLarge)?;
        anyhow::ensure!(
            matches!(inspection.layout, Layout::Recognized) && inspection.findings.is_empty(),
            Refusal::NotInstallable
        );
        let pack = inspection.pack.as_ref().ok_or(Refusal::NotInstallable)?;
        anyhow::ensure!(
            pack.id == PLUGIN
                && pack.version == VERSION
                && matches!(pack.provider_category.as_deref(), None | Some("agent")),
            Refusal::NotInstallable
        );
        anyhow::ensure!(
            permission_digest(&permission_set(kind, &inspection)?)? == version.permissions_digest,
            Refusal::ApprovalStale
        );

        let (module, policy) = {
            let mut zip = plugin_package::open_checked_archive(&archive, kind.max_declared_bytes())
                .map_err(|_| Refusal::NotInstallable)?;
            let pack_json: Value = plugin_package::read_manifest(
                &mut zip,
                "pack.json",
                Finding::MissingPack,
                Finding::InvalidPack,
            )
            .map_err(|_| Refusal::NotInstallable)?;
            let wasm_json: Value = plugin_package::read_manifest(
                &mut zip,
                "wasm.json",
                Finding::MissingPermissions,
                Finding::InvalidPermissions,
            )
            .map_err(|_| Refusal::NotInstallable)?;
            let policy = PermissionPolicy::provider_from_manifests(&pack_json, &wasm_json)
                .map_err(|_| Refusal::NotInstallable)?;
            let path = pack.entry.get(TARGET).ok_or(Refusal::NotInstallable)?;
            let entry = zip.by_name(path).map_err(|_| Refusal::NotInstallable)?;
            let size = entry.size();
            anyhow::ensure!(
                !entry.is_dir()
                    && size == version.module_bytes
                    && (8..=MAX_WASM_BYTES).contains(&size),
                Refusal::NotInstallable
            );
            let mut module = Vec::with_capacity(size as usize);
            entry
                .take(size + 1)
                .read_to_end(&mut module)
                .map_err(|_| Refusal::NotInstallable)?;
            anyhow::ensure!(
                module.len() as u64 == size && hex::encode(Sha256::digest(&module)) == pins.module,
                Refusal::NotInstallable
            );
            (module, policy)
        };

        // This can be called during slow archive inspection; never emit
        // successful evidence for a different book or a changed revision.
        let latest = self.load_book()?.ok_or(Refusal::Conflict)?;
        anyhow::ensure!(
            latest.instance_id == book.instance_id
                && latest
                    .installs
                    .get(PLUGIN)
                    .is_some_and(|current| current.revision == expected_revision),
            Refusal::Conflict
        );

        Ok(install_approved_runner(
            runners,
            ApprovedRunnerInstall {
                plugin_id: PLUGIN.to_owned(),
                version: VERSION.to_owned(),
                generation: expected_revision,
                family: PluginFamily::AgentWasm,
                archive_sha256: pins.archive.to_owned(),
                module_sha256: pins.module.to_owned(),
                policy,
                archive: ArtifactSource::Bytes(archive),
                module: ArtifactSource::Bytes(module),
                bridge: Arc::new(DenyHost),
            },
            false,
        )?)
    }
}
