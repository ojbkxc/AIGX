//! 间隔型定时任务的配置形状与键名常量（移植自 Agent2API `config/types.rs`）。
//!
//! ── 两类任务（区别是**谁来执行**，不是可配性）─────────────────
//!   - `Runner::Backend`：账号凭证维护、模型目录刷新、软件版本检查、原生目录检查、喜鹊清单刷新、
//!     已安装脚本更新检查。后端循环执行。
//!   - `Runner::Frontend`：日志页 / 请求日志页 / 报表页自动刷新。定时器长在页面。
//!
//! ── 配置存哪 ───────────────────────────────────────────────
//! 九条任务的开关与间隔整份存进 `AppConfig.scheduled_tasks`（TOML，随配置持久化），
//! 不在 KV 里另存一份 —— 配置是「用户意图」，状态（上次执行 / 冷却）才是「运行记录」。

use serde::{Deserialize, Serialize};

/// 整份定时任务配置在 `AppConfig` 里的键（仅文档用途，实际由 `AppConfig.scheduled_tasks` 承载）。
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub const KEY_SCHEDULED_TASKS: &str = "scheduledTasks";

/// 账号凭证自动维护（后端任务）：刷新已过期或临期的插件账号凭证。
pub const KEY_CREDENTIAL_MAINTENANCE: &str = "credentialMaintenance";
/// 模型目录刷新（后端任务）。
pub const KEY_MODEL_REFRESH: &str = "modelRefresh";
/// 日志页自动刷新（前端任务）。
pub const KEY_LOGS_AUTO_REFRESH: &str = "logsAutoRefresh";
/// 请求日志页自动刷新（前端任务）。
pub const KEY_REQUESTS_AUTO_REFRESH: &str = "requestsAutoRefresh";
/// 报表自动刷新（前端任务）。
pub const KEY_REPORT_AUTO_REFRESH: &str = "reportAutoRefresh";
/// 软件版本检查（后端任务）。
pub const KEY_UPDATE_CHECK: &str = "updateCheck";
/// 原生插件目录检查（后端任务）：只刷新目录快照并检查更新，不自动升级。
pub const KEY_PLUGIN_CATALOG_CHECK: &str = "pluginCatalogCheck";
/// 喜鹊（Magpie）社区插件清单刷新（后端任务）：只刷新清单并报告数量。
pub const KEY_MAGPIE_PLUGIN_CHECK: &str = "magpiePluginCheck";
/// 已安装脚本插件更新检查（后端任务）：依赖脚本安装清单（插件中心运行时提供）；
/// 尚未接入清单时如实返回「未接入」，不伪造条目。
pub const KEY_INSTALLED_SCRIPT_CHECK: &str = "installedScriptCheck";

/// 模型目录刷新默认间隔（分钟）。
///
/// AIGX 只做 models.dev 元数据刷新（能力位 + 思考档位），上游变化不频繁，
/// 默认一天一次足够；Agent2API 的 60 分钟是为「模型上下架频繁」的桌面场景设的。
pub const DEFAULT_MODEL_REFRESH_MINUTES: i64 = 1440;

/// 账号凭证自动维护默认间隔（分钟），与 A2A `DEFAULT_CREDENTIAL_MAINTENANCE_MINUTES` 一致。
pub const DEFAULT_CREDENTIAL_MAINTENANCE_MINUTES: i64 = 10;

/// 日志页自动刷新默认间隔（秒）。
pub const DEFAULT_LOGS_AUTO_REFRESH_SECONDS: i64 = 1;
/// 请求日志页自动刷新默认间隔（秒）。
pub const DEFAULT_REQUESTS_AUTO_REFRESH_SECONDS: i64 = 1;
/// 报表自动刷新默认间隔（秒）。
pub const DEFAULT_REPORT_AUTO_REFRESH_SECONDS: i64 = 1;

/// 软件版本检查默认间隔（分钟）。
pub const DEFAULT_UPDATE_CHECK_MINUTES: i64 = 20;

/// 插件目录检查默认间隔（分钟）。插件源更新不频繁，默认 6 小时一次。
pub const DEFAULT_PLUGIN_CATALOG_CHECK_MINUTES: i64 = 360;

/// 喜鹊（Magpie）社区插件清单刷新默认间隔（分钟）。官网清单变化不频繁，默认 6 小时一次。
pub const DEFAULT_MAGPIE_PLUGIN_CHECK_MINUTES: i64 = 360;

/// 已安装脚本插件更新检查默认间隔（分钟）。与喜鹊清单刷新同档。
pub const DEFAULT_INSTALLED_SCRIPT_CHECK_MINUTES: i64 = 360;

