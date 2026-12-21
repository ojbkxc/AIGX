//! 已安装脚本插件更新检查的契约（自动维护 ↔ 插件中心运行时）。
//!
//! 自动维护的「已安装脚本更新检查」任务（`installedScriptCheck`）需要一份
//! **真实**的已安装脚本插件清单才能检查更新。清单由插件中心运行时
//! （任务 #31 / provider-plugins）落地；在该运行时提供真实注册表之前，
//! 本模块如实返回 [`ScriptCheckAvailability::NotConnected`]，由维护任务记一条
//! 「未接入」的跳过明细 —— 绝不伪造条目、版本号或数量。
//!
//! ── 接入约定（对齐 Agent2API `script::refresh_update_outcomes` 的 outcome 形状）──
//! 插件中心运行时落地后，只需把 [`check_installed_scripts`] 接到真实清单/注册表：
//!   * `id`：脚本插件包 id
//!   * `name`：展示名
//!   * `current`：已安装版本
//!   * `latest`：清单中的最新版本（未知时为空串）
//!   * `source_label`：来源标签（官网 / GitHub 等）
//!   * `available`：是否有可更新版本（`true` = 有新版本）
//!   * `error`：检查失败原因（`Some` = 该插件检查失败）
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

/// 检查已安装脚本插件是否有更新。
///
/// 当前 AIGX 尚无脚本插件安装注册表（插件中心运行时未落地）→ `NotConnected`。
/// 组 6 落地真实安装清单后在此接线。
pub(crate) async fn check_installed_scripts(
    _state: &crate::api::openai::AppState,
) -> Result<ScriptCheckAvailability, String> {
    Ok(ScriptCheckAvailability::NotConnected)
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
