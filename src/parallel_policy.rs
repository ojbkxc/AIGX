//! 路由并发请求策略（对齐 Agent2API v3.7.4 `config/parallel_policy.rs`）。
//!
//! 本模块只负责**配置的校验 / 规范化 / 快照 / 版本摘要**，由
//! `GET/PUT /api/routing/parallel` 读写，持久化在 `AppConfig.parallel_policy`
//! （`[parallel_policy]` 段）。
//!
//! 数据面（#28）：流式 chat completions 已接入——`src/api/openai/chat.rs`
//! 在顺序 failover 前按 [`EffectiveParallel`] 做一轮有界并发发车
//! （`src/api/openai/parallel_exec.rs`）：首个有效输出胜出且只记一次账，
//! 其余分支取消；稳定单 Key 渠道（request_only）与 A2A 专线（upstream_managed）
//! 不参与并发。非流式 / anthropic / responses 端点暂未接入并发发车。
//!
//! 字段名与值域逐项对齐 A2A：
//!   - `concurrency` 2..=10，`refillAttempts` <= 20，`refillIntervalSeconds` <= 30，
//!     `hedgeDelaySeconds` 1..=30；`enabledTargets` 上限 500；`overrides` 只保留
//!     已勾选目标。
//!   - 目标键：`model:<模型>` 或 `group:<路由组 id>`。

// `effective_for` / `is_target_enabled` / `as_str` 是数据面执行接线（后续工作项）的
// 现成入口，当前仅由测试覆盖。
#![allow(dead_code)]

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::config::AppConfig;

pub const MIN_CONCURRENCY: u64 = 2;
pub const MAX_CONCURRENCY: u64 = 10;
pub const MAX_REFILL_ATTEMPTS: u64 = 20;
pub const MAX_REFILL_INTERVAL_SECONDS: u64 = 30;
pub const MIN_HEDGE_DELAY_SECONDS: u64 = 1;
pub const MAX_HEDGE_DELAY_SECONDS: u64 = 30;
pub const MAX_TARGETS: usize = 500;

/// 并发请求的候选分布策略。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpreadMode {
    /// 严格按当前路由排序依次取前 N 个可用候选（默认）。
    #[default]
    QueueOrder,
    /// 优先挑选不同提供商并发；提供商不足时再用同提供商其他账号补齐。
    PreferCrossProvider,
    /// 仅挑不同提供商并发；不足时自然收窄窗口。
    CrossProviderOnly,
}

impl SpreadMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::QueueOrder => "queue_order",
            Self::PreferCrossProvider => "prefer_cross_provider",
            Self::CrossProviderOnly => "cross_provider_only",
        }
    }
}

/// 并发请求的发起时机。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerMode {
    /// 请求到达立即同时发起多路。
    #[default]
    Immediate,
    /// 先发 1 路，超过首字等待阈值仍未响应时再并发补发其余路。
    Hedged,
}

impl TriggerMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Immediate => "immediate",
            Self::Hedged => "hedged",
        }
    }
}

fn default_concurrency() -> u64 {
    2
}
fn default_refill_attempts() -> u64 {
    4
}
fn default_hedge_delay_seconds() -> u64 {
    3
}
fn default_bypass_sticky() -> bool {
    true
}

/// 单个模型或路由组的独立并发覆盖参数。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParallelOverride {
    pub concurrency: u64,
    pub refill_attempts: u64,
    #[serde(default)]
    pub trigger_mode: TriggerMode,
    #[serde(default = "default_hedge_delay_seconds")]
    pub hedge_delay_seconds: u64,
}

impl ParallelOverride {
    pub fn validate(&self) -> Result<(), String> {
        if !(MIN_CONCURRENCY..=MAX_CONCURRENCY).contains(&self.concurrency) {
            return Err(format!(
                "同时发起路数需在 {MIN_CONCURRENCY} 到 {MAX_CONCURRENCY} 之间"
            ));
        }
        if self.refill_attempts > MAX_REFILL_ATTEMPTS {
            return Err(format!("失败补位次数不能超过 {MAX_REFILL_ATTEMPTS} 次"));
        }
        if !(MIN_HEDGE_DELAY_SECONDS..=MAX_HEDGE_DELAY_SECONDS).contains(&self.hedge_delay_seconds)
        {
            return Err(format!(
                "首字等待阈值需在 {MIN_HEDGE_DELAY_SECONDS} 到 {MAX_HEDGE_DELAY_SECONDS} 秒之间"
            ));
        }
        Ok(())
    }
}

