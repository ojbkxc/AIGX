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
            | "insufficient_user_quota"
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

/// 证据层正文扫描的字符上限（对齐 A2A `error_policy_evidence::balance_message_signal`
/// 的 4096 字符截断）：上游错误体可能夹带整段 HTML/日志，只扫描前 4096 字符，
/// 避免一次异常大包拖慢决策路径。
const EVIDENCE_SCAN_MAX_CHARS: usize = 4096;

/// 「余额不足」信号：识别 429 外壳内嵌 402 的余额/欠费措辞（对齐 A2A
/// `error_policy_evidence::balance_message_signal`）。
///
/// 输入是业务码与错误正文（任取其一，缺失传空串）。先排除**否定措辞**
/// （"not insufficient" 等）与**限流措辞**（"rate limit" / "too many requests" /
/// "requests per minute" 等），再匹配余额措辞——否则真正的限流错误会被误升成
/// 余额类，账号被写进长冷却。
pub fn balance_message_signal(code: &str, message: &str) -> bool {
    if code.is_empty() && message.is_empty() {
        return false;
    }
    let combined: String = format!("{code} {message}")
        .chars()
        .take(EVIDENCE_SCAN_MAX_CHARS)
        .collect();
    let lower = combined.to_lowercase();
    // 否定措辞优先：正文说「不是余额不足」时不能按余额不足处理。
    if [
        "不是余额不足",
        "非余额不足",
        "并非余额不足",
        "不是积分不足",
        "不是积分余额不足",
        "不是账号额度不足",
        "不是额度不足",
        "not insufficient",
        "not a balance",
        "isn't insufficient",
        "is not insufficient",
    ]
    .iter()
    .any(|word| lower.contains(word))
    {
        return false;
    }
    // 限流措辞其次：同时出现「余额」字样（如错误码里带 quota）也不按余额类。
    if [
        "rate limit",
        "ratelimit",
        "rate_limit",
        "too many requests",
        "too many",
        "requests per minute",
        "request per minute",
        "rpm",
        "tpm",
        "qps",
        "限流",
        "过于频繁",
        "频率",
        "并发",
    ]
    .iter()
    .any(|word| lower.contains(word))
    {
        return false;
    }
    [
        "insufficient_balance",
        "insufficient balance",
        "insufficient_user_quota",
        "insufficient_user_balance",
        "insufficient_quota",
        "billing_hard_limit_reached",
        "billing hard limit",
        "quota exceeded",
        "payment required",
        "payment_required",
        "credit_balance_exhausted",
        "credit_balance_too_low",
        "credit balance",
        "credits exhausted",
        "credit exhausted",
        "out of credit",
        "no credit",
        "余额不足",
        "积分不足",
        "积分已用完",
        "积分耗尽",
        "没有可用积分",
        "欠费",
        "余额已用完",
        "余额耗尽",
        "额度不足",
    ]
    .iter()
    .any(|word| lower.contains(word))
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
    decide_with_body(provider, model, status, code, "")
}

/// 带错误正文的决策入口（对齐 A2A `decide(..., body)`）：业务码与正文都参与
/// 证据归类——429 外壳内嵌 402 / 余额不足措辞据此升为 [`ErrorKind::Balance`]。
pub fn decide_with_body(
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
    message: &str,
) -> ErrorDecision {
    let snapshot = snapshot();
    // 插件宿主已删除：不再有插件申报的错误规则目录，按空声明（内置规则）决策。
    let declared = DeclaredErrorPolicy::default();
    decide_with_declared_body(&snapshot, &declared, provider, model, status, code, message)
}

/// 显式指定快照做决策（单测 / 预演用）。
pub fn decide_with(
    snapshot: &ErrorPolicySnapshot,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
) -> ErrorDecision {
    decide_with_message(snapshot, provider, model, status, code, "")
}

/// [`decide_with`] 的正文版（单测 / 预演用）。
pub fn decide_with_message(
    snapshot: &ErrorPolicySnapshot,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
    message: &str,
) -> ErrorDecision {
    // 插件宿主已删除：按空声明（内置规则）决策。
    let declared = DeclaredErrorPolicy::default();
    decide_with_declared_body(snapshot, &declared, provider, model, status, code, message)
}

