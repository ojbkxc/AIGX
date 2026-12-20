//! Startup and lifecycle assembly of approved plugin-center installs into the
//! pinned runner registry.
//!
//! Only enabled installs with an approved, installed active version are
//! assembled. The exact persisted archive/module bytes are re-read from the
//! content-addressed artifact store, their digests are re-verified, and the
//! runtime permission policy is rebuilt from the approved manifests (or the
//! QuickJS task header) through `PermissionPolicy`/`TaskSpec` validation.
//! Per-plugin failures never panic startup; callers log them and the API
//! surface reports truthful runner attachment state.
use std::{collections::BTreeMap, path::Path, sync::Arc};

use anyhow::{anyhow, ensure, Context, Result};
use serde_json::Value;

use super::artifacts::{module_limit, ArtifactStore};
use super::center::{
    check_approval, permission_digest, Category, InstallRecord, PluginState, Registry,
    VersionRecord,
};
use super::provider_accounts::ProviderAccountBook;
use super::{read_json_entry, PackageKind};
use crate::plugin_runtime::assembly::{
    activate_runner, install_approved_provider_runner, install_approved_provider_runner_global,
    install_approved_runner, install_approved_runner_global, uninstall_runner,
};
use crate::plugin_runtime::policy::RootEnvironment;
use crate::plugin_runtime::task::TaskSpec;
use crate::plugin_runtime::{
    global_registry, CollectorHost, DenyHost, HostBridge, PermissionPolicy, PluginFamily,
    RunnerDescriptor, RunnerRegistry, RunnerState, TaskHost,
};
use crate::storage::FileStore;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RunnerStatus {
    pub(crate) attached: bool,
    pub(crate) runtime_authorized: bool,
}

impl RunnerStatus {
    fn from_descriptors(descriptors: &[crate::plugin_runtime::RunnerDescriptor]) -> Self {
        Self {
            attached: !descriptors.is_empty(),
            runtime_authorized: descriptors
                .iter()
                .any(|descriptor| descriptor.state == RunnerState::Ready),
        }
    }
}

pub(crate) fn runner_status(registry: &RunnerRegistry, plugin_id: &str) -> RunnerStatus {
    RunnerStatus::from_descriptors(&registry.versions(plugin_id))
}

pub(crate) fn global_runner_status() -> RunnerStatus {
    RunnerStatus::from_descriptors(&global_registry().status())
}

