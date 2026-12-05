//! 证据归类、硬停判定与统一错误决策（move-only）。

#![allow(dead_code)]

use super::config::{DeclaredErrorPolicy, ErrorPolicyConfig, RuleSource};
use super::rules::{CooldownMode, CooldownScope, ErrorAction, ErrorKind, ErrorRule};
use super::snapshot::{snapshot, ErrorPolicySnapshot};

// ── 证据归类与决策 ───────────────────────────────────────────────────

/// 由上游状态码 + 业务码推断错误大类（对齐参考树 `error_policy_evidence::kind`
/// 的通用部分；provider 专属业务码映射按需在证据层扩展）。
pub fn kind_from_status(status: u16, code: &str) -> ErrorKind {
    if matches!(
        code,
        "insufficient_balance"
            | "balance_insufficient"
            | "billing_hard_limit_reached"
            | "payment_required"
            | "credit_balance_exhausted"
            | "credit_balance_too_low"
    ) || status == 402
    {
        return ErrorKind::Balance;
    }
    if matches!(
        code,
        "quota_exhausted"
            | "quota_exceeded"
            | "insufficient_quota"
            | "usage_limit_reached"
            | "monthly_request_count"
            | "quota_limit_reached"
            | "organization_spend_limit_exceeded"
            | "project_spend_limit_exceeded"
            | "organization_usage_limit_exceeded"
    ) {
        return ErrorKind::Quota;
    }
    if matches!(
        code,
        "account_model_unavailable"
            | "account_model_permissions_unknown"
            | "model_not_available_for_account"
            | "model_not_available"
            | "model_not_found"
            | "unsupported"
            | "no_method"
            | "not_implemented"
            | "route_not_supported"
    ) || status == 501
    {
        return ErrorKind::Unsupported;
    }
    if matches!(
        code,
        "content_policy_violation"
            | "content_filter"
            | "content_blocked"
            | "content_policy_rejected"
            | "prohibited_content"
            | "refusal"
            | "safety"
    ) {
        return ErrorKind::Content;
    }
    if matches!(
        code,
        "context_length_exceeded"
            | "payload_too_large"
            | "invalid_request_error"
            | "invalid_request"
            | "context_window_exceeded"
            | "model_context_window_exceeded"
    ) || matches!(status, 400 | 413 | 422)
    {
        return ErrorKind::BadRequest;
    }
    if status == 429 {
        return ErrorKind::RateLimit;
    }
    if matches!(status, 408 | 500 | 502 | 503 | 504) {
        return ErrorKind::Transient;
    }
    if status == 401 {
        return ErrorKind::Auth;
    }
    ErrorKind::Unknown
}

/// 硬停判据：这些状态/业务码无论策略如何都不应重试或换号。
pub fn hard_stop(status: u16, code: &str) -> bool {
    matches!(status, 403 | 409 | 428 | 499)
        || matches!(
            code,
            "permission_denied"
                | "access_denied"
                | "permission_error"
                | "plugin_busy"
                | "gateway_busy"
                | "account_busy"
                | "plugin_resource_limit"
                | "plugin_trap"
                | "forbidden"
                | "aborted"
                | "cancelled"
        )
}

/// 错误决策（对齐参考树 `ErrorDecision`；`rule_source` 为 beta.8 新增的
/// 规则来源标记，路由记录里展示「插件默认」用）。
#[derive(Clone, Debug)]
pub struct ErrorDecision {
    pub rule: ErrorRule,
    pub rule_source: RuleSource,
    pub kind: ErrorKind,
    pub action: ErrorAction,
    pub scope: CooldownScope,
    pub hard_stop: bool,
    pub exception: bool,
    pub interval_ms: u64,
    pub floor_ms: u64,
    pub model: String,
}

