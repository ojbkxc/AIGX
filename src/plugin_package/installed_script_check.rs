//! 已安装脚本插件更新检查的契约（自动维护 ↔ 插件中心运行时）。
//!
//! 自动维护的「已安装脚本更新检查」任务（`installedScriptCheck`）读取插件中心
//! 运行时（任务 #31 / provider-plugins 的 `crate::plugin_package::script_inventory`）
//! 提供的**真实**已安装脚本清单并评估更新，绝不在客户端伪造条目、版本号或数量。
//! 未启用 `sqlite-kv` 特性（无插件中心注册表）时如实返回
//! [`ScriptCheckAvailability::NotConnected`]，由维护任务记一条「未接入」的跳过明细。
//!
//! 共享函数（同步，调用方自行 `spawn_blocking`，无 HTTP 端点）：
//!
//! * `installed_scripts(store: &FileStore) -> anyhow::Result<Vec<InstalledScript>>`
//! * `installed_script_update_check(store: &FileStore, manual: bool) -> anyhow::Result<Vec<ScriptUpdateOutcome>>`
//!
//! `manual = true` 仅标记操作员触发；两者都读当前最新评估（目录刷新仍由来源刷新 /
//! 喜鹊清单刷新任务负责，不在本函数内做隐藏网络调用）。单条评估未决（快照过期、
//! 来源不可信、身份不匹配等）会写进该条 `error`，不冒充「已是最新」；无脚本安装 →
//! `Ok(vec![])`，映射为 [`ScriptCheckAvailability::Ready`] 空列表（维护明细显示
//! 「无已安装脚本」）；registry 整体不可用 → `Err`（明细记失败）。
//!
//! 字段口径与 [`ScriptUpdateOutcome`] 一致（id / name / current / latest /
//! source_label / available / error）。

/// 单个已安装脚本插件的更新检查结论。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ScriptUpdateOutcome {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) current: String,
    pub(crate) latest: String,
    pub(crate) source_label: String,
    pub(crate) available: bool,
    pub(crate) error: Option<String>,
}

/// 已安装脚本更新检查的可用性：没有脚本运行时 = 未接入；接入后给出真实结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ScriptCheckAvailability {
    NotConnected,
    Ready(Vec<ScriptUpdateOutcome>),
}

/// 把共享清单函数的单条结论转成本模块的同形结构（字段同名，零语义转换）。
#[cfg(feature = "sqlite-kv")]
fn from_inventory(
    row: crate::plugin_package::script_inventory::ScriptUpdateOutcome,
) -> ScriptUpdateOutcome {
    ScriptUpdateOutcome {
        id: row.id,
        name: row.name,
        current: row.current,
        latest: row.latest,
        source_label: row.source_label,
        available: row.available,
        error: row.error,
    }
}

/// 读取插件中心的真实已安装脚本更新评估（`manual = true`：操作员触发）。
///
/// `Some(Ok(rows))`：已接入，逐条给出评估结论（空列表 = 已接入但确实无脚本安装）；
/// `Some(Err(..))`：已接入但清单整体读取失败；`None`：未接入（无插件中心注册表）。
#[cfg(feature = "sqlite-kv")]
async fn read_installed_script_outcomes(
    state: &crate::api::openai::AppState,
) -> Option<Result<Vec<ScriptUpdateOutcome>, String>> {
    let store = state.alert_store.clone();
    let joined = tokio::task::spawn_blocking(move || {
        crate::plugin_package::script_inventory::installed_script_update_check(&store, true)
    })
    .await;
    Some(match joined {
        Ok(Ok(rows)) => Ok(rows.into_iter().map(from_inventory).collect()),
        Ok(Err(error)) => Err(format!("脚本安装清单读取失败：{error}")),
        Err(error) => Err(format!("脚本安装清单读取任务失败：{error}")),
    })
}

/// 未启用 `sqlite-kv`（无插件中心注册表）→ 未接入。
#[cfg(not(feature = "sqlite-kv"))]
async fn read_installed_script_outcomes(
    _state: &crate::api::openai::AppState,
) -> Option<Result<Vec<ScriptUpdateOutcome>, String>> {
    None
}

