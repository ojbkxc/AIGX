//! 配置结构、插件申报结构、校验与三层解析（move-only）。

#![allow(dead_code)]

use serde::{Deserialize, Serialize};

use super::rules::{default_rules, CooldownScope, ErrorAction, ErrorKind, ErrorRule};

/// 「换账号上限」的上界（对齐 Agent2API v3.5.1 `MAX_SWITCHES` = 100）。
///
/// 与转发层单请求尝试上限（[`crate::config::MAX_SWITCH_ATTEMPTS`]）同源：
/// 配置上界比转发层小的话，管理员填了也用不上。
pub const MAX_SWITCHES: u64 = 100;

/// 统一错误处理设置（对齐参考树 `ErrorSettings`）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorPolicyConfig {
    pub resends: u64,
    pub switches: u64,
    pub interval_seconds: u64,
    pub wait_budget_seconds: u64,
    pub cooldown_floor_seconds: u64,
    pub backoff: bool,
    pub backoff_seconds: u64,
    pub backoff_cap_seconds: u64,
    pub sink: bool,
    pub sink_seconds: u64,
    pub breaker: bool,
    pub breaker_failures: u64,
    pub breaker_seconds: u64,
    pub breaker_successes: u64,
    pub rules: Vec<ErrorRule>,
    pub overrides: Vec<ErrorRule>,
}

impl Default for ErrorPolicyConfig {
    fn default() -> Self {
        Self {
            resends: 3,
            switches: crate::config::DEFAULT_RETRY_SWITCH_COUNT as u64,
            interval_seconds: 5,
            wait_budget_seconds: 30,
            cooldown_floor_seconds: 30,
            backoff: true,
            backoff_seconds: 30,
            backoff_cap_seconds: 300,
            sink: true,
            sink_seconds: 1800,
            breaker: false,
            breaker_failures: 5,
            breaker_seconds: 60,
            breaker_successes: 2,
            rules: default_rules(),
            overrides: Vec::new(),
        }
    }
}

// ── 插件申报的错误规则（对齐参考树 `PluginErrorRule` / `DeclaredErrorPolicy`）──

/// 规则来源：`override`（用户例外）> `plugin`（插件申报默认）> `global`（全局）。
/// 对齐参考树 `RuleSource`（snake_case 序列化，路由记录用）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleSource {
    Override,
    Plugin,
    Global,
}

/// 插件在 `init` 握手里申报的一条错误规则（对齐参考树 `PluginErrorRule`）。
///
/// `rule.id` 是网关侧规范化 id（`plugin:{provider}:{本地 id}`）；
/// `plugin_rule_id` 保留插件本地 id（用户界面显示 / 例外对齐用）；`reason`
/// 是插件给的说明文字。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginErrorRule {
    #[serde(flatten)]
    pub rule: ErrorRule,
    pub plugin_rule_id: String,
    #[serde(default)]
    pub reason: String,
}

/// 插件申报的「错误识别映射」：状态码/业务码 → 错误大类（含作用域与
/// hard-stop 建议）。对齐参考树 `PluginErrorClassification`。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PluginErrorClassification {
    pub kind: ErrorKind,
    pub statuses: Vec<u16>,
    pub codes: Vec<String>,
    pub scope: Option<CooldownScope>,
    pub hard_stop: bool,
}

/// 一个 provider 的插件申报快照：规则 + 识别映射。
/// 对齐参考树 `DeclaredErrorPolicy`（`Default` = 两边都空）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DeclaredErrorPolicy {
    pub rules: Vec<PluginErrorRule>,
    pub classifications: Vec<PluginErrorClassification>,
}

