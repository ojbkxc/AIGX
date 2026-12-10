//! 账号轮换策略 —— 冷却时长与尝试次数。
//!
//! 失败分类**复用** `ChannelStore::classify_bridge_error`（把 `BridgeError`
//! 映射为 `circuit_breaker::FailureType`），本模块只负责「分类 → 冷却秒数」。
//! 这样渠道级熔断与账号级冷却对同一上游错误保持一致的语义。

use serde::{Deserialize, Serialize};

use crate::channel::circuit_breaker::FailureType;

/// 默认基础冷却（秒）。
const DEFAULT_BASE_COOLDOWN_SECS: u64 = 60;
/// 默认冷却上限（秒）。
const DEFAULT_MAX_COOLDOWN_SECS: u64 = 1800;
/// 认证失败的冷却（秒）：密钥失效需人工处理，冷却窗口给管理员留观察期。
const DEFAULT_AUTH_COOLDOWN_SECS: u64 = 900;
/// 指数退避的指数上限（2^5 = 32 倍基础值）。
const MAX_BACKOFF_EXPONENT: u32 = 5;
/// 单次请求最多的账号尝试次数默认值（首发 1 次 + 默认换 32 个）。
///
/// 上游 v3.5.1 把「换账号」那一档从 5 抬到 32：换号的成本主要在等下一个
/// 可用账号，而一个账号失败往往说明它这份额度确实不通，多换几个比快速失败
/// 更符合预期。上界另由 [`MAX_ATTEMPTS_CEILING`] 收。
const DEFAULT_MAX_ATTEMPTS: usize = crate::config::DEFAULT_RETRY_SWITCH_COUNT as usize + 1;
/// 单次请求最多的账号尝试次数上界（与配置面同源）。
///
/// 这里若比配置上界小，管理员在设置里填的换号上限就会被路由层默默截断
/// （v3.5.1 上游把 `MAX_SWITCHES` 与转发层 `MAX_ROUTE_ATTEMPTS` 对齐到
/// 100/101 就是这个原因）。
const MAX_ATTEMPTS_CEILING: usize = crate::config::MAX_SWITCH_ATTEMPTS as usize;

/// 账号级轮换参数（管理台「账号路由」可调，落盘后重启仍生效）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct RotationPolicy {
    /// 基础冷却（秒）。
    pub base_cooldown_secs: u64,
    /// 冷却上限（秒）。
    pub max_cooldown_secs: u64,
    /// 认证失败冷却（秒）。
    pub auth_cooldown_secs: u64,
    /// 单次请求最多尝试几个账号。
    pub max_attempts: usize,
}

impl RotationPolicy {
    /// 归一化到安全区间，避免管理台误填出「永不冷却 / 无限重试」：
    /// - 基础冷却 5s–1h；上限至少等于基础值、最多 24h
    /// - 认证冷却 60s–24h（密钥失效需人工介入，不宜太短）
    /// - 单请求最多尝试账号 1–101 次（与配置面换号上限 100 同源）
    pub fn clamped(mut self) -> Self {
        self.base_cooldown_secs = self.base_cooldown_secs.clamp(5, 3_600);
        self.max_cooldown_secs = self
            .max_cooldown_secs
            .clamp(self.base_cooldown_secs, 86_400);
        self.auth_cooldown_secs = self.auth_cooldown_secs.clamp(60, 86_400);
        self.max_attempts = self.max_attempts.clamp(1, MAX_ATTEMPTS_CEILING);
        self
    }
}

impl Default for RotationPolicy {
    fn default() -> Self {
        Self {
            base_cooldown_secs: DEFAULT_BASE_COOLDOWN_SECS,
            max_cooldown_secs: DEFAULT_MAX_COOLDOWN_SECS,
            auth_cooldown_secs: DEFAULT_AUTH_COOLDOWN_SECS,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
        }
    }
}

