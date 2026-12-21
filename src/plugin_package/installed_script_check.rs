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
mod bridge_tests {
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
}