impl ErrorPolicyConfig {
    /// 校验（区间 + 唯一性 + 语义约束），与参考树 `validate` 同口径。
    pub fn validate(&self) -> Result<(), String> {
        let bounds = [
            (self.resends, 0, 10, "原账号重发次数"),
            (self.switches, 0, MAX_SWITCHES, "换账号上限"),
            (self.interval_seconds, 0, 300, "重发间隔"),
            (self.wait_budget_seconds, 0, 300, "累计等待上限"),
            (self.cooldown_floor_seconds, 1, 60, "最短冷却"),
            (self.backoff_seconds, 1, 3600, "首次失败休息"),
            (
                self.backoff_cap_seconds,
                self.backoff_seconds,
                3600,
                "最长失败休息",
            ),
            (self.sink_seconds, 30, 3600, "降低优先级时长"),
            (self.breaker_failures, 1, 20, "连续失败阈值"),
            (self.breaker_seconds, 10, 600, "连续失败保护时长"),
            (self.breaker_successes, 1, 10, "恢复成功次数"),
        ];
        for (value, min, max, name) in bounds {
            if !(min..=max).contains(&value) {
                return Err(format!("{name}必须是 {min}–{max} 的整数"));
            }
        }
        if self.rules.len() != 9 || self.overrides.len() > 200 {
            return Err("全局错误规则必须完整，提供商例外最多 200 条".into());
        }
        let mut ids = std::collections::HashSet::new();
        let mut kinds = std::collections::HashSet::new();
        for (rule, global) in self
            .rules
            .iter()
            .map(|rule| (rule, true))
            .chain(self.overrides.iter().map(|rule| (rule, false)))
        {
            for (text, max, name) in [
                (&rule.id, 128, "规则标识"),
                (&rule.name, 100, "规则名称"),
                (&rule.provider, 256, "提供商"),
                (&rule.model, 256, "模型"),
                (&rule.code, 256, "业务码"),
            ] {
                if text.len() > max || text.chars().any(char::is_control) || text.trim() != text {
                    return Err(format!("{name}包含空白、控制字符或超过长度上限"));
                }
            }
            if rule.id.is_empty()
                || rule.name.is_empty()
                || rule.provider.is_empty()
                || !ids.insert(&rule.id)
            {
                return Err("规则标识、名称或提供商为空，或规则标识重复".into());
            }
            if global
                && (rule.id != rule.kind.id()
                    || !rule.enabled
                    || !kinds.insert(rule.kind.id())
                    || rule.provider != "*"
                    || !rule.model.is_empty()
                    || !rule.code.is_empty()
                    || !rule.extra_kinds.is_empty()
                    || rule.resends.is_some()
                    || rule.interval_seconds.is_some())
            {
                return Err(
                    "全局规则按错误类型唯一，提供商、模型、业务码与单独重发条件请使用例外规则"
                        .into(),
                );
            }
            if rule.extra_kinds.len() > 4 {
                return Err("附加错误类型最多 4 项".into());
            }
            let mut seen_extra = std::collections::HashSet::new();
            for extra in &rule.extra_kinds {
                if *extra == rule.kind || !seen_extra.insert(extra.id()) {
                    return Err("附加错误类型不能重复或与主错误类型相同".into());
                }
            }
            if let Some(resends) = rule.resends {
                if !(0..=10).contains(&resends) {
                    return Err("规则单独重发次数必须是 0–10 的整数".into());
                }
            }
            if let Some(interval) = rule.interval_seconds {
                if !(0..=300).contains(&interval) {
                    return Err("规则单独重发间隔必须是 0–300 的整数".into());
                }
            }
            if rule.statuses.len() > 50
                || rule
                    .statuses
                    .iter()
                    .any(|status| !(400..600).contains(status))
            {
                return Err("错误状态码必须在 400–599 范围，最多 50 项".into());
            }
            if !(1..=86400).contains(&rule.fallback_seconds)
                || !(rule.fallback_seconds..=86400).contains(&rule.fallback_cap_seconds)
            {
                return Err("冷却时间必须在 1–86400 秒范围，上限不能短于首次时间".into());
            }
            if rule.kind != ErrorKind::Auth && rule.action == ErrorAction::RefreshThenSwitch {
                return Err("仅登录失效规则可以使用凭证续期".into());
            }
            // v3.5.1 取消了「BadRequest/Content 必须 ReturnError」的约束：
            // v2 默认规则把它们改成换提供商 + 降权（不直接拒回），约束若还在，
            // 默认配置自己就校验不过。
            if rule.kind == ErrorKind::Unknown && global && !rule.enabled {
                return Err("其他错误的兜底规则不能关闭".into());
            }
        }
        Ok(())
    }

    /// 按错误类型 + 条件解析命中的规则：例外优先 → 全局同类 → 兜底 Unknown。
    pub fn resolve(
        &self,
        kind: ErrorKind,
        status: u16,
        code: &str,
        provider: &str,
        model: &str,
    ) -> &ErrorRule {
        self.resolve_with(&[], kind, status, code, provider, model)
            .0
    }

