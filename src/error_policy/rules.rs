//! 错误大类/动作/冷却枚举、[`ErrorRule`] 规则结构与默认规则表（move-only）。

#![allow(dead_code)]

use serde::{Deserialize, Serialize};

use super::config::ErrorPolicyConfig;

// ── 枚举 ─────────────────────────────────────────────────────────────

/// 错误大类（对齐参考树 `ErrorKind`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    RateLimit,
    Quota,
    Auth,
    Balance,
    Transient,
    Unsupported,
    BadRequest,
    Content,
    Unknown,
}

impl ErrorKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::RateLimit => "rate_limit",
            Self::Quota => "quota",
            Self::Auth => "auth",
            Self::Balance => "balance",
            Self::Transient => "transient",
            Self::Unsupported => "unsupported",
            Self::BadRequest => "bad_request",
            Self::Content => "content",
            Self::Unknown => "unknown",
        }
    }
}

/// 命中错误后的动作。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorAction {
    SwitchAccount,
    RetryThenSwitch,
    RefreshThenSwitch,
    SwitchProvider,
    ReturnError,
}

/// 冷却模式。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CooldownMode {
    Upstream,
    Fixed,
    Protection,
    /// 不进入硬冷却，只把该账号/提供商/模型「降权」排到候选队尾
    /// （对齐 v3.5.1 `CooldownMode::Deprioritize`）。窗口到点自动恢复，
    /// 成功转发一次也提前恢复。
    Deprioritize,
    None,
}

/// 冷却作用域。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CooldownScope {
    Auto,
    Model,
    Account,
    Provider,
}

// ── 规则与设置 ───────────────────────────────────────────────────────

/// 单条错误规则（对齐参考树 `ErrorRule`，含 v3.7.4 的 `extraKinds` /
/// 规则级 `resends` / `intervalSeconds`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRule {
    pub id: String,
    pub name: String,
    pub kind: ErrorKind,
    /// 附加错误类型：同一条规则可同时命中多个大类（如 429 规则同时涵盖
    /// 限流与额度耗尽，对齐 v3.7.4 `ErrorRule::matches_kind`）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_kinds: Vec<ErrorKind>,
    #[serde(default)]
    pub statuses: Vec<u16>,
    #[serde(default)]
    pub code: String,
    #[serde(default = "all_providers")]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    pub action: ErrorAction,
    /// 规则级原账号重发次数（`None` = 跟随全局设置）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resends: Option<u64>,
    /// 规则级重发间隔秒数（`None` = 跟随全局设置）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_seconds: Option<u64>,
    pub cooldown: CooldownMode,
    pub fallback_seconds: u64,
    #[serde(default)]
    pub exponential: bool,
    pub fallback_cap_seconds: u64,
    pub scope: CooldownScope,
}

impl ErrorRule {
    /// 该规则是否覆盖某个错误大类（主类型或附加类型）。
    pub fn matches_kind(&self, kind: ErrorKind) -> bool {
        self.kind == kind || self.extra_kinds.contains(&kind)
    }
}

fn all_providers() -> String {
    "*".into()
}
fn enabled() -> bool {
    true
}

/// 9 条全局默认规则（与 v3.7.4 `default_rules` 逐条一致）。
pub fn default_rules() -> Vec<ErrorRule> {
    use CooldownMode::*;
    use ErrorAction::*;
    use ErrorKind::*;
    let rule = |kind: ErrorKind,
                name: &str,
                statuses: &[u16],
                action,
                cooldown,
                fallback_seconds,
                exponential,
                fallback_cap_seconds,
                scope| ErrorRule {
        id: kind.id().into(),
        name: name.into(),
        kind,
        extra_kinds: Vec::new(),
        statuses: statuses.to_vec(),
        code: String::new(),
        provider: "*".into(),
        model: String::new(),
        enabled: true,
        action,
        cooldown,
        resends: Option::<u64>::None,
        interval_seconds: Option::<u64>::None,
        fallback_seconds,
        exponential,
        fallback_cap_seconds,
        scope,
    };
    vec![
        rule(
            RateLimit,
            "请求限流",
            &[429],
            SwitchAccount,
            Upstream,
            60,
            false,
            1800,
            CooldownScope::Auto,
        ),
        rule(
            Quota,
            "额度耗尽",
            &[429],
            SwitchAccount,
            Upstream,
            600,
            true,
            1800,
            CooldownScope::Auto,
        ),
        rule(
            Auth,
            "登录失效",
            &[401],
            RefreshThenSwitch,
            Fixed,
            300,
            true,
            1800,
            CooldownScope::Account,
        ),
        rule(
            Balance,
            "余额不足",
            &[402],
            SwitchAccount,
            Upstream,
            600,
            true,
            21_600,
            CooldownScope::Account,
        ),
        rule(
            Transient,
            "连接或服务异常",
            &[408, 500, 502, 503, 504],
            RetryThenSwitch,
            Protection,
            60,
            false,
            1800,
            CooldownScope::Auto,
        ),
        rule(
            Unsupported,
            "能力不支持",
            &[501],
            SwitchProvider,
            Deprioritize,
            1800,
            false,
            1800,
            CooldownScope::Auto,
        ),
        rule(
            BadRequest,
            "请求有误",
            &[400, 413, 422],
            SwitchProvider,
            Deprioritize,
            1800,
            false,
            1800,
            CooldownScope::Auto,
        ),
        rule(
            Content,
            "内容被拒绝",
            &[],
            SwitchProvider,
            Deprioritize,
            1800,
            false,
            1800,
            CooldownScope::Provider,
        ),
        rule(
            Unknown,
            "其他错误",
            &[],
            SwitchAccount,
            Deprioritize,
            1800,
            false,
            1800,
            CooldownScope::Auto,
        ),
    ]
}