/// 路由并发请求全局设置（wire 形态与 A2A `ParallelSettings` 逐字段一致）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParallelSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_concurrency")]
    pub concurrency: u64,
    #[serde(default = "default_refill_attempts")]
    pub refill_attempts: u64,
    #[serde(default)]
    pub refill_interval_seconds: u64,
    #[serde(default)]
    pub spread_mode: SpreadMode,
    #[serde(default)]
    pub trigger_mode: TriggerMode,
    #[serde(default = "default_hedge_delay_seconds")]
    pub hedge_delay_seconds: u64,
    #[serde(default = "default_bypass_sticky")]
    pub bypass_when_sticky_hit: bool,
    #[serde(default)]
    pub enabled_targets: Vec<String>,
    #[serde(default)]
    pub overrides: BTreeMap<String, ParallelOverride>,
}

impl Default for ParallelSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            concurrency: default_concurrency(),
            refill_attempts: default_refill_attempts(),
            refill_interval_seconds: 0,
            spread_mode: SpreadMode::QueueOrder,
            trigger_mode: TriggerMode::Immediate,
            hedge_delay_seconds: default_hedge_delay_seconds(),
            bypass_when_sticky_hit: default_bypass_sticky(),
            enabled_targets: Vec::new(),
            overrides: BTreeMap::new(),
        }
    }
}

/// 命中某条具体路由后解析出的有效并发参数。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EffectiveParallel {
    pub target_key: String,
    pub concurrency: usize,
    pub refill_attempts: usize,
    pub refill_interval_ms: u64,
    pub spread_mode: SpreadMode,
    pub trigger_mode: TriggerMode,
    pub hedge_delay_ms: u64,
    pub bypass_when_sticky_hit: bool,
}

/// 目标键规范化：去首尾空白；`model:` 前缀的模型名统一小写判定但仍保留原形。
pub fn normalize_target_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(model) = trimmed.strip_prefix("model:") {
        let model = model.trim();
        if model.is_empty() {
            return String::new();
        }
        return format!("model:{model}");
    }
    if let Some(group) = trimmed.strip_prefix("group:") {
        let group = group.trim();
        if group.is_empty() {
            return String::new();
        }
        return format!("group:{group}");
    }
    String::new()
}

/// 比较用的小写键（模型名大小写不敏感；组 id 精确）。
pub fn target_lookup_key(key: &str) -> String {
    if let Some(model) = key.strip_prefix("model:") {
        format!("model:{}", model.to_ascii_lowercase())
    } else {
        key.to_string()
    }
}

pub fn model_target_id(model: &str) -> String {
    format!("model:{}", model.trim())
}

pub fn group_target_id(group_id: &str) -> String {
    format!("group:{}", group_id.trim())
}

impl ParallelSettings {
    /// 规范化白名单与覆盖键（去空白、去重、过滤无效覆盖），与 A2A 同口径。
    pub fn normalize(&mut self) {
        let mut seen = HashSet::new();
        let mut cleaned = Vec::with_capacity(self.enabled_targets.len());
        for raw in self.enabled_targets.drain(..) {
            let key = normalize_target_key(&raw);
            if key.is_empty() {
                continue;
            }
            let dedupe = target_lookup_key(&key);
            if seen.insert(dedupe) {
                cleaned.push(key);
            }
        }
        self.enabled_targets = cleaned;

        let enabled_lookup: HashSet<String> = self
            .enabled_targets
            .iter()
            .map(|key| target_lookup_key(key))
            .collect();
        let mut next_overrides = BTreeMap::new();
        for (raw_key, value) in std::mem::take(&mut self.overrides) {
            let key = normalize_target_key(&raw_key);
            if key.is_empty() || !enabled_lookup.contains(&target_lookup_key(&key)) {
                continue;
            }
            next_overrides.insert(key, value);
        }
        self.overrides = next_overrides;
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(MIN_CONCURRENCY..=MAX_CONCURRENCY).contains(&self.concurrency) {
            return Err(format!(
                "同时发起路数需在 {MIN_CONCURRENCY} 到 {MAX_CONCURRENCY} 之间"
            ));
        }
        if self.refill_attempts > MAX_REFILL_ATTEMPTS {
            return Err(format!("失败补位次数不能超过 {MAX_REFILL_ATTEMPTS} 次"));
        }
        if self.refill_interval_seconds > MAX_REFILL_INTERVAL_SECONDS {
            return Err(format!("补位间隔不能超过 {MAX_REFILL_INTERVAL_SECONDS} 秒"));
        }
        if !(MIN_HEDGE_DELAY_SECONDS..=MAX_HEDGE_DELAY_SECONDS).contains(&self.hedge_delay_seconds)
        {
            return Err(format!(
                "首字等待阈值需在 {MIN_HEDGE_DELAY_SECONDS} 到 {MAX_HEDGE_DELAY_SECONDS} 秒之间"
            ));
        }
        if self.enabled_targets.len() > MAX_TARGETS {
            return Err(format!("启用的模型/路由组不能超过 {MAX_TARGETS} 个"));
        }
        for (key, value) in &self.overrides {
            if normalize_target_key(key).is_empty() {
                return Err(format!("无效的并发目标：{key}"));
            }
            value.validate().map_err(|e| format!("{key}: {e}"))?;
        }
        Ok(())
    }

