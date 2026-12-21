//! Installed script plugin inventory + update check, shared with automatic maintenance.
//!
//! "Script plugins" here are plugin-center installs whose active version is a
//! QuickJS script package (`scheduled_task` kind). Native WASM providers, local
//! collectors and the read-only Magpie catalog are deliberately excluded: AIGX
//! has no Magpie/Bun provider script host, so catalog entries cannot be listed
//! as installed scripts.
//!
//! Both functions are synchronous reads over the existing plugin-center book, so
//! callers (e.g. the maintenance job) run them inside `spawn_blocking` and reuse
//! the real install records and update assessment — no synthetic numbers.

use serde::Serialize;

use crate::plugin_package::center::updatable::InstallWithUpdate;
use crate::plugin_package::center::{InstallRecord, VersionRecord};
use crate::storage::FileStore;

/// Package kind recorded on the catalog metadata of script (QuickJS) installs.
pub(crate) const SCRIPT_PACKAGE_KIND: &str = "scheduled_task";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct InstalledScript {
    pub id: String,
    pub name: String,
    pub version: String,
    pub source_label: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ScriptUpdateOutcome {
    pub id: String,
    pub name: String,
    pub current: String,
    pub latest: String,
    pub source_label: String,
    pub available: bool,
    /// Per-script assessment failure (stale snapshot, untrusted source, ...);
    /// `None` means the assessment completed.
    pub error: Option<String>,
}

/// The active, installed script version of an install record, if it is one.
fn active_script(install: &InstallRecord) -> Option<&VersionRecord> {
    let active = install.active_version.as_deref()?;
    let record = install.versions.get(active)?;
    (record.package_kind == SCRIPT_PACKAGE_KIND && record.installed && record.version == active)
        .then_some(record)
}

fn lower_bound_record(install: &InstallRecord) -> Option<&VersionRecord> {
    // Installed but inactive script records still count as installed scripts so
    // an operator can see a disabled script in the maintenance inventory.
    let active = install.active_version.as_deref()?;
    install
        .versions
        .get(active)
        .filter(|record| record.package_kind == SCRIPT_PACKAGE_KIND && record.installed)
}

fn outcome_of(row: &InstallWithUpdate) -> Option<ScriptUpdateOutcome> {
    let record = lower_bound_record(&row.install)?;
    let active = row.install.active_version.clone().unwrap_or_default();
    let latest = row
        .update
        .as_ref()
        .map(|candidate| candidate.candidate_version.clone())
        .unwrap_or_else(|| active.clone());
    // Assessment statuses that leave the check undecided become a per-item
    // error so the maintenance report never presents them as "up to date".
    let error = matches!(
        row.update_status,
        "current_unverified"
            | "untrusted_source"
            | "snapshot_missing"
            | "snapshot_stale"
            | "identity_mismatch"
            | "unverified_candidate"
            | "undetermined"
    )
    .then(|| row.update_status.to_owned());
    Some(ScriptUpdateOutcome {
        id: row.install.plugin_id.clone(),
        name: row.install.plugin_id.clone(),
        current: active,
        latest,
        source_label: record.source_id.clone(),
        available: row.updatable && row.update.is_some(),
        error,
    })
}

/// Every installed script plugin (QuickJS `scheduled_task` installs), enabled or not.
pub(crate) fn installed_scripts(store: &FileStore) -> anyhow::Result<Vec<InstalledScript>> {
    let registry = crate::plugin_package::center::Registry::read_only(store)?;
    let rows = registry.list_installs_with_updates()?;
    let mut scripts: Vec<InstalledScript> = rows
        .into_iter()
        .filter_map(|row| {
            let record = active_script(&row.install)?;
            Some(InstalledScript {
                id: row.install.plugin_id.clone(),
                name: row.install.plugin_id.clone(),
                version: record.version.clone(),
                source_label: record.source_id.clone(),
                enabled: row.install.enabled(),
            })
        })
        .collect();
    scripts.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(scripts)
}

/// Update check for every installed script against the current catalog snapshots.
/// `manual` marks an operator-triggered check; catalog refresh itself remains the
/// existing source-refresh step, so both modes read the same fresh assessment.
pub(crate) fn installed_script_update_check(
    store: &FileStore,
    manual: bool,
) -> anyhow::Result<Vec<ScriptUpdateOutcome>> {
    let _ = manual;
    let registry = crate::plugin_package::center::Registry::read_only(store)?;
    let rows = registry.list_installs_with_updates()?;
    let mut outcomes: Vec<ScriptUpdateOutcome> = rows.iter().filter_map(outcome_of).collect();
    outcomes.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(outcomes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::center::updatable::PluginUpdateCandidate;
    use crate::plugin_package::center::{Category, PluginState};
    use std::collections::BTreeMap;

    fn version(kind: &str, installed: bool) -> VersionRecord {
        VersionRecord {
            version: "1.0.0".into(),
            package_kind: kind.into(),
            category: Category::ScheduledTask,
            source_id: "official".into(),
            source_revision: 1,
            snapshot_revision: 1,
            catalog_sha256: "a".repeat(64),
            archive_sha256: "b".repeat(64),
            archive_bytes: 1,
            module_sha256: "c".repeat(64),
            module_bytes: 1,
            signature_format: crate::plugin_package::center::SourceSignatureFormat::default(),
            signature_state: crate::plugin_package::center::SignatureState::Verified,
            signature_detail: String::new(),
            verification_state: crate::plugin_package::center::VerificationState::Verified,
            permissions: serde_json::from_value(serde_json::json!({})).unwrap(),
            permissions_digest: String::new(),
            approval: crate::plugin_package::center::ApprovalRecord {
                approved_by: "admin".into(),
                approved_at_utc_ms: 1,
                revision: 1,
                permissions_digest: String::new(),
                archive_sha256: "b".repeat(64),
                module_sha256: "c".repeat(64),
                signature_format: crate::plugin_package::center::SourceSignatureFormat::default(),
                signature_state: crate::plugin_package::center::SignatureState::Verified,
                permission_change_confirmed: false,
                permission_change_from: None,
            },
            installed,
            installed_at_utc_ms: Some(1),
            last_activated_at_utc_ms: Some(1),
        }
    }

    fn install(plugin_id: &str, kind: &str, enabled: bool) -> InstallRecord {
        let mut versions = BTreeMap::new();
        versions.insert("1.0.0".to_string(), version(kind, true));
        InstallRecord {
            plugin_id: plugin_id.into(),
            revision: 1,
            state: if enabled {
                PluginState::Enabled
            } else {
                PluginState::Disabled
            },
            active_version: Some("1.0.0".into()),
            versions,
        }
    }

    #[test]
    fn only_installed_script_versions_are_listed() {
        let script = install("official-task-a", SCRIPT_PACKAGE_KIND, true);
        let wasm = install("provider-wasm", "provider_wasm", true);
        let disabled = install("official-task-b", SCRIPT_PACKAGE_KIND, false);
        assert!(active_script(&script).is_some());
        assert!(active_script(&wasm).is_none());
        assert!(active_script(&disabled).is_some());
    }

    #[test]
    fn outcome_reports_candidate_and_per_item_assessment_status() {
        let row = InstallWithUpdate {
            install: install("official-task-a", SCRIPT_PACKAGE_KIND, true),
            updatable: true,
            update_status: "updatable",
            update: Some(PluginUpdateCandidate {
                current_version: "1.0.0".into(),
                candidate_version: "2.0.0".into(),
                source_id: "official".into(),
                archive_sha256: "d".repeat(64),
                archive_bytes: 1,
                already_approved: false,
            }),
        };
        let outcome = outcome_of(&row).unwrap();
        assert_eq!(outcome.current, "1.0.0");
        assert_eq!(outcome.latest, "2.0.0");
        assert!(outcome.available);
        assert_eq!(outcome.error, None);

        let stale = InstallWithUpdate {
            install: install("official-task-a", SCRIPT_PACKAGE_KIND, true),
            updatable: false,
            update_status: "snapshot_stale",
            update: None,
        };
        let outcome = outcome_of(&stale).unwrap();
        assert!(!outcome.available);
        assert_eq!(outcome.error.as_deref(), Some("snapshot_stale"));

        let wasm = InstallWithUpdate {
            install: install("provider-wasm", "provider_wasm", true),
            updatable: false,
            update_status: "up_to_date",
            update: None,
        };
        assert!(outcome_of(&wasm).is_none());
    }

    #[test]
    fn empty_registry_reports_no_scripts_without_fabricating_rows() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        assert!(installed_scripts(&store).unwrap().is_empty());
        assert!(installed_script_update_check(&store, true)
            .unwrap()
            .is_empty());
    }
}
