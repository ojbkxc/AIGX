//! 已安装脚本插件更新检查的契约（自动维护 ↔ 插件中心运行时）。
//!
//! 自动维护的「已安装脚本更新检查」任务（`installedScriptCheck`）需要一份
//! **真实**的已安装脚本插件清单才能检查更新。清单由插件中心运行时
//! （任务 #31 / provider-plugins）落地；在该运行时提供真实注册表之前，
//! 本模块如实返回 [`ScriptCheckAvailability::NotConnected`]，由维护任务记一条
//! 「未接入」的跳过明细 —— 绝不伪造条目、版本号或数量。
//!
//! ── 接入约定（与组 6 provider-plugins 约定的共享函数，无 HTTP 端点）──
//!
//! 组 6 在 `crate::plugin_package::script_inventory` 落地（复用
//! `center::Registry::new(store)` 的真实安装记录 + 更新评估）：
//!
//! * `installed_scripts(store: &FileStore) -> anyhow::Result<Vec<InstalledScript>>`
//! * `installed_script_update_check(store: &FileStore, manual: bool) -> anyhow::Result<Vec<ScriptUpdateOutcome>>`
//!
//! `manual = true` 先触发目录刷新评估再读；`false` 只读当前评估快照；单条评估失败
//! 写进该条 `error`；registry 整体不可用 → `Err`；无脚本安装 → `Ok(vec![])`。
//! 字段与下面的 [`ScriptUpdateOutcome`] 一致（id / name / current / latest /
//! source_label / available / error）。组 6 分支落地后只需把
//! [`check_installed_scripts`] 改调该函数并映射 `Ok` → `Ready`、`Err` → 失败。
//!
//! 其余字段口径（对齐 Agent2API `script::refresh_update_outcomes` 的 outcome 形状）：
//!
//! * `id`：脚本插件包 id
//! * `name`：展示名
//! * `current`：已安装版本
//! * `latest`：清单中的最新版本（未知时为空串）
//! * `source_label`：来源标签（官网 / GitHub 等）
//! * `available`：是否有可更新版本（`true` = 有新版本）
//! * `error`：检查失败原因（`Some` = 该插件检查失败）
//!
//! 返回 `Ok(ScriptCheckAvailability::Ready(vec![]))` 表示已接入但确实没有已安装
//! 脚本插件（维护明细显示「无已安装脚本」）；`Err(..)` 表示清单读取失败（明细
//! 记失败，不冒充「已是最新」）。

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

/// 真实清单读取口（`None` = 尚未接入）。
///
/// 组 6 的 `crate::plugin_package::script_inventory::installed_script_update_check(store, manual)`
/// 合入 `main` 后，把这里改成在 `spawn_blocking` 里调用它并把结果包成 `Some(...)`；
/// 其余代码无需改动。
fn read_installed_script_outcomes() -> Option<Result<Vec<ScriptUpdateOutcome>, String>> {
    None
}

/// 检查已安装脚本插件是否有更新。
///
/// 当前清单提供者尚未接入（插件中心运行时 #31 未合入 `main`）→ `NotConnected`；
/// 接入后走 `Ready(outcomes)`（空列表表示已接入但确实没有已安装脚本插件）。
pub(crate) async fn check_installed_scripts(
    _state: &crate::api::openai::AppState,
) -> Result<ScriptCheckAvailability, String> {
    match read_installed_script_outcomes() {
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