    /// 某目标是否在启用白名单里（大小写不敏感比较模型名）。
    pub fn is_target_enabled(&self, target_id: &str) -> bool {
        let lookup = target_lookup_key(&normalize_target_key(target_id));
        if lookup.is_empty() {
            return false;
        }
        self.enabled_targets
            .iter()
            .any(|raw| target_lookup_key(&normalize_target_key(raw)) == lookup)
    }

    /// 某目标的有效并发参数：总开关关 → `None`；命中白名单 → 覆盖优先，否则全局默认。
    pub fn effective_for(&self, target_id: &str) -> Option<EffectiveParallel> {
        if !self.enabled || !self.is_target_enabled(target_id) {
            return None;
        }
        let key = normalize_target_key(target_id);
        let lookup = target_lookup_key(&key);
        let over = self
            .overrides
            .iter()
            .find(|(raw, _)| target_lookup_key(&normalize_target_key(raw)) == lookup)
            .map(|(_, value)| value);
        let concurrency = over.map_or(self.concurrency, |o| o.concurrency);
        let refill_attempts = over.map_or(self.refill_attempts, |o| o.refill_attempts);
        let trigger_mode = over.map_or(self.trigger_mode, |o| o.trigger_mode);
        let hedge_delay_seconds = over.map_or(self.hedge_delay_seconds, |o| o.hedge_delay_seconds);
        Some(EffectiveParallel {
            target_key: key,
            concurrency: concurrency as usize,
            refill_attempts: refill_attempts as usize,
            refill_interval_ms: self.refill_interval_seconds.saturating_mul(1000),
            spread_mode: self.spread_mode,
            trigger_mode,
            hedge_delay_ms: hedge_delay_seconds.saturating_mul(1000),
            bypass_when_sticky_hit: self.bypass_when_sticky_hit,
        })
    }
}

// ── 快照与版本 ────────────────────────────────────────────────────────

/// 进程级并发请求策略快照。
#[derive(Clone, Debug, Default)]
pub struct ParallelPolicySnapshot {
    pub settings: ParallelSettings,
    /// `true` = 来自显式 `[parallel_policy]` 段；`false` = 默认。
    pub configured: bool,
}

static SNAPSHOT: parking_lot::RwLock<Option<std::sync::Arc<ParallelPolicySnapshot>>> =
    parking_lot::RwLock::new(None);

/// 安装/刷新进程级快照（启动与保存后调用）。
pub fn install_snapshot(snapshot: std::sync::Arc<ParallelPolicySnapshot>) {
    *SNAPSHOT.write() = Some(snapshot);
}

/// 读取进程级快照（未安装时返回默认）。
pub fn snapshot() -> std::sync::Arc<ParallelPolicySnapshot> {
    SNAPSHOT.read().clone().unwrap_or_else(|| {
        std::sync::Arc::new(ParallelPolicySnapshot {
            settings: ParallelSettings::default(),
            configured: false,
        })
    })
}

/// 快照内容摘要（保存冲突检测 / 变更判据；与 A2A 同为 sha256 十六进制）。
pub fn revision(snapshot: &ParallelPolicySnapshot) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            json!({
                "settings": snapshot.settings,
                "configured": snapshot.configured,
            })
            .to_string()
            .as_bytes()
        )
    )
}