/// 检查已安装脚本插件是否有更新。
///
/// 接入后对真实已安装脚本逐条评估；未接入 → `NotConnected`。
pub(crate) async fn check_installed_scripts(
    state: &crate::api::openai::AppState,
) -> Result<ScriptCheckAvailability, String> {
    match read_installed_script_outcomes(state).await {
        Some(outcomes) => outcomes.map(ScriptCheckAvailability::Ready),
        None => Ok(ScriptCheckAvailability::NotConnected),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcome_shape_keeps_update_and_error_distinct() {
        let updatable = ScriptUpdateOutcome {
            id: "demo".into(),
            name: "Demo".into(),
            current: "1.0.0".into(),
            latest: "1.1.0".into(),
            source_label: "官网".into(),
            available: true,
            error: None,
        };
        assert!(updatable.error.is_none() && updatable.available);
        let failed = ScriptUpdateOutcome {
            error: Some("网络不可达".into()),
            available: false,
            ..updatable
        };
        assert!(failed.error.is_some() && !failed.available);
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
pub(super) mod bridge_tests {
    use super::*;

    /// 空注册表（真实 FileStore，无任何插件安装）→ 已接入但无已安装脚本。
    #[test]
    fn empty_registry_reports_ready_with_no_scripts() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().join("kv")).unwrap();
        let rows =
            crate::plugin_package::script_inventory::installed_script_update_check(&store, true)
                .expect("空注册表应可读取");
        assert!(rows.is_empty());
        let mapped: Vec<ScriptUpdateOutcome> = rows.into_iter().map(from_inventory).collect();
        assert_eq!(
            ScriptCheckAvailability::Ready(mapped),
            ScriptCheckAvailability::Ready(vec![])
        );
    }

    /// 共享清单结论逐字段进入维护侧结构（含未决状态写入 error，不冒充最新）。
    #[test]
    fn inventory_outcomes_keep_available_and_error_semantics() {
        let row = crate::plugin_package::script_inventory::ScriptUpdateOutcome {
            id: "task-a".into(),
            name: "task-a".into(),
            current: "1.0.0".into(),
            latest: "1.2.0".into(),
            source_label: "official".into(),
            available: true,
            error: None,
        };
        let mapped = from_inventory(row);
        assert_eq!(mapped.current, "1.0.0");
        assert_eq!(mapped.latest, "1.2.0");
        assert!(mapped.available && mapped.error.is_none());
        let stale = from_inventory(
            crate::plugin_package::script_inventory::ScriptUpdateOutcome {
                id: "task-a".into(),
                name: "task-a".into(),
                current: "1.0.0".into(),
                latest: "1.0.0".into(),
                source_label: "official".into(),
                available: false,
                error: Some("snapshot_stale".into()),
            },
        );
        assert!(!stale.available);
        assert_eq!(stale.error.as_deref(), Some("snapshot_stale"));
    }

    // ── 真实安装夹具：通过插件中心真实目录/校验/批准链路安装一个 scheduled_task 脚本 ──

    const FIXTURE_SEED: [u8; 32] = [9_u8; 32];

    fn fixture_key_pair() -> ring::signature::Ed25519KeyPair {
        ring::signature::Ed25519KeyPair::from_seed_unchecked(&FIXTURE_SEED).unwrap()
    }

    fn fixture_script(id: &str, version: &str) -> Vec<u8> {
        let header = serde_json::json!({
            "id": id,
            "version": version,
            "name": "Bridge fixture task",
            "defaultCron": "0 1 * * *",
            "defaultTimezone": "UTC",
            "permissions": {"domains": [], "notify": false, "captcha": false}
        });
        format!("/* @agent2api-task-plugin\r\n{header}\r\n*/\r\n// inert fixture\r\n").into_bytes()
    }

    fn fixture_script_signature(
        id: &str,
        version: &str,
        script: &[u8],
        pair: &ring::signature::Ed25519KeyPair,
    ) -> serde_json::Value {
        use base64::Engine as _;
        use sha2::Digest as _;
        let digest = hex::encode(sha2::Sha256::digest(script));
        let message = format!("task-script-v1\n{id}\n{version}\n{digest}");
        serde_json::json!({
            "algorithm": "ed25519",
            "key_id": "task-bridge-key",
            "value": base64::engine::general_purpose::STANDARD.encode(pair.sign(message.as_bytes()).as_ref())
        })
    }

    fn fixture_archive(
        id: &str,
        version: &str,
        script: &[u8],
        signature: serde_json::Value,
    ) -> Vec<u8> {
        use std::io::{Cursor, Write as _};
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("pack.json", options).unwrap();
        serde_json::to_writer(
            &mut zip,
            &serde_json::json!({
                "id": id,
                "version": version,
                "category": "scheduled_task",
                "target": "task-script",
                "entry": "script.js",
                "signature": signature,
            }),
        )
        .unwrap();
        zip.start_file("script.js", options).unwrap();
        zip.write_all(script).unwrap();
        zip.finish().unwrap().into_inner()
    }

    pub(crate) fn install_task_fixture(
        store: &crate::storage::FileStore,
        data_dir: &std::path::Path,
        id: &str,
        version: &str,
    ) {
        use crate::plugin_package::center::{
            ApproveInput, RefreshInput, Registry, SourceInput, SourceSignatureFormat,
            TrustedKeyInput, VerifyInput, VersionActionInput,
        };
        use ring::signature::KeyPair as _;
        use sha2::Digest as _;

        let pair = fixture_key_pair();
        let script = fixture_script(id, version);
        let signature = fixture_script_signature(id, version, &script, &pair);
        let archive = fixture_archive(id, version, &script, signature);
        let catalog = serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 2,
            "plugins": [{
                "id": id,
                "category": "scheduled_task",
                "name": "Bridge fixture task",
                "releases": [{
                    "version": version,
                    "asset": {
                        "url": "https://plugins.example.test/bridge-task.zip",
                        "size": archive.len(),
                        "target": "task-script",
                        "sha256": hex::encode(sha2::Sha256::digest(&archive)),
                        "module_sha256": hex::encode(sha2::Sha256::digest(&script)),
                    }
                }]
            }]
        }))
        .unwrap();

        let registry = Registry::with_artifacts(store, data_dir).unwrap();
        let trusted_key: TrustedKeyInput = serde_json::from_value(serde_json::json!({
            "key_id": "task-bridge-key",
            "public_key": hex::encode(pair.public_key().as_ref()),
        }))
        .unwrap();
        let configured = registry
            .save_source(
                "bridge-source".to_owned(),
                SourceInput {
                    url: "https://plugins.example.test/catalog.json".to_owned(),
                    trusted_keys: vec![trusted_key],
                    signature_format: Some(SourceSignatureFormat::A2aTaskV1),
                    expected_revision: 0,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        let target = registry
            .prepare_refresh(
                "bridge-source",
                RefreshInput {
                    expected_revision: configured.revision,
                },
            )
            .unwrap();
        let refreshed = registry
            .record_refresh(target, &catalog, "admin-a".to_owned())
            .unwrap();
        let snapshot = refreshed.snapshot.expect("catalog snapshot recorded");
        let source = registry
            .list_sources()
            .unwrap()
            .into_iter()
            .find(|source| source.id == "bridge-source")
            .unwrap();
        let verify_target = registry
            .prepare_verify(
                "bridge-source".to_owned(),
                VerifyInput {
                    plugin_id: id.to_owned(),
                    version: version.to_owned(),
                    expected_source_revision: source.revision,
                    expected_snapshot_revision: snapshot.revision,
                },
            )
            .unwrap();
        let preview = registry
            .record_verify(verify_target, &archive, "admin-a".to_owned())
            .unwrap();
        assert!(
            preview.installable(),
            "fixture preview must be installable (got {:?})",
            preview.verification_state
        );
        let install = registry
            .approve(
                id.to_owned(),
                ApproveInput {
                    source_id: preview.source_id.clone(),
                    version: version.to_owned(),
                    expected_install_revision: 0,
                    expected_preview_revision: preview.preview_revision,
                    acknowledge_unsigned: true,
                    confirm_permission_change: false,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(install.plugin_id, id);
        let enabled = registry
            .enable(
                id.to_owned(),
                VersionActionInput {
                    version: version.to_owned(),
                    expected_revision: install.revision,
                },
                "admin-a".to_owned(),
            )
            .unwrap();
        assert_eq!(enabled.active_version.as_deref(), Some(version));
    }

    /// 真实有脚本安装 → script_inventory 逐条返回，桥接映射后 current/latest 为已安装版本且不冒充未决。
    #[test]
    fn installed_script_flows_through_bridge_as_real_outcome_row() {
        let id = "bridge-fixture-task";
        let version = "1.0.0";
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().join("kv")).unwrap();
        install_task_fixture(&store, dir.path(), id, version);

        // 经真实维护接缝读取：有已安装脚本 → 逐条 outcome。
        let rows =
            crate::plugin_package::script_inventory::installed_script_update_check(&store, true)
                .unwrap();
        assert_eq!(rows.len(), 1, "one installed scheduled_task script");
        let mapped: Vec<ScriptUpdateOutcome> = rows.into_iter().map(from_inventory).collect();
        assert_eq!(mapped[0].id, id);
        assert_eq!(mapped[0].current, version);
        assert_eq!(mapped[0].latest, version);
        assert_eq!(mapped[0].source_label, "bridge-source");
        assert_eq!(
            mapped[0].error, None,
            "fresh approved install is decided, not undecided"
        );
        assert!(!mapped[0].available);
        assert_eq!(
            ScriptCheckAvailability::Ready(mapped),
            ScriptCheckAvailability::Ready(vec![ScriptUpdateOutcome {
                id: id.to_owned(),
                name: id.to_owned(),
                current: version.to_owned(),
                latest: version.to_owned(),
                source_label: "bridge-source".to_owned(),
                available: false,
                error: None,
            }])
        );
    }
}