/// 计算某次失败在该账号上触发的冷却秒数。
///
/// - 认证失败 / 余额不足：长冷却（需人工介入）
/// - 限流：优先听上游 `Retry-After`
/// - 其余（5xx / 超时 / 连接失败 / 空响应）：按连续错误次数指数退避
/// - 模型不存在：短冷却（换账号大概率同样无该模型，但保留恢复机会）
/// - **用户请求非法（ClientError）：0 —— 不写冷却表**（P1-1，失败隔离审计：
///   用户一次坏请求不该让整个账号池对此模型短暂不可用；计数器与
///   `last_error` 仍由 `record_failure_inner` 更新，供排障）。
pub fn cooldown_secs(
    policy: &RotationPolicy,
    failure: &FailureType,
    consecutive_errors: u64,
    retry_after: Option<u64>,
) -> u64 {
    // 误判防护核心约束：用户输入/参数错误不是账号问题，**绝不能隔离**。
    if matches!(failure, FailureType::ClientError) {
        return 0;
    }
    let base = policy.base_cooldown_secs.max(1);
    let cap = policy.max_cooldown_secs.max(base);
    let raw = match failure {
        FailureType::AuthFailed => policy.auth_cooldown_secs.max(base),
        FailureType::PaymentRequired => cap,
        FailureType::RateLimited {
            retry_after: header_hint,
            ..
        } => retry_after.or(*header_hint).unwrap_or(base).max(base),
        FailureType::ModelNotFound => base,
        FailureType::ServerError
        | FailureType::Timeout
        | FailureType::ConnectionError
        | FailureType::EmptyResponse => {
            let exponent = consecutive_errors.min(u64::from(MAX_BACKOFF_EXPONENT));
            base.saturating_mul(1u64 << exponent)
        }
        // 上方已提前返回；此处仅为穷尽 match（防御：语义不变）。
        FailureType::ClientError => 0,
    };
    raw.clamp(base, cap)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> RotationPolicy {
        RotationPolicy::default()
    }

    /// v3.5.1：默认换号 5 → 32（尝试次数 6 → 33），上界 20 → 101。
    ///
    /// 这三个数字必须跟配置面同源，否则「设置里能填 100、路由层只认 20」。
    #[test]
    fn attempt_budget_follows_v351_defaults_and_ceiling() {
        assert_eq!(RotationPolicy::default().max_attempts, 33);
        assert_eq!(MAX_ATTEMPTS_CEILING, 101);
        assert_eq!(
            RotationPolicy::default().max_attempts,
            crate::config::DEFAULT_RETRY_SWITCH_COUNT as usize + 1
        );
        // 记录到上界也不被意外削减（默认值本身不能被 clamp 缩水）
        let p = RotationPolicy {
            max_attempts: MAX_ATTEMPTS_CEILING,
            ..RotationPolicy::default()
        }
        .clamped();
        assert_eq!(p.max_attempts, MAX_ATTEMPTS_CEILING);
    }

    #[test]
    fn rate_limit_prefers_upstream_retry_after() {
        let p = policy();
        let failure = FailureType::RateLimited {
            scope: crate::channel::circuit_breaker::RateLimitScope::Unknown,
            retry_after: None,
        };
        assert_eq!(cooldown_secs(&p, &failure, 1, Some(120)), 120);
        // 无 Retry-After 时回落到基础冷却
        assert_eq!(cooldown_secs(&p, &failure, 1, None), p.base_cooldown_secs);
    }

    #[test]
    fn server_errors_backoff_exponentially_and_stay_capped() {
        let p = policy();
        let first = cooldown_secs(&p, &FailureType::ServerError, 1, None);
        let third = cooldown_secs(&p, &FailureType::ServerError, 3, None);
        assert!(third > first);
        assert_eq!(
            cooldown_secs(&p, &FailureType::ServerError, 99, None),
            p.max_cooldown_secs
        );
    }

    #[test]
    fn auth_failure_uses_dedicated_window() {
        let p = policy();
        assert_eq!(
            cooldown_secs(&p, &FailureType::AuthFailed, 1, None),
            p.auth_cooldown_secs
        );
    }

    /// P1-1 误判防护：用户请求非法 → 账号**零冷却**（不写冷却表）；
    /// 反向对照：瞬态 5xx 仍按指数退避冷却（consecutive=1 → base×2^1）。
    #[test]
    fn client_error_cooldown_is_zero_while_server_error_still_cools() {
        let p = policy();
        assert_eq!(cooldown_secs(&p, &FailureType::ClientError, 1, None), 0);
        assert_eq!(cooldown_secs(&p, &FailureType::ClientError, 9, None), 0);
        assert_eq!(
            cooldown_secs(&p, &FailureType::ServerError, 1, None),
            p.base_cooldown_secs.saturating_mul(2),
            "瞬态 5xx 的退避口径不变（基于连续错误次数）"
        );
    }

    #[test]
    fn clamped_bounds_admin_input() {
        let p = RotationPolicy {
            base_cooldown_secs: 0,
            max_cooldown_secs: 0,
            auth_cooldown_secs: 0,
            max_attempts: 0,
        }
        .clamped();
        assert_eq!(p.base_cooldown_secs, 5);
        assert_eq!(p.max_cooldown_secs, 5);
        assert_eq!(p.auth_cooldown_secs, 60);
        assert_eq!(p.max_attempts, 1);

        let p = RotationPolicy {
            base_cooldown_secs: 99_999,
            max_cooldown_secs: 99_999,
            auth_cooldown_secs: 99_999,
            max_attempts: 99_999,
        }
        .clamped();
        assert_eq!(p.base_cooldown_secs, 3_600);
        assert_eq!(p.max_cooldown_secs, 86_400);
        assert_eq!(p.auth_cooldown_secs, 86_400);
        assert_eq!(p.max_attempts, 101);
    }
}
