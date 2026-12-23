//! 进程级错误策略快照：安装/读取/摘要/构造（move-only）。

#![allow(dead_code)]

use std::sync::Arc;

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::config::AppConfig;

use super::config::ErrorPolicyConfig;
use super::decide::kind_from_status;
use super::rules::{migrate_untouched_v1_defaults, CooldownScope, ErrorAction, ErrorKind};

// ── 快照 ─────────────────────────────────────────────────────────────

/// 进程级错误策略快照。
#[derive(Clone, Debug, Default)]
pub struct ErrorPolicySnapshot {
    pub settings: ErrorPolicyConfig,
    /// `true` = 来自显式 `[error_policy]` 段；`false` = 默认/旧字段投影。
    pub configured: bool,
    /// `true` = 来自旧 `[usage]` 重试字段的等价投影。
    pub legacy: bool,
}

static SNAPSHOT: parking_lot::RwLock<Option<Arc<ErrorPolicySnapshot>>> =
    parking_lot::RwLock::new(None);

/// 安装/刷新进程级快照（启动与保存后调用）。
pub fn install_snapshot(snapshot: Arc<ErrorPolicySnapshot>) {
    *SNAPSHOT.write() = Some(snapshot);
}

/// 读取进程级快照（未安装时返回默认）。
pub fn snapshot() -> Arc<ErrorPolicySnapshot> {
    SNAPSHOT
        .read()
        .clone()
        .unwrap_or_else(|| Arc::new(ErrorPolicySnapshot::default()))
}

/// 是否挂了显式 `[error_policy]` 段。数据面据此决定用统一策略还是既有
/// 轮换冷却（未配置时保持旧行为，不凭空改变线上冷却）。
pub fn configured() -> bool {
    snapshot().configured
}

/// 快照内容摘要（保存冲突检测 / 变更判据）。
pub fn revision(snapshot: &ErrorPolicySnapshot) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            json!({
                "settings": snapshot.settings,
                "configured": snapshot.configured,
                "legacy": snapshot.legacy,
            })
            .to_string()
            .as_bytes()
        )
    )
}

/// 由整份配置构造快照：
/// - `[error_policy]` 段存在且校验通过 → `configured = true`；
/// - 否则若旧 `[usage]` 重试字段偏离默认 → 投影成 legacy 快照（含 `retry_on_status`
///   对应类型的一条 `SwitchAccount` 例外规则）；
/// - 都不满足 → 默认快照（`configured = false, legacy = false`）。
pub fn build_snapshot(config: &AppConfig) -> ErrorPolicySnapshot {
    if let Some(mut raw) = config.error_policy.clone() {
        if raw.validate().is_ok() {
            // 已持久化的 v1 默认值在加载时升级到 v2（只迁移用户没改过的规则）。
            migrate_untouched_v1_defaults(&mut raw);
            return ErrorPolicySnapshot {
                settings: raw,
                configured: true,
                legacy: false,
            };
        }
    }
    let usage = &config.usage;
    // 与 `UsageConfig::default` 逐项对比：只有偏离默认才视为「运维显式改过旧
    // 重试字段」，据此做 legacy 投影（默认配置不标 legacy）。
    let legacy = usage.retry_self_count != 1
        || usage.retry_switch_count != crate::config::DEFAULT_RETRY_SWITCH_COUNT
        || usage.retry_interval_ms != 0
        || usage.retry_on_status != vec![402u16];
    let mut settings = ErrorPolicyConfig::default();
    if legacy {
        settings.resends = usage.retry_self_count as u64;
        settings.switches = usage.retry_switch_count as u64;
        settings.interval_seconds = usage.retry_interval_ms / 1000;
        // 旧重试字段投影（对齐 v3.7.4 `from_raw` legacy 分支）：限流规则改为
        // 10 分钟起、指数退避，避免旧设置下 429 冷却过短反复撞限。
        if let Some(rule) = settings
            .rules
            .iter_mut()
            .find(|rule| rule.kind == ErrorKind::RateLimit)
        {
            rule.fallback_seconds = 600;
            rule.exponential = true;
        }
        // 旧「直接换号状态码」名单投影成一条条 SwitchAccount 例外，与参考树同构。
        for status in usage
            .retry_on_status
            .iter()
            .copied()
            .filter(|status| (400..600).contains(status))
        {
            let kind = kind_from_status(status, "");
            if matches!(kind, ErrorKind::BadRequest | ErrorKind::Content) {
                continue;
            }
            if let Some(mut rule) = settings.rules.iter().find(|r| r.kind == kind).cloned() {
                rule.id = format!("legacy-{status}");
                rule.name = format!("原直接换号设置 {status}");
                rule.statuses = vec![status];
                rule.action = ErrorAction::SwitchAccount;
                if kind == ErrorKind::Unsupported {
                    rule.scope = CooldownScope::Model;
                }
                settings.overrides.push(rule);
            }
        }
    }
    ErrorPolicySnapshot {
        settings,
        configured: false,
        legacy,
    }
}