impl ErrorDecision {
    pub fn retries(&self) -> bool {
        !self.hard_stop && self.action == ErrorAction::RetryThenSwitch
    }
    pub fn refreshes(&self) -> bool {
        !self.hard_stop && self.action == ErrorAction::RefreshThenSwitch
    }
    pub fn switches(&self) -> bool {
        !self.hard_stop && self.action != ErrorAction::ReturnError
    }
    pub fn skips_provider(&self) -> bool {
        self.scope == CooldownScope::Provider || self.action == ErrorAction::SwitchProvider
    }
    /// 该决策走「降权沉底」而非硬冷却（对齐 v3.5.1 `ErrorDecision::deprioritizes`）。
    pub fn deprioritizes(&self) -> bool {
        !self.hard_stop && self.rule.cooldown == CooldownMode::Deprioritize
    }
    pub fn cooldown(&self) -> bool {
        // Deprioritize 不阻塞选路，只降权，因此不算「冷却」。
        !self.hard_stop
            && !matches!(
                self.rule.cooldown,
                CooldownMode::None | CooldownMode::Deprioritize
            )
    }
    /// 若该决策要冷却，返回最终生效规则（Protection 模式改写为 backoff 参数）。
    pub fn cooldown_rule(&self, settings: &ErrorPolicyConfig) -> Option<ErrorRule> {
        if !self.cooldown() {
            return None;
        }
        let mut rule = self.rule.clone();
        if rule.cooldown == CooldownMode::Protection {
            if !settings.backoff {
                return None;
            }
            rule.fallback_seconds = settings.backoff_seconds;
            rule.fallback_cap_seconds = settings.backoff_cap_seconds;
            rule.exponential = true;
        }
        Some(rule)
    }
    /// 重试前应等待的毫秒数（≤ 重发间隔 / 上游建议 / 冷却剩余三者取大）。
    pub fn retry_delay(&self, suggested: u64) -> u64 {
        self.interval_ms.max(suggested)
    }
}

/// 用当前进程快照对一次上游失败做决策。
pub fn decide(provider: &str, model: &str, status: u16, code: &str) -> ErrorDecision {
    let snapshot = snapshot();
    let declared = crate::plugin_host::error_rules::for_provider(provider);
    decide_with_declared(&snapshot, &declared, provider, model, status, code)
}

/// 显式指定快照做决策（单测 / 预演用）。
pub fn decide_with(
    snapshot: &ErrorPolicySnapshot,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
) -> ErrorDecision {
    let declared = crate::plugin_host::error_rules::for_provider(provider);
    decide_with_declared(snapshot, &declared, provider, model, status, code)
}

/// 显式指定快照 + 插件申报做决策（三层解析 + 插件识别映射；
/// 对齐参考树 `decide_with_declared`，AIGX 的证据层无上游 body 候选码
/// 集合，只取单一 code）。
pub fn decide_with_declared(
    snapshot: &ErrorPolicySnapshot,
    declared: &DeclaredErrorPolicy,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
) -> ErrorDecision {
    let settings = &snapshot.settings;
    // 1. 插件识别映射优先于状态码推断（上游同样的顺序）。
    let classified = declared
        .classifications
        .iter()
        .find(|entry| {
            entry.statuses.contains(&status)
                || (!code.is_empty() && entry.codes.iter().any(|item| item == code))
        })
        .cloned();
    let mut kind = match &classified {
        Some(entry) => entry.kind,
        None => kind_from_status(status, code),
    };
    // 2. Unknown / 400·403·409 的 BadRequest 用例外与插件规则反推大类。
    if kind == ErrorKind::Unknown
        || (matches!(status, 400 | 403 | 409) && kind == ErrorKind::BadRequest)
    {
        if let Some(inferred) =
            settings.infer_exception_kind(&declared.rules, status, code, provider, model)
        {
            kind = inferred;
        }
    }
    // 3. 三层解析。
    let (resolved, rule_source) =
        settings.resolve_with(&declared.rules, kind, status, code, provider, model);
    let rule = resolved.clone();
    // v3.5.1 起不再按 kind 一刀切拒回：BadRequest/Content 走 v2 默认规则
    // （换提供商 + 降权）。硬停只由状态码/业务码与插件硬停建议决定。
    let stopped = hard_stop(status, code)
        // 插件识别映射的 hard_stop 建议仅对非例外来源生效（用户改过的不被覆盖）。
        || (rule_source != RuleSource::Override && classified.as_ref().is_some_and(|entry| entry.hard_stop));
    let action = if stopped {
        ErrorAction::ReturnError
    } else {
        rule.action
    };
    // 账号/模型维度的 Unsupported 自动升到 Provider 作用域（对齐参考树）。
    let mut scope = rule.scope;
    if kind == ErrorKind::Unsupported && scope == CooldownScope::Auto {
        scope = CooldownScope::Provider;
    }
    // Auto 作用域且无上游建议时采纳插件识别映射的 scope 建议。
    if scope == CooldownScope::Auto {
        if let Some(entry) = classified.as_ref() {
            if let Some(suggested) = entry.scope {
                if suggested != CooldownScope::Auto {
                    scope = suggested;
                }
            }
        }
    }
    if matches!(kind, ErrorKind::Auth | ErrorKind::Balance)
        && scope == CooldownScope::Auto
        && scope != CooldownScope::Provider
    {
        scope = CooldownScope::Account;
    }
    let action = if kind != ErrorKind::Auth && action == ErrorAction::RefreshThenSwitch {
        ErrorAction::ReturnError
    } else {
        action
    };
    let exception = match rule_source {
        RuleSource::Override => true,
        RuleSource::Plugin => false,
        RuleSource::Global => settings.overrides.iter().any(|item| item.id == rule.id),
    };
    ErrorDecision {
        rule,
        rule_source,
        kind,
        action,
        scope,
        hard_stop: stopped,
        exception,
        interval_ms: settings.interval_seconds.saturating_mul(1000),
        floor_ms: if matches!(kind, ErrorKind::RateLimit | ErrorKind::Quota) {
            settings.cooldown_floor_seconds.saturating_mul(1000)
        } else {
            0
        },
        model: model.to_string(),
    }
}