/// 后端任务间隔下限（分钟）。
pub const INTERVAL_MIN_MINUTES: i64 = 1;
/// 后端任务间隔上限（分钟）。
pub const INTERVAL_MAX_MINUTES: i64 = 1440;
/// 前端任务间隔下限（秒）。
pub const INTERVAL_MIN_SECONDS: i64 = 1;
/// 前端任务间隔上限（秒）。
pub const INTERVAL_MAX_SECONDS: i64 = 600;

/// 一条间隔型任务的开关与间隔。
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct IntervalTask {
    /// 是否启用。
    pub enabled: bool,
    /// 间隔（单位见 `TaskDef.unit`）。
    pub interval: i64,
}

/// 插件目录检查的检查模式：`custom` 用自身开关/间隔；`follow` 跟随「软件版本检查」计划
/// （对齐 Agent2API v3.7.4 `pluginCatalogCheck.checkMode`）。
pub const CHECK_MODE_CUSTOM: &str = "custom";
pub const CHECK_MODE_FOLLOW: &str = "follow";

fn default_plugin_catalog_check_mode() -> String {
    CHECK_MODE_CUSTOM.to_string()
}

/// 九条间隔型任务的配置整份（随 `AppConfig` 持久化）。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ScheduledSettings {
    /// 账号凭证自动维护（后端）：只刷新过期或临期的凭证。
    pub credential_maintenance: IntervalTask,
    /// 模型目录刷新（后端）。
    pub model_refresh: IntervalTask,
    /// 软件版本检查（后端）。
    pub update_check: IntervalTask,
    /// 原生插件目录检查（后端）：只检查并报告可更新，不自动升级。
    pub plugin_catalog_check: IntervalTask,
    /// 插件目录检查的模式：`custom`（默认，使用 plugin_catalog_check 的开关/间隔）
    /// 或 `follow`（跟随 update_check 的开关/间隔）。
    pub plugin_catalog_check_mode: String,
    /// Magpie 社区插件清单检查（后端）：只刷新清单，不安装脚本插件。
    pub magpie_plugin_check: IntervalTask,
    /// 已安装脚本插件更新检查（后端）：依赖脚本安装清单，未接入时如实报告未接入。
    pub installed_script_check: IntervalTask,
    /// 日志页自动刷新（前端）。
    pub logs_auto_refresh: IntervalTask,
    /// 请求日志页自动刷新（前端）。
    pub requests_auto_refresh: IntervalTask,
    /// 报表自动刷新（前端）。
    pub report_auto_refresh: IntervalTask,
}

impl Default for ScheduledSettings {
    fn default() -> Self {
        Self {
            credential_maintenance: IntervalTask {
                enabled: true,
                interval: DEFAULT_CREDENTIAL_MAINTENANCE_MINUTES,
            },
            model_refresh: IntervalTask {
                enabled: true,
                interval: DEFAULT_MODEL_REFRESH_MINUTES,
            },
            update_check: IntervalTask {
                enabled: true,
                interval: DEFAULT_UPDATE_CHECK_MINUTES,
            },
            plugin_catalog_check: IntervalTask {
                enabled: true,
                interval: DEFAULT_PLUGIN_CATALOG_CHECK_MINUTES,
            },
            plugin_catalog_check_mode: default_plugin_catalog_check_mode(),
            magpie_plugin_check: IntervalTask {
                enabled: true,
                interval: DEFAULT_MAGPIE_PLUGIN_CHECK_MINUTES,
            },
            installed_script_check: IntervalTask {
                enabled: true,
                interval: DEFAULT_INSTALLED_SCRIPT_CHECK_MINUTES,
            },
            logs_auto_refresh: IntervalTask {
                enabled: true,
                interval: DEFAULT_LOGS_AUTO_REFRESH_SECONDS,
            },
            requests_auto_refresh: IntervalTask {
                enabled: true,
                interval: DEFAULT_REQUESTS_AUTO_REFRESH_SECONDS,
            },
            report_auto_refresh: IntervalTask {
                enabled: true,
                interval: DEFAULT_REPORT_AUTO_REFRESH_SECONDS,
            },
        }
    }
}

/// 改一条任务的 patch：只传要改的字段（`None` = 不改）。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IntervalTaskPatch {
    /// 是否启用（`None` = 不改）。
    pub enabled: Option<bool>,
    /// 间隔（`None` = 不改）。
    pub interval: Option<i64>,
    /// 检查模式（老前端契约字段：当前版本不支持，传入会被拒绝）。
    pub check_mode: Option<String>,
    /// 是否随检查自动更新（当前版本不支持自动升级，传 `true` 会被拒绝）。
    pub auto_update: Option<bool>,
}