/// v3.5.1 的 v2「余额不足」默认规则（对齐 v3.7.4 `v2_default_balance_rule`）。
///
/// 仅用于 v2→v3.7.4 迁移判据：用户没改过的余额不足规则可以安全升级到
/// `default_rules` 里的最新版本（指数退避 + 6 小时上限）。
pub fn v2_default_balance_rule() -> ErrorRule {
    ErrorRule {
        id: ErrorKind::Balance.id().into(),
        name: "余额不足".into(),
        kind: ErrorKind::Balance,
        extra_kinds: Vec::new(),
        statuses: vec![402],
        code: String::new(),
        provider: "*".into(),
        model: String::new(),
        enabled: true,
        action: ErrorAction::SwitchAccount,
        resends: None,
        interval_seconds: None,
        cooldown: CooldownMode::Upstream,
        fallback_seconds: 600,
        exponential: false,
        fallback_cap_seconds: 1800,
        scope: CooldownScope::Account,
    }
}

/// v1 时代的 9 条默认规则（对齐 v3.5.1 `v1_default_rules`，仅供 v1→v2 迁移判据）。
///
/// 判据：某条全局规则若与这里逐字段相等，说明用户没改过它，可以安全升级到
/// [`default_rules`]（v2）；改过的规则保持原样，避免覆盖用户配置。
pub fn v1_default_rules() -> Vec<ErrorRule> {
    use CooldownMode::*;
    use ErrorAction::*;
    use ErrorKind::*;
    let rule = |kind: ErrorKind,
                name: &str,
                statuses: &[u16],
                action,
                cooldown,
                fallback_seconds,
                exponential,
                scope| ErrorRule {
        id: kind.id().into(),
        name: name.into(),
        kind,
        extra_kinds: Vec::new(),
        statuses: statuses.to_vec(),
        code: String::new(),
        provider: "*".into(),
        model: String::new(),
        enabled: true,
        action,
        resends: Option::<u64>::None,
        interval_seconds: Option::<u64>::None,
        cooldown,
        fallback_seconds,
        exponential,
        fallback_cap_seconds: 1800,
        scope,
    };
    vec![
        rule(
            RateLimit,
            "请求限流",
            &[429],
            SwitchAccount,
            Upstream,
            60,
            false,
            CooldownScope::Auto,
        ),
        rule(
            Quota,
            "额度耗尽",
            &[429],
            SwitchAccount,
            Upstream,
            600,
            true,
            CooldownScope::Auto,
        ),
        rule(
            Auth,
            "登录失效",
            &[401],
            RefreshThenSwitch,
            None,
            60,
            false,
            CooldownScope::Account,
        ),
        rule(
            Balance,
            "余额不足",
            &[402],
            SwitchAccount,
            Upstream,
            600,
            false,
            CooldownScope::Account,
        ),
        rule(
            Transient,
            "连接或服务异常",
            &[408, 500, 502, 503, 504],
            RetryThenSwitch,
            Protection,
            60,
            false,
            CooldownScope::Auto,
        ),
        rule(
            Unsupported,
            "能力不支持",
            &[501],
            SwitchProvider,
            None,
            60,
            false,
            CooldownScope::Auto,
        ),
        rule(
            BadRequest,
            "请求有误",
            &[400, 413, 422],
            ReturnError,
            None,
            60,
            false,
            CooldownScope::Model,
        ),
        rule(
            Content,
            "内容被拒绝",
            &[],
            ReturnError,
            None,
            60,
            false,
            CooldownScope::Model,
        ),
        rule(
            Unknown,
            "其他错误",
            &[],
            ReturnError,
            None,
            60,
            false,
            CooldownScope::Auto,
        ),
    ]
}

/// v1→v3.7.4 内存迁移（对齐 v3.7.4 `migrate_untouched_v1_defaults`）。
///
/// 只升级「逐字段仍等于 v1 默认值」的全局规则，以及仍等于 v2 默认值的
/// 「余额不足」规则（v3.7.4 改为指数退避 + 6 小时上限）；用户改过的不动。
/// 幂等：升级后规则已等于最新默认，不再满足迁移判据。
pub fn migrate_untouched_v1_defaults(settings: &mut ErrorPolicyConfig) {
    let v1 = v1_default_rules();
    let v2_balance = v2_default_balance_rule();
    let latest = default_rules();
    for rule in &mut settings.rules {
        if let Some(next) = latest.iter().find(|item| item.kind == rule.kind) {
            let matches_v1 = v1
                .iter()
                .find(|item| item.kind == rule.kind)
                .is_some_and(|old| *rule == *old);
            let matches_v2_balance = rule.kind == ErrorKind::Balance && *rule == v2_balance;
            if matches_v1 || matches_v2_balance {
                *rule = next.clone();
            }
        }
    }
}