/// 自重试闸门：`Some(false)` = 直接换号（不原地重发）；`Some(true)` = 可原地重发；
/// `None` = 尚未配置统一策略，调用方沿用既有判定。
pub fn self_retry_allowed(status: u16, code: &str) -> Option<bool> {
    let snapshot = snapshot();
    if !snapshot.configured {
        return None;
    }
    let decision = decide_with(&snapshot, "", "", status, code);
    Some(!decision.hard_stop && decision.action == ErrorAction::RetryThenSwitch)
}

/// 换号/换渠道是否应立即进行（`Some(true)` = 可继续尝试其它账号/渠道）。
pub fn should_switch(status: u16, code: &str) -> Option<bool> {
    let snapshot = snapshot();
    if !snapshot.configured {
        return None;
    }
    let decision = decide_with(&snapshot, "", "", status, code);
    Some(decision.switches())
}

/// 冷却下限（秒）：限流/额度类错误的最短冷却；未配置返回 `None`。
pub fn cooldown_floor_seconds(status: u16, code: &str) -> Option<u64> {
    let snapshot = snapshot();
    if !snapshot.configured {
        return None;
    }
    let decision = decide_with(&snapshot, "", "", status, code);
    decision
        .cooldown_rule(&snapshot.settings)
        .map(|rule| rule.fallback_seconds)
        .filter(|secs| *secs > 0)
}

/// 统一策略下的硬冷却时长（秒），对齐 v3.5.1 `account_store::policy_cooldowns::cooldown_entry`：
/// - `exponential`：`fallback_seconds × 2^(strikes-1)`，封顶 `fallback_cap_seconds`
/// - 否则：`fallback_seconds`
/// - 不短于 `floor_seconds`（限流/额度类的最短冷却，见 [`cooldown_floor_seconds`]）
/// - 上游给了 `Retry-After` 时：`Fixed` 取 `max(上游, fallback)`，其余取 `max(上游, floor)`
///
/// `strikes` 用账号的连续失败次数（AIGX 侧即 `consecutive_errors`），与上游
/// 「同一冷却键 1800s 内连续失败则 strike+1」等效。
pub fn policy_cooldown_seconds(
    rule: &ErrorRule,
    floor_seconds: u64,
    strikes: u64,
    upstream_retry_after: Option<u64>,
) -> u64 {
    let strikes = strikes.max(1);
    let delay = if rule.exponential {
        rule.fallback_seconds
            .saturating_mul(1u64 << (strikes - 1).min(30))
            .min(rule.fallback_cap_seconds)
    } else {
        rule.fallback_seconds
    };
    let fallback = delay.max(floor_seconds);
    let secs = match (upstream_retry_after, rule.cooldown) {
        (Some(at), CooldownMode::Fixed) => at.max(fallback),
        (Some(at), _) => at.max(floor_seconds),
        (None, _) => fallback,
    };
    secs.max(1)
}
