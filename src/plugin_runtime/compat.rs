//! Honest compatibility ledger for the first A2A v3.7.2 plugin families.
//!
//! This module never promotes synthetic fixtures or offline metadata probing
//! to original-package compatibility. Every record distinguishes the runner
//! implementation from original-package evidence and lists blockers.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::PluginFamily;

pub const A2A_COMMIT: &str = "d11b649bac0042cc5afbe8e0b36de5fedfd6f8db";
pub const MAGPIE_CONTRACT_COMMIT: &str = "2cf5f35ef09add4d86eb5d5bdf613897b12688be";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityLevel {
    /// Runner implementation exists and is covered by Rust/CI synthetic tests;
    /// original package bytes are absent locally, so package compatibility is
    /// explicitly blocked rather than implied.
    RunnerImplementedOriginalBlocked,
    /// No runnable isolated host exists for this family.
    Blocked,
    /// Pinned A2A baseline rejects this package/family.
    UpstreamUnsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OriginalPackageStatus {
    LocalArchiveMissing,
    SourcePreviewOnly,
    ManifestOnly,
    OfflineArchiveEvidenceOnly,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LifecycleStatus {
    pub install: &'static str,
    pub upgrade: &'static str,
    pub disable: &'static str,
    pub uninstall: &'static str,
    pub rollback: &'static str,
    pub run_original: &'static str,
}

impl LifecycleStatus {
    fn untested() -> Self {
        Self {
            install: "untested",
            upgrade: "untested",
            disable: "untested",
            uninstall: "untested",
            rollback: "untested",
            run_original: "untested",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FamilyCompat {
    pub family: PluginFamily,
    pub package_id: &'static str,
    pub sample_version: &'static str,
    pub level: CompatibilityLevel,
    pub runner: &'static str,
    pub original_package_status: OriginalPackageStatus,
    pub original_evidence: &'static str,
    pub lifecycle: LifecycleStatus,
    pub blockers: Vec<String>,
    /// Synthetic or policy tests never count as original-package evidence.
    pub original_package_verified: bool,
    pub synthetic_tests: Vec<String>,
}

impl FamilyCompat {
    fn sample(family: PluginFamily) -> Self {
        match family {
            PluginFamily::AgentWasm => Self {
                family,
                package_id: "agent2api-wasm-atomcode",
                sample_version: "0.1.0-beta.2",
                level: CompatibilityLevel::RunnerImplementedOriginalBlocked,
                runner: "wasmtime a2a_abi_version v1 host, fuel/memory/timeout, process worker, mediated host calls",
                original_package_status: OriginalPackageStatus::LocalArchiveMissing,
                original_evidence: "Agent2Providers release v3.5.0-beta.2 ZIP 3a507e30…; wasm 69079d0b… verified only in offline CI, bytes not present locally",
                lifecycle: LifecycleStatus::untested(),
                blockers: vec![
                    "original AtomCode ZIP/WASM bytes are not present in this repository or local cache".into(),
                    "no real account/login/checkin/models/route acceptance has been run against the original package".into(),
                ],
                original_package_verified: false,
                synthetic_tests: vec![
                    "wasm import/export/ABI rejection".into(),
                    "host call environment gating and reply/range limits".into(),
                    "fuel exhaustion and timeout/cancel cleanup".into(),
                ],
            },
            PluginFamily::WebWasm => Self {
                family,
                package_id: "agent2api-wasm-deepseek-web",
                sample_version: "0.1.0-beta.1",
                level: CompatibilityLevel::RunnerImplementedOriginalBlocked,
                runner: "same restricted Wasm host as agent providers with Web family policy and session/origin controls",
                original_package_status: OriginalPackageStatus::OfflineArchiveEvidenceOnly,
                original_evidence: "Agent2WebProviders release v3.5.0-beta.2 ZIP ebe80068…; wasm 52790e34…; only read-only preview evidence in CI",
                lifecycle: LifecycleStatus::untested(),
                blockers: vec![
                    "original DeepSeek Web ZIP/WASM bytes are not present locally".into(),
                    "isolated session and mock-site cancel/stream-close acceptance against the original package is not run yet".into(),
                ],
                original_package_verified: false,
                synthetic_tests: vec![
                    "web policy origin matching (exact + single-level wildcard)".into(),
                    "private/loopback origin rejection".into(),
                    "streaming host call sink requirement".into(),
                ],
            },
            PluginFamily::QuickJsTask => Self {
                family,
                package_id: "agent2api-task-ai-status-watch",
                sample_version: "1.0.0",
                level: CompatibilityLevel::RunnerImplementedOriginalBlocked,
                runner: "QuickJS-NG sandbox: 32 MiB memory, 512 KiB stack, interrupt timeout, domain/notify/captcha policy, bridged ctx APIs",
                original_package_status: OriginalPackageStatus::SourcePreviewOnly,
                original_evidence: "Agent2TaskPlugins 3881fba script.js 31048 B sha256 a40a225d…; only read-only source preview, no pinned ZIP digest",
                lifecycle: LifecycleStatus::untested(),
                blockers: vec![
                    "original task ZIP is not pinned and source script is not executed in repository tests".into(),
                    "scheduler/store/lease integration is owned by the checkin scheduler wave".into(),
                ],
                original_package_verified: false,
                synthetic_tests: vec![
                    "header parsing and permission whitelist".into(),
                    "onSchedule/onAction/top-level script execution".into(),
                    "storage/log/crypto bridges and denied notify/network".into(),
                    "infinite-loop timeout interruption".into(),
                ],
            },
            PluginFamily::LocalCollector => Self {
                family,
                package_id: "agent2api-collector-claude-code",
                sample_version: "0.1.0",
                level: CompatibilityLevel::RunnerImplementedOriginalBlocked,
                runner: "zero-network Wasm host with four read-only capabilities, PathGuard roots and read-only SQLite queries",
                original_package_status: OriginalPackageStatus::ManifestOnly,
                original_evidence: "Agent2LocalCollectors 3f4b107 pack.json manifest evidence; original ZIP digest not pinned",
                lifecycle: LifecycleStatus::untested(),
                blockers: vec![
                    "original collector ZIP bytes are not available locally; only the pinned SDK ABI and manifest were inspected".into(),
                    "original collector scan against an authorized synthetic log directory is pending CI artifact staging".into(),
                ],
                original_package_verified: false,
                synthetic_tests: vec![
                    "PathGuard .. / prefix / symlink escape rejection".into(),
                    "fs.stat/list_dir/read_file caps and SELECT-only SQL validation".into(),
                    "network/credential/write host methods denied".into(),
                ],
            },
            PluginFamily::MagpieProviderScript => Self {
                family,
                package_id: "magpie-provider-litellm",
                sample_version: "0.1.5",
                level: CompatibilityLevel::Blocked,
                runner: "no AIGX Bun script host; A2A script plugin parity requires a separate pinned Bun process host",
                original_package_status: OriginalPackageStatus::OfflineArchiveEvidenceOnly,
                original_evidence: "npm tarball sha256 2cf8727c…; offline config metadata + single in-memory hook evidence from CI only",
                lifecycle: LifecycleStatus::untested(),
                blockers: vec![
                    "AIGX has no pinned Bun executable/script host; in-process execution is forbidden".into(),
                    "no install/run/routing acceptance for the original LiteLLM package".into(),
                ],
                original_package_verified: false,
                synthetic_tests: vec![
                    "manifest entry candidate preview remains metadata-only".into(),
                    "family recorded as blocked in compatibility matrix".into(),
                ],
            },
        }
    }
}

/// Pinned A2A v3.7.2 family matrix. Five first-wave rows plus explicit
/// unsupported sample notes.
pub fn compatibility_matrix() -> Vec<FamilyCompat> {
    vec![
        FamilyCompat::sample(PluginFamily::AgentWasm),
        FamilyCompat::sample(PluginFamily::WebWasm),
        FamilyCompat::sample(PluginFamily::QuickJsTask),
        FamilyCompat::sample(PluginFamily::LocalCollector),
        FamilyCompat::sample(PluginFamily::MagpieProviderScript),
    ]
}

/// Extra rows that must not be presented as installable first-wave targets.
pub fn unsupported_samples() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![(
        "@magpie-community/middleware-session-title",
        "0.2.1",
        "A2A does not load Magpie middleware/page/tool extensions as providers",
    )]
}

/// Serializable snapshot for admin status endpoints / tests. Explicitly marks
/// `runtime_authorized: false`: compatibility inspection never grants routing.
pub fn snapshot() -> Value {
    let rows: Vec<Value> = compatibility_matrix()
        .into_iter()
        .map(|record| {
            json!({
                "family": record.family.as_str(),
                "packageId": record.package_id,
                "sampleVersion": record.sample_version,
                "level": record.level,
                "runner": record.runner,
                "originalPackageStatus": record.original_package_status,
                "originalEvidence": record.original_evidence,
                "originalPackageVerified": record.original_package_verified,
                "lifecycle": record.lifecycle,
                "blockers": record.blockers,
                "syntheticTests": record.synthetic_tests,
            })
        })
        .collect();
    let mut unsupported = Vec::new();
    for (id, version, reason) in unsupported_samples() {
        unsupported.push(json!({
            "packageId": id,
            "sampleVersion": version,
            "level": CompatibilityLevel::UpstreamUnsupported,
            "reason": reason,
        }));
    }
    json!({
        "baseline": super::A2A_COMPAT_BASELINE,
        "a2aCommit": A2A_COMMIT,
        "magpieContractCommit": MAGPIE_CONTRACT_COMMIT,
        "runtimeAuthorized": false,
        "note": "runner implementation and original-package compatibility are reported separately; synthetic tests are never package evidence",
        "families": rows,
        "unsupported": unsupported,
        "codeartsCompat": {
            "mode": "explicit_compat_policy",
            "provider": "codearts",
            "acceptedCapabilities": [
                "credential.codearts-refresh.v1",
                "http.codearts-session.v1",
                "login.codearts.v1"
            ],
            "hostPolicy": "capabilities accepted only for provider codearts; session heartbeat and loopback PKCE/DPoP login are host-mediated; credential.codearts.refresh is host-initiated only and returns a fixed fail-closed code unless the host exchange is enabled; no credential is leaked or silently modified",
        },
    })
}

/// Structured lifecycle map used by tests and UI status dictionaries.
pub fn lifecycle_summary() -> BTreeMap<&'static str, &'static str> {
    let mut map = BTreeMap::new();
    for record in compatibility_matrix() {
        map.insert(record.package_id, "untested_original_package");
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matrix_covers_all_five_a2a_v372_families_without_claiming_original_evidence() {
        let matrix = compatibility_matrix();
        assert_eq!(matrix.len(), 5);
        let families: Vec<_> = matrix.iter().map(|row| row.family).collect();
        for expected in [
            PluginFamily::AgentWasm,
            PluginFamily::WebWasm,
            PluginFamily::QuickJsTask,
            PluginFamily::LocalCollector,
            PluginFamily::MagpieProviderScript,
        ] {
            assert!(families.contains(&expected));
        }
        for row in &matrix {
            assert!(!row.original_package_verified, "{}", row.package_id);
            assert!(!row.blockers.is_empty(), "{}", row.package_id);
            assert_eq!(row.lifecycle.install, "untested");
            assert_eq!(row.lifecycle.run_original, "untested");
            assert!(!row.synthetic_tests.is_empty());
        }
        let magpie = matrix
            .iter()
            .find(|row| row.family == PluginFamily::MagpieProviderScript)
            .unwrap();
        assert_eq!(magpie.level, CompatibilityLevel::Blocked);
        assert!(magpie
            .blockers
            .iter()
            .any(|blocker| blocker.contains("Bun")));
        for row in matrix
            .iter()
            .filter(|row| row.family != PluginFamily::MagpieProviderScript)
        {
            assert_eq!(
                row.level,
                CompatibilityLevel::RunnerImplementedOriginalBlocked
            );
        }
    }

    #[test]
    fn snapshot_is_explicitly_unauthorized_and_lists_upstream_unsupported() {
        let snapshot = snapshot();
        assert_eq!(snapshot["runtimeAuthorized"], json!(false));
        assert_eq!(snapshot["a2aCommit"], json!(A2A_COMMIT));
        assert_eq!(snapshot["families"].as_array().unwrap().len(), 5);
        let unsupported = snapshot["unsupported"].as_array().unwrap();
        assert!(!unsupported.is_empty());
        assert!(!unsupported
            .iter()
            .any(|row| row["packageId"] == json!("agent2api-wasm-codearts")));
        assert!(unsupported.iter().any(|row| {
            row["packageId"] == json!("@magpie-community/middleware-session-title")
        }));
        assert_eq!(
            snapshot["codeartsCompat"]["mode"],
            json!("explicit_compat_policy")
        );
        for row in snapshot["families"].as_array().unwrap() {
            assert_eq!(row["originalPackageVerified"], json!(false));
            assert_eq!(row["lifecycle"]["run_original"], json!("untested"));
        }
    }

    #[test]
    fn every_lifecycle_entry_is_untested_for_original_packages() {
        let summary = lifecycle_summary();
        assert_eq!(summary.len(), 5);
        assert!(summary
            .values()
            .all(|value| *value == "untested_original_package"));
    }
}