/// 显式指定快照 + 插件申报做决策（三层解析 + 插件识别映射；
/// 对齐参考树 `decide_with_declared`）。
pub fn decide_with_declared(
    snapshot: &ErrorPolicySnapshot,
    declared: &DeclaredErrorPolicy,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
) -> ErrorDecision {
    decide_with_declared_body(snapshot, declared, provider, model, status, code, "")
}

/// 显式指定快照 + 插件申报 + 错误正文做决策。
pub fn decide_with_declared_body(
    snapshot: &ErrorPolicySnapshot,
    declared: &DeclaredErrorPolicy,
    provider: &str,
    model: &str,
    status: u16,
    code: &str,
    message: &str,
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
    // 2.5 证据层正文/业务码信号：429 外壳内嵌 402（`insufficient_balance` /
    // 「余额不足」/「欠费」等）按余额类处理——长冷却、账号级作用域，而不是
    // 按限流短冷却反复撞墙（对齐 A2A `error_policy_evidence::balance_message_signal`）。
    // 插件用具体业务码声明的非限流/额度/未知大类优先，不被正文信号覆盖。
    let classified_specific = classified.as_ref().is_some_and(|entry| {
        !entry.codes.is_empty()
            && !matches!(
                entry.kind,
                ErrorKind::RateLimit | ErrorKind::Quota | ErrorKind::Unknown
            )
    });
    if !classified_specific
        && matches!(
            kind,
            ErrorKind::RateLimit | ErrorKind::Quota | ErrorKind::Unknown
        )
        && balance_message_signal(code, message)
    {
        kind = ErrorKind::Balance;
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
    let interval_ms = rule
        .interval_seconds
        .unwrap_or(settings.interval_seconds)
        .saturating_mul(1000);
    ErrorDecision {
        rule,
        rule_source,
        kind,
        action,
        scope,
        hard_stop: stopped,
        exception,
        interval_ms,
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

/// 上游**明确给的**恢复时间（`Retry-After` / resetAt）允许采纳的最大值：8 天。
///
/// 对齐 A2A `account_store::policy_cooldowns::UPSTREAM_RESET_MAX_MS`（同为
/// 8 天）。上游值只做宽松上限，规则自己的兜底另有更低的上限——但一次离谱的
/// `Retry-After: 2592000` 或错误的 resetAt 就能把账号×模型 / 整号冷却写到
/// 几十年后，等于永久封号，所以必须夹取。
pub const UPSTREAM_RESET_MAX_SECS: u64 = 8 * 86_400;

/// 统一策略下的硬冷却时长（秒），对齐 v3.5.1 `account_store::policy_cooldowns::cooldown_entry`：
/// - `exponential`：`fallback_seconds × 2^(strikes-1)`，封顶 `fallback_cap_seconds`
/// - 否则：`fallback_seconds`
/// - 不短于 `floor_seconds`（限流/额度类的最短冷却，见 [`cooldown_floor_seconds`]）
/// - 上游给了 `Retry-After` 时：`Fixed` 取 `max(上游, fallback)`，其余取 `max(上游, floor)`
/// - 上游值先夹到 [`UPSTREAM_RESET_MAX_SECS`]（8 天），离谱的恢复时间不能把冷却写穿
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
    // 上游明确给的恢复时间最多只认到 8 天后（对齐 A2A `UPSTREAM_RESET_MAX_MS`）。
    let upstream_retry_after = upstream_retry_after.map(|at| at.min(UPSTREAM_RESET_MAX_SECS));
    let secs = match (upstream_retry_after, rule.cooldown) {
        (Some(at), CooldownMode::Fixed) => at.max(fallback),
        (Some(at), _) => at.max(floor_seconds),
        (None, _) => fallback,
    };
    secs.max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decide_msg(status: u16, code: &str, message: &str) -> ErrorDecision {
        decide_with_declared_body(
            &ErrorPolicySnapshot::default(),
            &DeclaredErrorPolicy::default(),
            "acme",
            "m",
            status,
            code,
            message,
        )
    }

    /// 429 外壳内嵌 402：`insufficient_balance` 业务码 → 余额类（长冷却、账号级）。
    #[test]
    fn balance_signal_429_insufficient_balance_code_is_balance() {
        let d = decide_msg(429, "insufficient_balance", "");
        assert_eq!(d.kind, ErrorKind::Balance);
        assert_eq!(d.scope, CooldownScope::Account, "余额类应账号级冷却");
    }

    /// 429 + 限流措辞 → 限流类（不被证据层误升成余额）。
    #[test]
    fn balance_signal_429_rate_limit_wording_stays_rate_limit() {
        for message in [
            "rate limit exceeded",
            "Too Many Requests",
            "requests per minute exceeded",
            "请求过于频繁，已限流",
        ] {
            let d = decide_msg(429, "", message);
            assert_eq!(
                d.kind,
                ErrorKind::RateLimit,
                "限流措辞不应归余额类：{message}"
            );
        }
    }

    /// 否定措辞（"not insufficient"）必须排除：正文说「不是余额不足」时仍按限流。
    #[test]
    fn balance_signal_negated_wording_stays_rate_limit() {
        for message in [
            "not insufficient balance",
            "This is not a balance problem",
            "不是余额不足，请稍后重试",
        ] {
            let d = decide_msg(429, "", message);
            assert_eq!(
                d.kind,
                ErrorKind::RateLimit,
                "否定措辞不应归余额类：{message}"
            );
        }
    }

    /// 402 状态本身就是余额类。
    #[test]
    fn balance_signal_402_status_is_balance() {
        let d = decide_msg(402, "", "");
        assert_eq!(d.kind, ErrorKind::Balance);
        assert_eq!(d.scope, CooldownScope::Account);
    }

    /// 正文中的余额/欠费措辞（无业务码）也要识别，且 429+正文余额 → 余额类。
    #[test]
    fn balance_signal_recognises_message_wording() {
        for message in [
            "insufficient balance",
            "quota exceeded, please check your billing details",
            "账户余额不足，请充值",
            "当前账户已欠费",
        ] {
            let d = decide_msg(429, "", message);
            assert_eq!(d.kind, ErrorKind::Balance, "余额措辞应归余额类：{message}");
        }
        // 任务点名的业务码族（含 NewAPI 的 insufficient_user_quota）
        for code in [
            "insufficient_balance",
            "insufficient_user_quota",
            "billing_hard_limit_reached",
        ] {
            let d = decide_msg(429, code, "");
            assert_eq!(d.kind, ErrorKind::Balance, "业务码应归余额类：{code}");
        }
    }

    /// 正文扫描截断到 4096 字符：信号在截断点之后不生效，之前生效。
    #[test]
    fn balance_signal_scan_truncated_to_4096_chars() {
        // 前 4096 字符里没有信号 → 不识别
        let far = format!("{} 余额不足", "x".repeat(EVIDENCE_SCAN_MAX_CHARS));
        assert!(!balance_message_signal("", &far));
        assert_eq!(decide_msg(429, "", &far).kind, ErrorKind::RateLimit);
        // 信号在前 4096 字符内 → 识别
        let near = format!("余额不足 {}", "x".repeat(EVIDENCE_SCAN_MAX_CHARS));
        assert!(balance_message_signal("", &near));
        assert_eq!(decide_msg(429, "", &near).kind, ErrorKind::Balance);
    }

    /// 上游给的恢复时间夹到 8 天：30 天的 Retry-After → 冷却不超过 8 天；
    /// 正常 60 秒不变。
    #[test]
    fn policy_cooldown_clamps_upstream_reset_to_eight_days() {
        let rule = crate::error_policy::default_rules()
            .into_iter()
            .find(|r| r.kind == ErrorKind::RateLimit)
            .expect("默认规则含请求限流");
        let eight_days = 8 * 86_400;
        assert_eq!(UPSTREAM_RESET_MAX_SECS, eight_days);
        // 30 天 → 夹到 8 天
        assert_eq!(
            policy_cooldown_seconds(&rule, 0, 1, Some(30 * 86_400)),
            eight_days
        );
        // 正常 60 秒不变
        assert_eq!(policy_cooldown_seconds(&rule, 0, 1, Some(60)), 60);
        // 未给上游值时走规则兜底（限流规则 fallback 60s）
        assert_eq!(policy_cooldown_seconds(&rule, 0, 1, None), 60);
    }
}