    /// 三层解析（对齐参考树 `resolve_with`）：
    /// 用户例外（override）→ 插件申报默认（plugin）→ 全局同类 → 兜底 Unknown。
    ///
    /// 插件层取**特异性最高**的命中（model > code > statuses 三元评分），
    /// 且被同 id 用户例外屏蔽的插件规则不参与（用户改过的优先）。
    /// 返回命中的规则与来源（路由记录 / 「插件默认」标签用）。
    pub fn resolve_with<'a>(
        &'a self,
        plugin_rules: &'a [PluginErrorRule],
        kind: ErrorKind,
        status: u16,
        code: &str,
        provider: &str,
        model: &str,
    ) -> (&'a ErrorRule, RuleSource) {
        if let Some(rule) = self.overrides.iter().find(|rule| {
            rule.matches_kind(kind) && rule_matches_condition(rule, status, code, provider, model)
        }) {
            return (rule, RuleSource::Override);
        }
        let overridden = |id: &str| self.overrides.iter().any(|over| over.id == id);
        let mut best: Option<&PluginErrorRule> = None;
        let mut best_score = (false, false, false);
        for item in plugin_rules {
            let rule = &item.rule;
            if !rule.matches_kind(kind) || overridden(&rule.id) || overridden(&item.plugin_rule_id)
            {
                continue;
            }
            if !rule_matches_condition(rule, status, code, provider, model) {
                continue;
            }
            let score = (
                !rule.model.is_empty(),
                !rule.code.is_empty(),
                !rule.statuses.is_empty(),
            );
            if best.is_none() || score > best_score {
                best = Some(item);
                best_score = score;
            }
        }
        if let Some(item) = best {
            return (&item.rule, RuleSource::Plugin);
        }
        let global = self
            .rules
            .iter()
            .find(|rule| rule.enabled && rule.kind == kind)
            .or_else(|| {
                self.rules
                    .iter()
                    .find(|rule| rule.kind == ErrorKind::Unknown)
            })
            .unwrap_or(&self.rules[0]);
        (global, RuleSource::Global)
    }

    /// 未识别错误（Unknown / 400·403·409 的 BadRequest）从例外与插件规则里
    /// 反推错误大类（对齐参考树 `infer_exception_kind`）：只看「带 code 或
    /// statuses 条件」的规则，返回其 kind。
    pub fn infer_exception_kind(
        &self,
        plugin_rules: &[PluginErrorRule],
        status: u16,
        code: &str,
        provider: &str,
        model: &str,
    ) -> Option<ErrorKind> {
        if let Some(rule) = self.overrides.iter().find(|rule| {
            rule.provider == provider
                && (!rule.code.is_empty() || !rule.statuses.is_empty())
                && rule_matches_condition(rule, status, code, provider, model)
        }) {
            return Some(rule.kind);
        }
        let overridden = |id: &str| self.overrides.iter().any(|over| over.id == id);
        let mut best: Option<&PluginErrorRule> = None;
        let mut best_score = (false, false, false);
        for item in plugin_rules {
            let rule = &item.rule;
            if rule.provider != provider
                || (rule.code.is_empty() && rule.statuses.is_empty())
                || overridden(&rule.id)
                || overridden(&item.plugin_rule_id)
                || !rule_matches_condition(rule, status, code, provider, model)
            {
                continue;
            }
            let score = (
                !rule.model.is_empty(),
                !rule.code.is_empty(),
                !rule.statuses.is_empty(),
            );
            if best.is_none() || score > best_score {
                best = Some(item);
                best_score = score;
            }
        }
        best.map(|item| item.rule.kind)
    }
}

/// 条件命中判定（对齐参考树 `matches_condition`；`enabled` 在 override 层
/// 由调用方逐层短路，插件层在此统一判）。
fn rule_matches_condition(
    rule: &ErrorRule,
    status: u16,
    code: &str,
    provider: &str,
    model: &str,
) -> bool {
    rule.enabled
        && (rule.provider == "*" || rule.provider == provider)
        && (rule.model.is_empty() || rule.model == model)
        && (rule.code.is_empty() || rule.code == code)
        && (rule.statuses.is_empty() || rule.statuses.contains(&status))
}