/// 由整份配置构造快照：`[parallel_policy]` 段存在且校验通过 → configured=true。
pub fn build_snapshot(config: &AppConfig) -> ParallelPolicySnapshot {
    if let Some(mut settings) = config.parallel_policy.clone() {
        settings.normalize();
        if settings.validate().is_ok() {
            return ParallelPolicySnapshot {
                settings,
                configured: true,
            };
        }
    }
    ParallelPolicySnapshot {
        settings: ParallelSettings::default(),
        configured: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(concurrency: u64) -> ParallelSettings {
        ParallelSettings {
            concurrency,
            ..ParallelSettings::default()
        }
    }

    #[test]
    fn default_settings_match_a2a_contract() {
        let s = ParallelSettings::default();
        assert!(!s.enabled);
        assert_eq!(s.concurrency, 2);
        assert_eq!(s.refill_attempts, 4);
        assert_eq!(s.refill_interval_seconds, 0);
        assert_eq!(s.spread_mode, SpreadMode::QueueOrder);
        assert_eq!(s.trigger_mode, TriggerMode::Immediate);
        assert_eq!(s.hedge_delay_seconds, 3);
        assert!(s.bypass_when_sticky_hit);
        assert!(s.enabled_targets.is_empty());
        assert!(s.overrides.is_empty());
        assert!(s.validate().is_ok());
    }

    #[test]
    fn validation_bounds() {
        assert!(settings(1).validate().is_err());
        assert!(settings(11).validate().is_err());
        assert!(settings(2).validate().is_ok());
        assert!(settings(10).validate().is_ok());
        let mut s = settings(2);
        s.refill_attempts = 21;
        assert!(s.validate().is_err());
        let mut s = settings(2);
        s.refill_interval_seconds = 31;
        assert!(s.validate().is_err());
        let mut s = settings(2);
        s.hedge_delay_seconds = 0;
        assert!(s.validate().is_err());
        let mut s = settings(2);
        s.hedge_delay_seconds = 31;
        assert!(s.validate().is_err());
    }

    #[test]
    fn normalize_dedupes_targets_and_prunes_orphan_overrides() {
        let mut s = settings(2);
        s.enabled_targets = vec![
            " model:gpt-4o ".into(),
            "model:GPT-4o".into(),
            "group:g1".into(),
            "".into(),
            "bogus:x".into(),
        ];
        s.overrides.insert(
            "model:GPT-4o".into(),
            ParallelOverride {
                concurrency: 3,
                refill_attempts: 1,
                trigger_mode: TriggerMode::Hedged,
                hedge_delay_seconds: 5,
            },
        );
        s.overrides.insert(
            "model:not-enabled".into(),
            ParallelOverride {
                concurrency: 3,
                refill_attempts: 1,
                trigger_mode: TriggerMode::Immediate,
                hedge_delay_seconds: 3,
            },
        );
        s.normalize();
        assert_eq!(s.enabled_targets, vec!["model:gpt-4o", "group:g1"]);
        assert_eq!(s.overrides.len(), 1);
        assert!(s.overrides.contains_key("model:GPT-4o"));
        assert!(s.validate().is_ok());
    }

    #[test]
    fn effective_requires_enabled_switch_and_whitelist() {
        let mut s = settings(3);
        s.enabled_targets = vec![model_target_id("gpt-4o")];
        assert!(s.effective_for(&model_target_id("gpt-4o")).is_none());
        s.enabled = true;
        assert!(s.effective_for(&model_target_id("other")).is_none());
        let eff = s
            .effective_for(&model_target_id("GPT-4O"))
            .expect("case-insensitive hit");
        assert_eq!(eff.concurrency, 3);
        assert_eq!(eff.trigger_mode, TriggerMode::Immediate);
        s.overrides.insert(
            model_target_id("gpt-4o"),
            ParallelOverride {
                concurrency: 5,
                refill_attempts: 2,
                trigger_mode: TriggerMode::Hedged,
                hedge_delay_seconds: 2,
            },
        );
        let eff = s.effective_for(&model_target_id("gpt-4o")).unwrap();
        assert_eq!(eff.concurrency, 5);
        assert_eq!(eff.refill_attempts, 2);
        assert_eq!(eff.trigger_mode, TriggerMode::Hedged);
        assert_eq!(eff.hedge_delay_ms, 2000);
    }

    #[test]
    fn revision_changes_with_settings() {
        let a = ParallelPolicySnapshot {
            settings: ParallelSettings::default(),
            configured: false,
        };
        let s = ParallelSettings {
            enabled: true,
            ..Default::default()
        };
        let b = ParallelPolicySnapshot {
            settings: s,
            configured: true,
        };
        assert_ne!(revision(&a), revision(&b));
        assert_eq!(revision(&a).len(), 64);
    }

    #[test]
    fn wire_shape_uses_camel_case_and_rejects_unknown_fields() {
        let s = ParallelSettings::default();
        let value = serde_json::to_value(&s).unwrap();
        assert_eq!(value["spreadMode"], "queue_order");
        assert_eq!(value["triggerMode"], "immediate");
        assert_eq!(value["enabledTargets"], serde_json::json!([]));
        assert!(serde_json::from_value::<ParallelSettings>(json!({ "bogus": 1 })).is_err());
        let parsed: ParallelSettings = serde_json::from_value(json!({
            "enabled": true,
            "concurrency": 4,
            "enabledTargets": ["model:gpt-4o"],
        }))
        .unwrap();
        assert_eq!(parsed.concurrency, 4);
        assert_eq!(parsed.refill_attempts, 4);
    }
}