pub(crate) fn runner_ready_for_version(
    registry: &RunnerRegistry,
    plugin_id: &str,
    version: &str,
) -> bool {
    registry.versions(plugin_id).iter().any(|descriptor| {
        descriptor.version.as_str() == version && descriptor.state == RunnerState::Ready
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunnerSyncOutcome {
    Installed,
    AlreadyInstalled,
    Disabled,
    Uninstalled,
    NotEnabled,
}

fn load_installs(store: &Arc<FileStore>, data_dir: &Path) -> Result<Vec<InstallRecord>> {
    Registry::with_artifacts(store.as_ref(), data_dir)?.list_installs()
}

fn approved_policy_from_archive(
    record: &InstallRecord,
    version: &VersionRecord,
    archive: &[u8],
    kind: PackageKind,
    family: PluginFamily,
    module: &[u8],
) -> Result<(PermissionPolicy, Arc<dyn HostBridge>)> {
    match version.category {
        Category::Agent | Category::Web => {
            let pack = read_json_entry(archive, kind, "pack.json")
                .ok_or_else(|| anyhow!("approved archive is missing pack.json"))?;
            let wasm = read_json_entry(archive, kind, "wasm.json")
                .ok_or_else(|| anyhow!("approved archive is missing wasm.json"))?;
            ensure!(
                pack.get("id").and_then(Value::as_str) == Some(record.plugin_id.as_str())
                    && pack.get("version").and_then(Value::as_str)
                        == Some(version.version.as_str()),
                "provider pack identity does not match the approved record"
            );
            let policy = PermissionPolicy::provider_from_manifests(&pack, &wasm)
                .map_err(|error| anyhow!("invalid provider permission policy: {}", error.0))?;
            ensure!(
                policy.family == family,
                "provider permission policy family does not match the approved category"
            );
            // The account-resolving provider bridge is installed by
            // `install_approved_provider_runner`; this placeholder is replaced.
            let bridge: Arc<dyn HostBridge> = Arc::new(DenyHost);
            Ok((policy, bridge))
        }
        Category::LocalCollector => {
            let pack = read_json_entry(archive, kind, "pack.json")
                .ok_or_else(|| anyhow!("approved archive is missing pack.json"))?;
            let wasm = read_json_entry(archive, kind, "wasm.json")
                .ok_or_else(|| anyhow!("approved archive is missing wasm.json"))?;
            ensure!(
                pack.get("id").and_then(Value::as_str) == Some(record.plugin_id.as_str())
                    && pack.get("version").and_then(Value::as_str)
                        == Some(version.version.as_str()),
                "collector pack identity does not match the approved record"
            );
            let policy = PermissionPolicy::collector_from_manifests(&pack, &wasm)
                .map_err(|error| anyhow!("invalid collector permission policy: {}", error.0))?;
            ensure!(
                policy.family == PluginFamily::LocalCollector,
                "collector permission policy family mismatch"
            );
            let host = CollectorHost::new(
                Arc::new(policy.clone()),
                &RootEnvironment::from_process(),
                &[],
            )
            .map_err(|error| anyhow!("collector host bridge unavailable: {error}"))?;
            let bridge: Arc<dyn HostBridge> = Arc::new(host);
            Ok((policy, bridge))
        }
        Category::ScheduledTask => {
            let script = std::str::from_utf8(module)
                .map_err(|_| anyhow!("task script is not valid UTF-8"))?;
            let spec = TaskSpec::parse(script)
                .map_err(|failure| anyhow!("task script header invalid: {}", failure.message))?;
            ensure!(
                spec.id == record.plugin_id && spec.version == version.version,
                "task header identity does not match the approved record"
            );
            let policy = spec.policy;
            ensure!(
                policy.family == PluginFamily::QuickJsTask,
                "task permission policy family mismatch"
            );
            let bridge: Arc<dyn HostBridge> =
                Arc::new(TaskHost::new(Arc::new(policy.clone()), BTreeMap::new()));
            Ok((policy, bridge))
        }
    }
}

fn build_install(
    record: &InstallRecord,
    version: &VersionRecord,
    artifacts: &ArtifactStore,
) -> Result<crate::plugin_runtime::ApprovedRunnerInstall> {
    ensure!(
        !record.plugin_id.is_empty(),
        "approved plugin id is invalid"
    );
    let (kind, family) = match version.category {
        Category::Agent => (PackageKind::ProviderWasm, PluginFamily::AgentWasm),
        Category::Web => (PackageKind::ProviderWasm, PluginFamily::WebWasm),
        Category::ScheduledTask => (PackageKind::ScheduledTask, PluginFamily::QuickJsTask),
        Category::LocalCollector => (PackageKind::LocalCollector, PluginFamily::LocalCollector),
    };
    ensure!(
        version.package_kind == version.category.package_kind_name(),
        "approved package kind does not match the approved category"
    );
    let permissions_digest = permission_digest(&version.permissions)
        .map_err(|_| anyhow!("approved permissions digest is unavailable"))?;
    ensure!(
        permissions_digest == version.permissions_digest
            && permissions_digest == version.approval.permissions_digest,
        "approved permissions digest does not match the approved record"
    );
    let archive = artifacts
        .read_archive(&version.archive_sha256, kind)
        .map_err(|error| anyhow!("approved package archive unavailable: {error}"))?;
    ensure!(
        archive.len() as u64 == version.archive_bytes,
        "approved package archive size mismatch"
    );
    let module = artifacts
        .read_module(&version.module_sha256, kind)
        .map_err(|error| anyhow!("approved module artifact unavailable: {error}"))?;
    ensure!(
        module.len() as u64 == version.module_bytes,
        "approved module artifact size mismatch"
    );
    ensure!(
        module.len() <= module_limit(kind),
        "approved module exceeds the family size limit"
    );
    let (policy, bridge) =
        approved_policy_from_archive(record, version, &archive, kind, family, &module)?;
    Ok(crate::plugin_runtime::ApprovedRunnerInstall {
        plugin_id: record.plugin_id.clone(),
        version: version.version.clone(),
        generation: record.revision,
        family,
        archive_sha256: version.archive_sha256.clone(),
        module_sha256: version.module_sha256.clone(),
        policy,
        archive: crate::plugin_runtime::ArtifactSource::Bytes(archive),
        module: crate::plugin_runtime::ArtifactSource::Bytes(module),
        bridge,
    })
}

/// A failed sync must never leave a runner for another version authorized.
///
/// When activation or installation for the persisted active version fails
/// while the registry still holds a descriptor for a different version, new
/// acquisitions are disabled so `runner_attached`/`runtime_authorized` and
/// route/login/check-in dispatch all fail closed until a later sync succeeds.
/// Same-version descriptors are left untouched: they still pin the approved
/// active version bytes and only their generation is stale.
fn disable_stale_versions(
    registry: &RunnerRegistry,
    plugin_id: &str,
    target_version: &str,
    existing: &[RunnerDescriptor],
) {
    if !existing
        .iter()
        .any(|descriptor| descriptor.version.as_str() != target_version)
    {
        return;
    }
    match registry.disable(plugin_id) {
        Ok(()) => {}
        Err(failure) if failure.code == "not_found" => {}
        Err(failure) => tracing::warn!(
            plugin_id = %plugin_id,
            "failed to disable stale plugin runner after sync failure: {}",
            failure.message
        ),
    }
}

fn sync_enabled(
    registry: &RunnerRegistry,
    record: &InstallRecord,
    store: &Arc<FileStore>,
    data_dir: &Path,
    use_global: bool,
) -> Result<RunnerSyncOutcome> {
    ensure!(
        record.state == PluginState::Enabled,
        "plugin install is not enabled"
    );
    let generation = record.revision;
    ensure!(generation > 0, "plugin install revision must be positive");
    let active_version = record
        .active_version
        .as_deref()
        .ok_or_else(|| anyhow!("enabled plugin has no active version"))?;
    let version = record
        .versions
        .get(active_version)
        .ok_or_else(|| anyhow!("enabled plugin active version record is missing"))?;
    ensure!(
        version.installed,
        "enabled plugin active version is not installed"
    );
    check_approval(version).context("plugin approval evidence is stale")?;

    let existing = registry.versions(&record.plugin_id);
    if existing.iter().any(|descriptor| {
        descriptor.generation == generation
            && descriptor.version.as_str() != version.version.as_str()
    }) {
        disable_stale_versions(registry, &record.plugin_id, &version.version, &existing);
        return Err(anyhow!(
            "runner generation {generation} is already used by another version"
        ));
    }
    let already_installed = existing.iter().any(|descriptor| {
        descriptor.version.as_str() == version.version.as_str()
            && descriptor.generation == generation
    });
    if already_installed {
        if let Err(failure) =
            activate_runner(registry, &record.plugin_id, &version.version, generation)
        {
            disable_stale_versions(registry, &record.plugin_id, &version.version, &existing);
            return Err(anyhow!("runner activation failed: {}", failure.message));
        }
    } else {
        let artifacts = ArtifactStore::new(data_dir);
        let install = match build_install(record, version, &artifacts) {
            Ok(install) => install,
            Err(error) => {
                disable_stale_versions(registry, &record.plugin_id, &version.version, &existing);
                return Err(error);
            }
        };
        let family = install.family;
        let result = if family.is_wasm_provider() {
            let book = Arc::new(ProviderAccountBook::new(
                store.clone(),
                data_dir.to_path_buf(),
            ));
            if use_global {
                install_approved_provider_runner_global(install, book, true)
            } else {
                install_approved_provider_runner(registry, install, book, true)
            }
        } else if use_global {
            install_approved_runner_global(install, true)
        } else {
            install_approved_runner(registry, install, true)
        };
        if let Err(failure) = result {
            disable_stale_versions(registry, &record.plugin_id, &version.version, &existing);
            return Err(anyhow!(
                "runner install failed: {}: {}",
                failure.code,
                failure.message
            ));
        }
    }
    // Installing while the entry was disabled leaves the slot `Disabled`;
    // enabling after activation restores `Ready` without fabricating state.
    registry
        .enable(&record.plugin_id)
        .map_err(|failure| anyhow!("runner enable failed: {}", failure.message))?;
    Ok(if already_installed {
        RunnerSyncOutcome::AlreadyInstalled
    } else {
        RunnerSyncOutcome::Installed
    })
}

fn sync_record(
    registry: &RunnerRegistry,
    plugin_id: &str,
    record: Option<&InstallRecord>,
    store: &Arc<FileStore>,
    data_dir: &Path,
    use_global: bool,
) -> Result<RunnerSyncOutcome> {
    let Some(record) = record else {
        uninstall_runner(registry, plugin_id)
            .map_err(|failure| anyhow!("runner uninstall failed: {}", failure.message))?;
        return Ok(RunnerSyncOutcome::Uninstalled);
    };
    ensure!(
        record.plugin_id == plugin_id,
        "plugin install record does not match the requested plugin"
    );
    match record.state {
        PluginState::Enabled => sync_enabled(registry, record, store, data_dir, use_global),
        PluginState::Disabled => match registry.disable(plugin_id) {
            Ok(()) => Ok(RunnerSyncOutcome::Disabled),
            Err(failure) if failure.code == "not_found" => Ok(RunnerSyncOutcome::Disabled),
            Err(failure) => Err(anyhow!("runner disable failed: {}", failure.message)),
        },
        PluginState::Uninstalled => {
            uninstall_runner(registry, plugin_id)
                .map_err(|failure| anyhow!("runner uninstall failed: {}", failure.message))?;
            Ok(RunnerSyncOutcome::Uninstalled)
        }
        // An approved (not enabled) install has no active version; any runner
        // still attached for it must not remain authorized.
        PluginState::Approved => {
            match registry.disable(plugin_id) {
                Ok(()) => {}
                Err(failure) if failure.code == "not_found" => {}
                Err(failure) => {
                    return Err(anyhow!("runner disable failed: {}", failure.message));
                }
            }
            Ok(RunnerSyncOutcome::NotEnabled)
        }
    }
}

/// Assemble every enabled install from the local plugin-center book into the
/// process-wide runner registry. Per-plugin failures are logged and skipped so
/// startup never panics or blocks on a broken artifact; an unreadable book is
/// returned as an error for the caller to log.
pub(crate) fn install_enabled_installs(store: &Arc<FileStore>, data_dir: &Path) -> Result<()> {
    let installs = load_installs(store, data_dir)?;
    for record in installs
        .into_iter()
        .filter(|record| record.state == PluginState::Enabled)
    {
        if let Err(error) = sync_enabled(global_registry(), &record, store, data_dir, true) {
            tracing::warn!(
                plugin_id = %record.plugin_id,
                revision = record.revision,
                "plugin runner startup synchronization failed: {error}"
            );
        }
    }
    Ok(())
}

/// Registry-injected variant used by lifecycle tests.
#[allow(dead_code)]
pub(crate) fn install_enabled_installs_with_registry(
    registry: &RunnerRegistry,
    store: &Arc<FileStore>,
    data_dir: &Path,
) -> Result<()> {
    let installs = load_installs(store, data_dir)?;
    for record in installs
        .into_iter()
        .filter(|record| record.state == PluginState::Enabled)
    {
        if let Err(error) = sync_enabled(registry, &record, store, data_dir, false) {
            tracing::warn!(
                plugin_id = %record.plugin_id,
                revision = record.revision,
                "plugin runner synchronization failed: {error}"
            );
        }
    }
    Ok(())
}

/// Synchronize one plugin's runner state into the process-wide registry after
/// a successful lifecycle mutation. Errors are returned to the caller instead
/// of fabricating attachment/authorization state.
pub(crate) fn sync_plugin_global(
    store: &Arc<FileStore>,
    data_dir: &Path,
    plugin_id: &str,
) -> Result<RunnerSyncOutcome> {
    let installs = load_installs(store, data_dir)?;
    let record = installs
        .into_iter()
        .find(|record| record.plugin_id == plugin_id);
    sync_record(
        global_registry(),
        plugin_id,
        record.as_ref(),
        store,
        data_dir,
        true,
    )
}

/// Registry-injected single-plugin synchronization used by tests.
#[allow(dead_code)]
pub(crate) fn sync_plugin_with_registry(
    registry: &RunnerRegistry,
    store: &Arc<FileStore>,
    data_dir: &Path,
    plugin_id: &str,
) -> Result<RunnerSyncOutcome> {
    let installs = load_installs(store, data_dir)?;
    let record = installs
        .into_iter()
        .find(|record| record.plugin_id == plugin_id);
    sync_record(registry, plugin_id, record.as_ref(), store, data_dir, false)
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use ring::signature::KeyPair as _;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;
    use crate::plugin_package::center::{
        ApproveInput, ModuleDigestState, PreviewRecord, RefreshInput, Refusal, SignatureState,
        SourceInput, VerificationState, VerifyInput,
    };

    const MODULE: &[u8] = b"\0asm\x01\0\0\0";
    const SOURCE_URL: &str = "https://plugins.example.test/catalog.json";
    const ASSET_URL: &str = "https://plugins.example.test/package.zip";
    const SEED: [u8; 32] = [11_u8; 32];

    fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, contents) in entries {
            archive
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(contents).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    fn provider_zip(id: &str, version: &str) -> Vec<u8> {
        let pack = serde_json::to_vec(&json!({
            "id": id,
            "version": version,
            "protocol": 1,
            "providers": [{"id": "fixture"}],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }))
        .unwrap();
        zip(&[
            ("pack.json", pack.as_slice()),
            (
                "wasm.json",
                br#"{"abi":1,"requires":["clock.v1"],"origins":[]}"#,
            ),
            ("fixture.wasm", MODULE),
        ])
    }

    fn task_script(id: &str, version: &str) -> String {
        format!(
            "/* @agent2api-task-plugin\n{}\n*/\nexport async function onSchedule(ctx) {{ return 1; }}\n",
            json!({
                "id": id,
                "name": "Fixture Task",
                "version": version,
                "defaultTimeout": 15,
                "permissions": {"domains": ["example.test"], "notify": false, "captcha": false}
            })
        )
    }

    fn task_zip(id: &str, version: &str) -> Vec<u8> {
        let script = task_script(id, version);
        zip(&[("script.js", script.as_bytes())])
    }

    fn original_shape_zip(id: &str, provider: &str, version: &str) -> Vec<u8> {
        original_shape_zip_with(
            id,
            provider,
            version,
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "accounts.identity.v1",
                "clock.v1",
                "random.v1",
                "locks.v1",
                "state.v1",
                "catalog.v1",
                "chat.stream.v1",
                "protocol.convert.v1",
                "errors.v1",
                "tasks.v1",
                "login.forms.v1",
                "login.interaction.v1",
                "native.helpers.v1",
                "desktop.credentials.v1",
                "images.v1",
                "resources.v1",
                "resources.fetch-public.v1",
            ],
            &[
                "https://www.workbuddy.cn",
                "https://copilot.tencent.com",
                "https://www.codebuddy.cn",
            ],
            &[format!("desktop.credentials.{provider}.v1")],
        )
    }

    fn original_shape_zip_with(
        id: &str,
        provider: &str,
        version: &str,
        requires: &[&str],
        origins: &[&str],
        helpers: &[String],
    ) -> Vec<u8> {
        let pack = serde_json::to_vec(&json!({
            "id": id,
            "name": "Fixture Original",
            "description": "Agent2Providers-shaped package fixture",
            "version": version,
            "protocol": 1,
            "providers": [{
                "id": provider,
                "label": "Fixture Provider",
                "order": 15,
                "default_enabled": true
            }],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"},
            "icons": {"32": "assets/logo.png"},
            "homepage": "https://github.com/ProvidersPlugin/Agent2Providers",
            "signature": {
                "algorithm": "ed25519",
                "keyId": "official-2026",
                "value": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
                "target": "wasm32-unknown-unknown"
            }
        }))
        .unwrap();
        let wasm = serde_json::to_vec(&json!({
            "abi": 1,
            "verified": false,
            "requires": requires,
            "origins": origins,
            "helpers": helpers,
            "memory_mib": 64,
            "concurrency": 8
        }))
        .unwrap();
        zip(&[
            ("pack.json", pack.as_slice()),
            ("wasm.json", wasm.as_slice()),
            ("fixture.wasm", MODULE),
            ("assets/logo.png", b"\x89PNG\r\n\x1a\n"),
            ("licenses/MIT.txt", b"MIT License\n"),
        ])
    }

    fn release(version: &str, archive: &[u8], target: &str) -> serde_json::Value {
        json!({
            "version": version,
            "asset": {
                "url": ASSET_URL,
                "size": archive.len(),
                "target": target,
                "sha256": hex::encode(Sha256::digest(archive)),
            }
        })
    }

    fn catalog(plugins: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"schemaVersion": 2, "plugins": plugins})).unwrap()
    }

    fn signing_key() -> ring::signature::Ed25519KeyPair {
        ring::signature::Ed25519KeyPair::from_seed_unchecked(&SEED).unwrap()
    }

    fn detached_signature(archive: &[u8]) -> (serde_json::Value, serde_json::Value) {
        let key = signing_key();
        let digest: [u8; 32] = Sha256::digest(archive).into();
        let signature = key.sign(&digest);
        (
            json!([{
                "key_id": "official-2026",
                "public_key": hex::encode(key.public_key().as_ref()),
            }]),
            json!({
                "algorithm": "ed25519",
                "key_id": "official-2026",
                "signature": hex::encode(signature.as_ref()),
            }),
        )
    }

    fn signed_release(
        version: &str,
        archive: &[u8],
        signature: serde_json::Value,
    ) -> serde_json::Value {
        json!({
            "version": version,
            "asset": {
                "url": ASSET_URL,
                "size": archive.len(),
                "target": "wasm32-unknown-unknown",
                "sha256": hex::encode(Sha256::digest(archive)),
                "module_sha256": hex::encode(Sha256::digest(MODULE)),
            },
            "signature": signature,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn register_and_verify_with_catalog<'a>(
        store: &'a Arc<FileStore>,
        dir: &Path,
        plugin_id: &str,
        version: &str,
        archive: &[u8],
        category: &str,
        trusted_keys: serde_json::Value,
        release_entry: serde_json::Value,
    ) -> (Registry<'a>, PreviewRecord) {
        let target = if category == "scheduled_task" {
            "task-script"
        } else {
            "wasm32-unknown-unknown"
        };
        let registry = Registry::with_artifacts(store.as_ref(), dir).unwrap();
        let source_input: SourceInput = serde_json::from_value(json!({
            "url": SOURCE_URL,
            "trusted_keys": trusted_keys,
            "expected_revision": 0,
        }))
        .unwrap();
        let source = registry
            .save_source("custom".to_owned(), source_input, "admin-a".to_owned())
            .unwrap();
        let target_refresh = registry
            .prepare_refresh(
                "custom",
                RefreshInput {
                    expected_revision: source.revision,
                },
            )
            .unwrap();
        let release_entry = if release_entry.is_null() {
            release(version, archive, target)
        } else {
            release_entry
        };
        registry
            .record_refresh(
                target_refresh,
                &catalog(json!([{
                    "id": plugin_id,
                    "category": category,
                    "releases": [release_entry]
                }])),
                "admin-a".to_owned(),
            )
            .unwrap();
        let sources = registry.list_sources().unwrap();
        let source = sources
            .into_iter()
            .find(|source| source.id == "custom")
            .unwrap();
        let snapshot = source.snapshot.unwrap();
        let target = registry
            .prepare_verify(
                "custom".to_owned(),
                VerifyInput {
                    plugin_id: plugin_id.to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: source.revision,
                    expected_snapshot_revision: snapshot.revision,
                },
            )
            .unwrap();
        let preview = registry
            .record_verify(target, archive, "admin-a".to_owned())
            .unwrap();
        (registry, preview)
    }

    #[allow(clippy::too_many_arguments)]
    fn register_and_enable_with_catalog(
        store: &Arc<FileStore>,
        dir: &Path,
        plugin_id: &str,
        version: &str,
        archive: &[u8],
        category: &str,
        trusted_keys: serde_json::Value,
        release_entry: serde_json::Value,
    ) -> (PreviewRecord, InstallRecord) {
        let (registry, preview) = register_and_verify_with_catalog(
            store,
            dir,
            plugin_id,
            version,
            archive,
            category,
            trusted_keys,
            release_entry,
        );
        assert!(
            preview.installable(),
            "fixture package should verify: {:?}",
            preview.layout_findings
        );
        let approved = registry
            .approve(
                plugin_id.to_owned(),
                ApproveInput {
                    source_id: "custom".to_owned(),
                    version: version.to_owned(),
                    expected_install_revision: 0,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        let enabled = registry
            .enable(
                plugin_id.to_owned(),
                crate::plugin_package::center::VersionActionInput {
                    version: version.to_owned(),
                    expected_revision: approved.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        (preview, enabled)
    }

    fn register_and_enable(
        store: &Arc<FileStore>,
        dir: &Path,
        plugin_id: &str,
        version: &str,
        archive: &[u8],
        category: &str,
    ) -> InstallRecord {
        register_and_enable_with_catalog(
            store,
            dir,
            plugin_id,
            version,
            archive,
            category,
            json!([]),
            serde_json::Value::Null,
        )
        .1
    }

    #[test]
    fn verify_approve_enable_assembles_provider_runner_with_account_bridge() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = provider_zip("fixture", "1.0.0");
        let install =
            register_and_enable(&store, dir.path(), "fixture", "1.0.0", &archive, "agent");
        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        let descriptors = registry.versions("fixture");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].version.as_str(), "1.0.0");
        assert_eq!(descriptors[0].generation, install.revision);
        assert_eq!(descriptors[0].family, PluginFamily::AgentWasm);
        assert_eq!(descriptors[0].state, RunnerState::Ready);
        assert!(descriptors[0].isolated_process);
        let lease = registry.acquire("fixture").unwrap();
        assert_eq!(lease.version(), "1.0.0");
        assert_eq!(lease.generation(), install.revision);
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(hex::encode(Sha256::digest(&archive)).as_str())
        );
        let status = runner_status(&registry, "fixture");
        assert!(status.attached);
        assert!(status.runtime_authorized);
        assert!(runner_ready_for_version(&registry, "fixture", "1.0.0"));
        drop(lease);
        // Re-running startup sync is idempotent and does not duplicate-install.
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        assert_eq!(registry.versions("fixture").len(), 1);

        // Lifecycle: disable -> disable metadata sync -> runner disabled.
        let center = Registry::with_artifacts(store.as_ref(), dir.path()).unwrap();
        let disabled = center
            .disable(
                "fixture".to_owned(),
                crate::plugin_package::center::RevisionInput {
                    expected_revision: install.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap(),
            RunnerSyncOutcome::Disabled
        );
        let disabled_descriptor = registry.versions("fixture").into_iter().next().unwrap();
        assert_eq!(disabled_descriptor.state, RunnerState::Disabled);
        assert!(!runner_status(&registry, "fixture").runtime_authorized);
        assert!(registry.acquire("fixture").is_err());

        // Re-enable -> new revision/generation -> runner becomes ready again.
        let enabled = center
            .enable(
                "fixture".to_owned(),
                crate::plugin_package::center::VersionActionInput {
                    version: "1.0.0".to_owned(),
                    expected_revision: disabled.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap(),
            RunnerSyncOutcome::Installed
        );
        let descriptors = registry.versions("fixture");
        assert!(descriptors
            .iter()
            .any(|descriptor| descriptor.generation == enabled.revision
                && descriptor.state == RunnerState::Ready));
        let lease = registry.acquire("fixture").unwrap();
        assert_eq!(lease.generation(), enabled.revision);
        drop(lease);

        // Uninstall -> graceful runner removal.
        let uninstalled = center
            .uninstall(
                "fixture".to_owned(),
                crate::plugin_package::center::RevisionInput {
                    expected_revision: enabled.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(uninstalled.state, PluginState::Uninstalled);
        assert_eq!(
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap(),
            RunnerSyncOutcome::Uninstalled
        );
        assert!(!registry.is_installed("fixture"));
        assert!(!runner_status(&registry, "fixture").attached);
    }

    #[test]
    fn scheduled_task_policy_is_rebuilt_from_script_header() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = task_zip("fixture-task", "1.0.0");
        let install = register_and_enable(
            &store,
            dir.path(),
            "fixture-task",
            "1.0.0",
            &archive,
            "scheduled_task",
        );
        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        let descriptors = registry.versions("fixture-task");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].version.as_str(), "1.0.0");
        assert_eq!(descriptors[0].family, PluginFamily::QuickJsTask);
        assert_eq!(descriptors[0].generation, install.revision);
        assert_eq!(descriptors[0].state, RunnerState::Ready);
        let lease = registry.acquire("fixture-task").unwrap();
        assert_eq!(lease.family(), PluginFamily::QuickJsTask);
    }

    #[test]
    fn missing_or_tampered_artifacts_do_not_attach_a_runner() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = provider_zip("fixture", "1.0.0");
        register_and_enable(&store, dir.path(), "fixture", "1.0.0", &archive, "agent");
        let artifacts = ArtifactStore::new(dir.path());
        let archive_digest = hex::encode(Sha256::digest(&archive));
        std::fs::remove_file(
            artifacts
                .root()
                .join("archives")
                .join(format!("{archive_digest}.bin")),
        )
        .unwrap();
        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        assert!(registry.versions("fixture").is_empty());
        let error =
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap_err();
        assert!(error.to_string().contains("archive unavailable"));
    }

    #[test]
    fn original_package_shape_with_embedded_signature_assembles_runner() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = original_shape_zip("agent2api-wasm-workbuddy", "workbuddy", "0.1.0-beta.1");
        let (trusted_keys, signature) = detached_signature(&archive);
        let release = signed_release("0.1.0-beta.1", &archive, signature);
        let (preview, install) = register_and_enable_with_catalog(
            &store,
            dir.path(),
            "agent2api-wasm-workbuddy",
            "0.1.0-beta.1",
            &archive,
            "agent",
            trusted_keys,
            release,
        );
        assert_eq!(preview.signature_state, SignatureState::Verified);
        assert_eq!(preview.signature_detail, "verified");
        assert_eq!(preview.verification_state, VerificationState::Verified);
        assert_eq!(
            preview.module_digest_state,
            ModuleDigestState::MatchedCatalog
        );
        let permissions = serde_json::to_value(preview.permissions.as_ref().unwrap()).unwrap();
        assert_eq!(permissions["memory_mib"], json!(64));
        assert_eq!(permissions["concurrency"], json!(8));
        assert_eq!(
            permissions["helpers"],
            json!(["desktop.credentials.workbuddy.v1"])
        );
        assert_eq!(permissions["additional_fields"], json!(["verified"]));
        assert_eq!(permissions["requires"].as_array().unwrap().len(), 20);
        assert_eq!(permissions["origins"].as_array().unwrap().len(), 3);

        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        let descriptors = registry.versions("agent2api-wasm-workbuddy");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].version.as_str(), "0.1.0-beta.1");
        assert_eq!(descriptors[0].generation, install.revision);
        assert_eq!(descriptors[0].family, PluginFamily::AgentWasm);
        assert_eq!(descriptors[0].state, RunnerState::Ready);
        assert!(descriptors[0].isolated_process);
        let lease = registry.acquire("agent2api-wasm-workbuddy").unwrap();
        assert_eq!(lease.version(), "0.1.0-beta.1");
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(hex::encode(Sha256::digest(&archive)).as_str())
        );
        let status = runner_status(&registry, "agent2api-wasm-workbuddy");
        assert!(status.attached);
        assert!(status.runtime_authorized);
        assert!(runner_ready_for_version(
            &registry,
            "agent2api-wasm-workbuddy",
            "0.1.0-beta.1"
        ));
    }

    #[test]
    fn unsupported_capability_manifest_remains_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let pack = serde_json::to_vec(&json!({
            "id": "fixture-unknown-capability",
            "version": "1.0.0",
            "protocol": 1,
            "providers": [{"id": "fixture"}],
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        }))
        .unwrap();
        let wasm = serde_json::to_vec(&json!({
            "abi": 1,
            "requires": ["clock.v1", "unknown.capability.v1"],
            "origins": []
        }))
        .unwrap();
        let archive = zip(&[
            ("pack.json", pack.as_slice()),
            ("wasm.json", wasm.as_slice()),
            ("fixture.wasm", MODULE),
        ]);
        let (registry, preview) = register_and_verify_with_catalog(
            &store,
            dir.path(),
            "fixture-unknown-capability",
            "1.0.0",
            &archive,
            "agent",
            json!([]),
            serde_json::Value::Null,
        );
        assert_eq!(
            preview.verification_state,
            VerificationState::LayoutRejected
        );
        assert_eq!(preview.signature_state, SignatureState::NotChecked);
        assert_eq!(
            preview.layout_findings,
            vec!["runtime_provider_policy_rejected"]
        );
        assert!(!preview.installable());
        let error = registry
            .approve(
                "fixture-unknown-capability".to_owned(),
                ApproveInput {
                    source_id: "custom".to_owned(),
                    version: "1.0.0".to_owned(),
                    expected_install_revision: 0,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::NotInstallable)
        ));
        assert!(registry.list_installs().unwrap().is_empty());
        let registry = RunnerRegistry::new();
        let status = runner_status(&registry, "fixture-unknown-capability");
        assert!(!status.attached);
        assert!(!status.runtime_authorized);
    }

    #[test]
    fn codearts_original_shape_package_assembles_runner() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let requires = [
            "http.v1",
            "http.timeout.v1",
            "accounts.cas.v1",
            "accounts.identity.v1",
            "clock.v1",
            "random.v1",
            "locks.v1",
            "state.v1",
            "catalog.v1",
            "chat.stream.v1",
            "protocol.convert.v1",
            "errors.v1",
            "sessions.v1",
            "login.forms.v1",
            "login.codearts.v1",
            "http.codearts-session.v1",
            "credential.codearts-refresh.v1",
            "images.v1",
        ];
        let archive = original_shape_zip_with(
            "agent2api-wasm-codearts",
            "codearts",
            "0.1.0-beta.1",
            &requires,
            &[
                "https://devcloud.cn-north-4.huaweicloud.com",
                "https://snap-access.cn-north-4.myhuaweicloud.com",
            ],
            &[],
        );
        let (trusted_keys, signature) = detached_signature(&archive);
        let release = signed_release("0.1.0-beta.1", &archive, signature);
        let (preview, install) = register_and_enable_with_catalog(
            &store,
            dir.path(),
            "agent2api-wasm-codearts",
            "0.1.0-beta.1",
            &archive,
            "agent",
            trusted_keys,
            release,
        );
        assert_eq!(preview.signature_state, SignatureState::Verified);
        assert_eq!(preview.verification_state, VerificationState::Verified);
        assert_eq!(
            preview.module_digest_state,
            ModuleDigestState::MatchedCatalog
        );
        let permissions = serde_json::to_value(preview.permissions.as_ref().unwrap()).unwrap();
        assert_eq!(permissions["helpers"], json!([]));
        assert_eq!(permissions["requires"].as_array().unwrap().len(), 18);
        assert!(permissions["requires"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "credential.codearts-refresh.v1"));
        assert!(permissions["requires"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "http.codearts-session.v1"));
        assert_eq!(permissions["origins"].as_array().unwrap().len(), 2);

        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        let descriptors = registry.versions("agent2api-wasm-codearts");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].version.as_str(), "0.1.0-beta.1");
        assert_eq!(descriptors[0].generation, install.revision);
        assert_eq!(descriptors[0].family, PluginFamily::AgentWasm);
        assert_eq!(descriptors[0].state, RunnerState::Ready);
        let lease = registry.acquire("agent2api-wasm-codearts").unwrap();
        assert_eq!(lease.version(), "0.1.0-beta.1");
        assert_eq!(
            lease.package_digest().as_deref(),
            Some(hex::encode(Sha256::digest(&archive)).as_str())
        );
        let status = runner_status(&registry, "agent2api-wasm-codearts");
        assert!(status.attached);
        assert!(status.runtime_authorized);
    }

    #[test]
    fn codearts_capabilities_are_rejected_for_other_providers() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = original_shape_zip_with(
            "fixture-wrong-provider-codearts-cap",
            "workbuddy",
            "1.0.0",
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "accounts.identity.v1",
                "chat.stream.v1",
                "credential.codearts-refresh.v1",
            ],
            &["https://www.workbuddy.cn"],
            &[],
        );
        let (trusted_keys, signature) = detached_signature(&archive);
        let release = signed_release("1.0.0", &archive, signature);
        let (registry, preview) = register_and_verify_with_catalog(
            &store,
            dir.path(),
            "fixture-wrong-provider-codearts-cap",
            "1.0.0",
            &archive,
            "agent",
            trusted_keys,
            release,
        );
        assert_eq!(
            preview.verification_state,
            VerificationState::LayoutRejected
        );
        assert_eq!(preview.signature_state, SignatureState::NotChecked);
        assert_eq!(
            preview.layout_findings,
            vec!["runtime_provider_policy_rejected"]
        );
        assert!(!preview.installable());
        let error = registry
            .approve(
                "fixture-wrong-provider-codearts-cap".to_owned(),
                ApproveInput {
                    source_id: "custom".to_owned(),
                    version: "1.0.0".to_owned(),
                    expected_install_revision: 0,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::NotInstallable)
        ));
        assert!(registry.list_installs().unwrap().is_empty());
        let registry = RunnerRegistry::new();
        let status = runner_status(&registry, "fixture-wrong-provider-codearts-cap");
        assert!(!status.attached);
        assert!(!status.runtime_authorized);
    }

    #[test]
    fn collector_manifests_drive_permission_policies() {
        // Minimal collector archive with the exact manifest shapes accepted by
        // PermissionPolicy::collector_from_manifests.
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let pack = json!({
            "id": "fixture-collector",
            "version": "1.0.0",
            "protocol": 1,
            "category": "local_collector",
            "collector": {"id": "fixture"},
            "entry": {"wasm32-unknown-unknown": "fixture.wasm"}
        });
        let wasm = json!({
            "abi": 1,
            "requires": ["collector.fs.v1"],
            "allowed_roots": [{"base": "home", "rel": "", "kind": "cli", "label": "Demo CLI"}]
        });
        let pack_bytes = serde_json::to_vec(&pack).unwrap();
        let wasm_bytes = serde_json::to_vec(&wasm).unwrap();
        let archive = zip(&[
            ("pack.json", pack_bytes.as_slice()),
            ("wasm.json", wasm_bytes.as_slice()),
            ("fixture.wasm", MODULE),
        ]);
        let install = register_and_enable(
            &store,
            dir.path(),
            "fixture-collector",
            "1.0.0",
            &archive,
            "local_collector",
        );
        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        let descriptors = registry.versions("fixture-collector");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].family, PluginFamily::LocalCollector);
        assert_eq!(descriptors[0].generation, install.revision);
        assert_eq!(descriptors[0].state, RunnerState::Ready);
        let lease = registry.acquire("fixture-collector").unwrap();
        assert_eq!(lease.family(), PluginFamily::LocalCollector);
    }

    #[test]
    fn failed_upgrade_disables_stale_runner_and_restore_reactivates_prior_version() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let v1_archive = provider_zip("fixture", "1.0.0");
        let install =
            register_and_enable(&store, dir.path(), "fixture", "1.0.0", &v1_archive, "agent");
        let registry = RunnerRegistry::new();
        install_enabled_installs_with_registry(&registry, &store, dir.path()).unwrap();
        assert_eq!(registry.versions("fixture").len(), 1);
        assert!(runner_status(&registry, "fixture").runtime_authorized);

        // 1.0.1 verifies and approves normally; its persisted archive is then
        // removed so runner assembly fails at sync time (also independent of
        // the verify-side policy gate).
        let v2_archive = provider_zip("fixture", "1.0.1");
        let center = Registry::with_artifacts(store.as_ref(), dir.path()).unwrap();
        let source = center
            .list_sources()
            .unwrap()
            .into_iter()
            .find(|source| source.id == "custom")
            .unwrap();
        let refresh = center
            .prepare_refresh(
                "custom",
                RefreshInput {
                    expected_revision: source.revision,
                },
            )
            .unwrap();
        center
            .record_refresh(
                refresh,
                &catalog(json!([{
                    "id": "fixture",
                    "category": "agent",
                    "releases": [
                        release("1.0.0", &v1_archive, "wasm32-unknown-unknown"),
                        release("1.0.1", &v2_archive, "wasm32-unknown-unknown"),
                    ]
                }])),
                "admin-a".to_owned(),
            )
            .unwrap();
        let source = center
            .list_sources()
            .unwrap()
            .into_iter()
            .find(|source| source.id == "custom")
            .unwrap();
        let snapshot = source.snapshot.unwrap();
        let verify = center
            .prepare_verify(
                "custom".to_owned(),
                VerifyInput {
                    plugin_id: "fixture".to_owned(),
                    version: "1.0.1".to_owned(),
                    expected_source_revision: source.revision,
                    expected_snapshot_revision: snapshot.revision,
                },
            )
            .unwrap();
        let preview = center
            .record_verify(verify, &v2_archive, "admin-a".to_owned())
            .unwrap();
        assert!(preview.installable());
        let approved = center
            .approve(
                "fixture".to_owned(),
                ApproveInput {
                    source_id: "custom".to_owned(),
                    version: "1.0.1".to_owned(),
                    expected_install_revision: install.revision,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        let v2_archive_digest = hex::encode(Sha256::digest(&v2_archive));
        std::fs::remove_file(
            ArtifactStore::new(dir.path())
                .root()
                .join("archives")
                .join(format!("{v2_archive_digest}.bin")),
        )
        .unwrap();
        let upgraded = center
            .upgrade(
                "fixture".to_owned(),
                crate::plugin_package::center::VersionActionInput {
                    version: "1.0.1".to_owned(),
                    expected_revision: approved.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(upgraded.active_version.as_deref(), Some("1.0.1"));

        let error =
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap_err();
        assert!(error.to_string().contains("archive unavailable"), "{error}");
        // The failed upgrade leaves no authorized stale runner behind.
        let descriptors = registry.versions("fixture");
        assert_eq!(descriptors.len(), 1);
        assert_eq!(descriptors[0].version, "1.0.0");
        assert_eq!(descriptors[0].state, RunnerState::Disabled);
        let status = runner_status(&registry, "fixture");
        assert!(status.attached);
        assert!(!status.runtime_authorized);
        assert!(registry.acquire("fixture").is_err());

        // The API layer restores the exact prior record after the failure
        // and re-syncs the runtime registry back to the working 1.0.0 runner.
        let restored = center
            .restore_install_after_runner_failure(
                "fixture".to_owned(),
                Some(install.clone()),
                upgraded.revision,
                "admin-a".to_owned(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(restored.state, PluginState::Enabled);
        assert_eq!(restored.active_version.as_deref(), Some("1.0.0"));
        assert_eq!(restored.revision, install.revision);
        assert!(!restored.versions.contains_key("1.0.1"));
        assert_eq!(
            sync_plugin_with_registry(&registry, &store, dir.path(), "fixture").unwrap(),
            RunnerSyncOutcome::AlreadyInstalled
        );
        let status = runner_status(&registry, "fixture");
        assert!(status.attached);
        assert!(status.runtime_authorized);
        let lease = registry.acquire("fixture").unwrap();
        assert_eq!(lease.version(), "1.0.0");
        assert_eq!(lease.generation(), install.revision);
    }

    #[test]
    fn restore_requires_the_failed_revision_and_rejects_stale_rollbacks() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
        let archive = provider_zip("fixture", "1.0.0");
        let approved = approve_without_enable(&store, dir.path(), "fixture", "1.0.0", &archive);
        assert_eq!(approved.state, PluginState::Approved);
        let center = Registry::with_artifacts(store.as_ref(), dir.path()).unwrap();
        let enabled = center
            .enable(
                "fixture".to_owned(),
                crate::plugin_package::center::VersionActionInput {
                    version: "1.0.0".to_owned(),
                    expected_revision: approved.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        // A different revision than the failed one must not be overwritten.
        let error = center
            .restore_install_after_runner_failure(
                "fixture".to_owned(),
                Some(approved.clone()),
                enabled.revision - 1,
                "admin-a".to_owned(),
            )
            .unwrap_err();
        assert!(error.to_string().contains("revision changed"), "{error}");
        // Matching revision restores the approved (not enabled) record.
        let restored = center
            .restore_install_after_runner_failure(
                "fixture".to_owned(),
                Some(approved.clone()),
                enabled.revision,
                "admin-a".to_owned(),
            )
            .unwrap()
            .unwrap();
        assert_eq!(restored.state, PluginState::Approved);
        assert_eq!(restored.active_version, None);
        assert!(!restored.versions.get("1.0.0").unwrap().installed);
        // Restoring a prior "no record" state removes the failed approval.
        assert!(center
            .restore_install_after_runner_failure(
                "fixture".to_owned(),
                None,
                approved.revision,
                "admin-a".to_owned(),
            )
            .unwrap()
            .is_none());
        assert!(center.list_installs().unwrap().is_empty());
    }

    fn approve_without_enable(
        store: &Arc<FileStore>,
        dir: &Path,
        plugin_id: &str,
        version: &str,
        archive: &[u8],
    ) -> InstallRecord {
        let registry = Registry::with_artifacts(store.as_ref(), dir).unwrap();
        let source_input: SourceInput = serde_json::from_value(json!({
            "url": SOURCE_URL,
            "trusted_keys": [],
            "expected_revision": 0,
        }))
        .unwrap();
        let source = registry
            .save_source("custom".to_owned(), source_input, "admin-a".to_owned())
            .unwrap();
        let target_refresh = registry
            .prepare_refresh(
                "custom",
                RefreshInput {
                    expected_revision: source.revision,
                },
            )
            .unwrap();
        registry
            .record_refresh(
                target_refresh,
                &catalog(json!([{
                    "id": plugin_id,
                    "category": "agent",
                    "releases": [release(version, archive, "wasm32-unknown-unknown")]
                }])),
                "admin-a".to_owned(),
            )
            .unwrap();
        let source = registry
            .list_sources()
            .unwrap()
            .into_iter()
            .find(|source| source.id == "custom")
            .unwrap();
        let snapshot = source.snapshot.unwrap();
        let target = registry
            .prepare_verify(
                "custom".to_owned(),
                VerifyInput {
                    plugin_id: plugin_id.to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: source.revision,
                    expected_snapshot_revision: snapshot.revision,
                },
            )
            .unwrap();
        let preview = registry
            .record_verify(target, archive, "admin-a".to_owned())
            .unwrap();
        assert!(preview.installable());
        registry
            .approve(
                plugin_id.to_owned(),
                ApproveInput {
                    source_id: "custom".to_owned(),
                    version: version.to_owned(),
                    expected_install_revision: 0,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap()
    }
}
