//! 统一错误处理策略（对齐 Agent2API v3.5.0-beta.2 `config/error_policy*` 与
//! `core/upstream/error_policy*`；beta.8 补齐插件申报层）。
//!
//! 这里是 **配置面 + 决策面**：
//! - 配置结构 [`ErrorPolicyConfig`]（持久化键语义 = `routingErrorPolicy`）：
//!   `ErrorSettings` 全字段、9 条全局 [`ErrorRule`]、提供商例外 `overrides`；
//! - 默认值 [`default_rules`] 与参考树逐条一致（限流 429 / 额度 429 / 登录 401 /
//!   余额 402 / 连接 5xx / 能力 501 / 请求 400·413·422 / 内容 / 其它兜底）；
//! - 校验 [`ErrorPolicyConfig::validate`]：区间钳制 + 9 条全局规则唯一 + 例外 ≤200；
//! - 旧字段迁移：缺 `[error_policy]` 段时按既有 `[usage]` 重试字段投影成 legacy 快照；
//! - 决策：[`decide`] 把 状态码/业务码 → [`ErrorKind`] → 命中规则 → `action`/`cooldown`，
//!   供数据面路由/冷却链路消费；
//! - **beta.8 插件层（旧 DB 兼容）**：插件申报的默认错误规则与识别映射
//!   （[`PluginErrorRule`] / [`PluginErrorClassification`]）结构保留、参与三层
//!   解析（用户例外 > 插件默认 > 全局），见 [`ErrorPolicyConfig::resolve_with`]。插件
//!   宿主已下线，此处不再有运行时申报入口。
//!
//! AIGX 的 `error_translate` 只负责把上游错误渲染成客户端可见的 OpenAI 错误体；
//! 本模块补的是**重试 / 换号 / 冷却 / 停用**的决策层，两者职责不重叠。
//!
//! 子模块划分（move-only 拆分，对外路径经下方 `pub use` 保持不变）：
//! - [`rules`]：错误大类/动作/冷却枚举、[`ErrorRule`] 与默认规则表；
//! - [`config`]：配置结构、插件申报结构、校验与三层解析；
//! - [`snapshot`]：进程级快照安装/读取/摘要/构造；
//! - [`decide`]：状态码归类、硬停与决策函数。

// 本模块的公开 API 覆盖 beta.2 的完整契约面，部分符号为后续接线/线表预留。
#![allow(dead_code)]

mod config;
mod decide;
mod rules;
mod snapshot;

pub use config::*;
pub use decide::*;
// `rules` 的符号只被本模块树内部（含单测）消费：生产构建不导出（避免
// `pub use` 在私有模块里报 unused_imports），测试构建保留给 `crate::error_policy::*` 路径。
#[cfg(test)]
pub use rules::*;
pub use snapshot::*;

/// 持久化/线表键名（与参考树一致，前端按此键渲染）。
pub const KEY_ERROR_POLICY: &str = "routingErrorPolicy";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;

    #[test]
    fn defaults_have_nine_global_rules_and_validate() {
        let cfg = ErrorPolicyConfig::default();
        assert_eq!(cfg.rules.len(), 9);
        assert!(cfg.validate().is_ok());
        // 全局规则按类型唯一且 id = kind.id()
        for rule in &cfg.rules {
            assert_eq!(rule.id, rule.kind.id());
            assert_eq!(rule.provider, "*");
        }
    }

    #[test]
    fn resolve_prefers_override_then_global() {
        let mut cfg = ErrorPolicyConfig::default();
        let mut over = cfg
            .rules
            .iter()
            .find(|r| r.kind == ErrorKind::RateLimit)
            .cloned()
            .unwrap();
        over.id = "acme-429".into();
        over.name = "Acme 限流".into();
        over.provider = "acme".into();
        over.action = ErrorAction::ReturnError;
        cfg.overrides.push(over);

        let hit = cfg.resolve(ErrorKind::RateLimit, 429, "", "acme", "m");
        assert_eq!(hit.id, "acme-429");
        // 其它 provider 回落全局限流规则
        let global = cfg.resolve(ErrorKind::RateLimit, 429, "", "other", "m");
        assert_eq!(global.id, "rate_limit");
    }

    #[test]
    fn validate_rejects_incomplete_global_rules() {
        let mut cfg = ErrorPolicyConfig::default();
        cfg.rules.pop();
        assert!(cfg.validate().is_err());
    }

    /// v3.5.1：换账号上限默认 5 → 32，上界 10 → 100（上游 `MAX_SWITCHES`）。
    ///
    /// 两个数字必须和配置面同源：默认值跟 `DEFAULT_RETRY_SWITCH_COUNT` 走，
    /// 上界不能比转发层尝试上限小（否则填了也用不上）。
    #[test]
    fn switch_limit_follows_v351_defaults_and_bound() {
        let defaults = ErrorPolicyConfig::default();
        assert_eq!(defaults.switches, 32);
        assert_eq!(
            defaults.switches,
            u64::from(crate::config::DEFAULT_RETRY_SWITCH_COUNT)
        );
        assert!(defaults.validate().is_ok());

        assert_eq!(MAX_SWITCHES, 100);
        // clippy::field_reassign_with_default：Default 之后逐字段赋值会被判警告，
        // 直接在构造器里给（值语义不变）
        let at_max = ErrorPolicyConfig {
            switches: MAX_SWITCHES,
            ..ErrorPolicyConfig::default()
        };
        assert!(at_max.validate().is_ok(), "上界本身必须可保存");
        let over_max = ErrorPolicyConfig {
            switches: MAX_SWITCHES + 1,
            ..at_max.clone()
        };
        assert!(over_max.validate().is_err(), "超上界必须拒绝");

        // 转发层的尝试次数上界要比配置上界多容纳「首发那次」
        assert_eq!(
            crate::config::MAX_SWITCH_ATTEMPTS,
            crate::config::RETRY_MAX_SWITCH_COUNT + 1
        );
        assert!(crate::config::MAX_SWITCH_ATTEMPTS as u64 > MAX_SWITCHES);
    }

    #[test]
    fn kind_classification_covers_common_statuses() {
        assert_eq!(kind_from_status(429, ""), ErrorKind::RateLimit);
        assert_eq!(kind_from_status(402, ""), ErrorKind::Balance);
        assert_eq!(kind_from_status(401, ""), ErrorKind::Auth);
        assert_eq!(kind_from_status(503, ""), ErrorKind::Transient);
        assert_eq!(kind_from_status(400, ""), ErrorKind::BadRequest);
        assert_eq!(kind_from_status(418, ""), ErrorKind::Unknown);
        assert_eq!(
            kind_from_status(200, "insufficient_quota"),
            ErrorKind::Quota
        );
        assert_eq!(kind_from_status(200, "content_filter"), ErrorKind::Content);
    }

    /// v3.5.1 v2：请求有误不再直接拒回，改为换提供商 + 降权（不硬冷却）。
    #[test]
    fn decide_bad_request_switches_provider_and_deprioritizes() {
        let snap = ErrorPolicySnapshot::default();
        let d = decide_with(&snap, "p", "m", 400, "");
        assert!(!d.hard_stop, "v2 起 400 不再无条件硬停");
        assert_eq!(d.action, ErrorAction::SwitchProvider);
        assert!(d.switches());
        assert!(d.deprioritizes());
        assert!(!d.cooldown(), "降权不是硬冷却");
    }

    /// 九条默认规则逐条对照 v3.5.1 `default_rules`(v2)。
    #[test]
    fn default_rules_match_v351_v2() {
        let find = |kind: ErrorKind| {
            default_rules()
                .into_iter()
                .find(|r| r.kind == kind)
                .expect("九条规则齐全")
        };
        for (kind, action, cooldown, secs, exp, scope) in [
            (
                ErrorKind::RateLimit,
                ErrorAction::SwitchAccount,
                CooldownMode::Upstream,
                60,
                false,
                CooldownScope::Auto,
            ),
            (
                ErrorKind::Quota,
                ErrorAction::SwitchAccount,
                CooldownMode::Upstream,
                600,
                true,
                CooldownScope::Auto,
            ),
            (
                ErrorKind::Auth,
                ErrorAction::RefreshThenSwitch,
                CooldownMode::Fixed,
                300,
                true,
                CooldownScope::Account,
            ),
            (
                ErrorKind::Balance,
                ErrorAction::SwitchAccount,
                CooldownMode::Upstream,
                600,
                true,
                CooldownScope::Account,
            ),
            (
                ErrorKind::Transient,
                ErrorAction::RetryThenSwitch,
                CooldownMode::Protection,
                60,
                false,
                CooldownScope::Auto,
            ),
            (
                ErrorKind::Unsupported,
                ErrorAction::SwitchProvider,
                CooldownMode::Deprioritize,
                1800,
                false,
                CooldownScope::Auto,
            ),
            (
                ErrorKind::BadRequest,
                ErrorAction::SwitchProvider,
                CooldownMode::Deprioritize,
                1800,
                false,
                CooldownScope::Auto,
            ),
            (
                ErrorKind::Content,
                ErrorAction::SwitchProvider,
                CooldownMode::Deprioritize,
                1800,
                false,
                CooldownScope::Provider,
            ),
            (
                ErrorKind::Unknown,
                ErrorAction::SwitchAccount,
                CooldownMode::Deprioritize,
                1800,
                false,
                CooldownScope::Auto,
            ),
        ] {
            let r = find(kind);
            assert_eq!(r.action, action, "{} 动作", kind.id());
            assert_eq!(r.cooldown, cooldown, "{} 冷却模式", kind.id());
            assert_eq!(r.fallback_seconds, secs, "{} 冷却时长", kind.id());
            assert_eq!(r.exponential, exp, "{} 指数", kind.id());
            assert_eq!(r.scope, scope, "{} 作用域", kind.id());
        }
    }

    /// v1 默认规则在显式配置加载时升级到 v2；迁移幂等。
    #[test]
    fn v1_defaults_migrate_to_v2_idempotently() {
        let mut config = AppConfig::default();
        let mut settings = ErrorPolicyConfig {
            rules: v1_default_rules(),
            ..Default::default()
        };
        // 用户手改过一条（限流）——迁移不得覆盖。
        settings.rules[0].fallback_seconds = 45;
        config.error_policy = Some(settings);

        let snap = build_snapshot(&config);
        assert!(snap.configured);
        let auth = snap
            .settings
            .rules
            .iter()
            .find(|r| r.kind == ErrorKind::Auth)
            .unwrap();
        assert_eq!(auth.cooldown, CooldownMode::Fixed, "未改过的 v1 规则升级");
        assert_eq!(auth.fallback_seconds, 300);
        let rate = snap
            .settings
            .rules
            .iter()
            .find(|r| r.kind == ErrorKind::RateLimit)
            .unwrap();
        assert_eq!(rate.fallback_seconds, 45, "用户改过的不被覆盖");

        // 幂等：再迁一次结果不变。
        let mut again = snap.settings.clone();
        migrate_untouched_v1_defaults(&mut again);
        assert_eq!(again.rules, snap.settings.rules);
    }

    /// 冷却时长：floor 抬底、指数翻倍、封顶、Fixed 优先取较大值。
    #[test]
    fn policy_cooldown_seconds_honors_floor_cap_and_exponential() {
        let mut rule = ErrorRule {
            id: "x".into(),
            name: "x".into(),
            kind: ErrorKind::Quota,
            extra_kinds: Vec::new(),
            statuses: vec![],
            code: String::new(),
            provider: "*".into(),
            model: String::new(),
            enabled: true,
            action: ErrorAction::SwitchAccount,
            resends: None,
            interval_seconds: None,
            cooldown: CooldownMode::Upstream,
            fallback_seconds: 60,
            exponential: true,
            fallback_cap_seconds: 600,
            scope: CooldownScope::Auto,
        };
        // 第 1 次：60；第 3 次：60×4=240；第 99 次：封顶 600
        assert_eq!(policy_cooldown_seconds(&rule, 0, 1, None), 60);
        assert_eq!(policy_cooldown_seconds(&rule, 0, 3, None), 240);
        assert_eq!(policy_cooldown_seconds(&rule, 0, 99, None), 600);
        // floor 抬底
        assert_eq!(policy_cooldown_seconds(&rule, 300, 1, None), 300);
        // 非指数：固定 fallback，floor 仍抬底
        rule.exponential = false;
        assert_eq!(policy_cooldown_seconds(&rule, 0, 9, None), 60);
        assert_eq!(policy_cooldown_seconds(&rule, 120, 9, None), 120);
        // 上游 Retry-After：Fixed 取 max(上游, fallback)，其余取 max(上游, floor)
        rule.cooldown = CooldownMode::Fixed;
        assert_eq!(policy_cooldown_seconds(&rule, 0, 1, Some(900)), 900);
        assert_eq!(policy_cooldown_seconds(&rule, 0, 1, Some(10)), 60);
        rule.cooldown = CooldownMode::Upstream;
        assert_eq!(policy_cooldown_seconds(&rule, 30, 1, Some(10)), 30);
    }

    /// 能力不支持 501：v2 走换提供商 + 降权，作用域升到 Provider。
    #[test]
    fn decide_unsupported_deprioritizes_provider() {
        let snap = ErrorPolicySnapshot::default();
        let d = decide_with(&snap, "p", "m", 501, "");
        assert!(d.deprioritizes());
        assert!(!d.cooldown());
        assert_eq!(d.scope, CooldownScope::Provider);
        assert_eq!(d.action, ErrorAction::SwitchProvider);
    }

    #[test]
    fn decide_rate_limit_switches_account_and_cools_down() {
        let snap = ErrorPolicySnapshot::default();
        let d = decide_with(&snap, "p", "m", 429, "");
        assert_eq!(d.action, ErrorAction::SwitchAccount);
        assert!(d.switches());
        assert!(!d.hard_stop);
        assert!(d.cooldown());
    }

    #[test]
    fn legacy_projection_from_retry_on_status() {
        let mut config = AppConfig::default();
        {
            let usage = &mut config.usage;
            usage.retry_on_status = vec![402, 429];
            usage.retry_self_count = 2;
        }
        let snap = build_snapshot(&config);
        assert!(!snap.configured);
        assert!(snap.legacy);
        assert_eq!(snap.settings.resends, 2);
        // 402 → Balance 例外一条，429 → RateLimit 例外一条
        assert!(snap.settings.overrides.iter().any(|r| r.id == "legacy-402"));
        assert!(snap.settings.overrides.iter().any(|r| r.id == "legacy-429"));
    }

    #[test]
    fn explicit_section_wins_and_sets_configured() {
        let config = AppConfig {
            error_policy: Some(ErrorPolicyConfig::default()),
            ..AppConfig::default()
        };
        let snap = build_snapshot(&config);
        assert!(snap.configured);
        assert!(!snap.legacy);
    }

    // ── beta.8 插件申报层：三层解析 / 识别映射 / hard-stop ────────────────

    fn plugin_rule(id: &str, kind: ErrorKind, action: ErrorAction) -> PluginErrorRule {
        PluginErrorRule {
            rule: ErrorRule {
                id: format!("plugin:acme:{id}"),
                name: format!("插件规则 {id}"),
                kind,
                extra_kinds: Vec::new(),
                statuses: vec![429],
                code: String::new(),
                provider: "acme".into(),
                model: String::new(),
                enabled: true,
                action,
                resends: None,
                interval_seconds: None,
                cooldown: CooldownMode::Upstream,
                fallback_seconds: 300,
                exponential: false,
                fallback_cap_seconds: 1800,
                scope: CooldownScope::Auto,
            },
            plugin_rule_id: id.into(),
            reason: "插件申报".into(),
        }
    }

    #[test]
    fn resolve_layer_order_override_plugin_global() {
        let cfg = ErrorPolicyConfig::default();
        let plugins = vec![plugin_rule(
            "rl",
            ErrorKind::RateLimit,
            ErrorAction::ReturnError,
        )];

        // 插件层命中（provider=acme 且 429）
        let (hit, source) = cfg.resolve_with(&plugins, ErrorKind::RateLimit, 429, "", "acme", "m");
        assert_eq!(hit.id, "plugin:acme:rl");
        assert_eq!(source, RuleSource::Plugin);

        // 其它 provider 不命中插件层 → 全局
        let (global, source) =
            cfg.resolve_with(&plugins, ErrorKind::RateLimit, 429, "", "other", "m");
        assert_eq!(global.id, "rate_limit");
        assert_eq!(source, RuleSource::Global);

        // 用户例外（同 id 覆盖插件规则）最优先
        let mut with_override = cfg.clone();
        with_override.overrides.push(ErrorRule {
            id: "plugin:acme:rl".into(),
            name: "我改过的".into(),
            kind: ErrorKind::RateLimit,
            extra_kinds: Vec::new(),
            statuses: vec![429],
            code: String::new(),
            provider: "acme".into(),
            model: String::new(),
            enabled: true,
            action: ErrorAction::SwitchProvider,
            resends: None,
            interval_seconds: None,
            cooldown: CooldownMode::None,
            fallback_seconds: 60,
            exponential: false,
            fallback_cap_seconds: 1800,
            scope: CooldownScope::Provider,
        });
        let (hit, source) =
            with_override.resolve_with(&plugins, ErrorKind::RateLimit, 429, "", "acme", "m");
        assert_eq!(hit.id, "plugin:acme:rl");
        assert_eq!(
            hit.action,
            ErrorAction::SwitchProvider,
            "用户改写后的动作生效"
        );
        assert_eq!(source, RuleSource::Override);
    }

    #[test]
    fn plugin_specificity_model_beats_statuses() {
        let cfg = ErrorPolicyConfig::default();
        let mut narrow = plugin_rule("narrow", ErrorKind::RateLimit, ErrorAction::RetryThenSwitch);
        narrow.rule.model = "acme-pro".into();
        let broad = plugin_rule("broad", ErrorKind::RateLimit, ErrorAction::ReturnError);
        // narrow 在前也会被 broad 先命中？不——特异性评分 model > code > statuses，
        // 窄者胜，与顺序无关。
        let plugins = vec![broad, narrow];
        let (hit, _) =
            cfg.resolve_with(&plugins, ErrorKind::RateLimit, 429, "", "acme", "acme-pro");
        assert_eq!(
            hit.id, "plugin:acme:narrow",
            "带 model 条件的插件规则特异性更高"
        );
    }

    #[test]
    fn declared_classifications_reclassify_and_hard_stop() {
        let snap = ErrorPolicySnapshot::default();
        // 插件说 418 + code=tea_time 是限流 → AIGX 静态推断 418 = Unknown，
        // 识别映射应把 kind 改成 RateLimit。
        let declared = DeclaredErrorPolicy {
            rules: vec![plugin_rule(
                "rl",
                ErrorKind::RateLimit,
                ErrorAction::SwitchAccount,
            )],
            classifications: vec![PluginErrorClassification {
                kind: ErrorKind::RateLimit,
                statuses: vec![418],
                codes: vec![],
                scope: Some(CooldownScope::Model),
                hard_stop: false,
            }],
        };
        let d = decide_with_declared(&snap, &declared, "acme", "m", 418, "");
        assert_eq!(
            d.kind,
            ErrorKind::RateLimit,
            "识别映射改写 Unknown → RateLimit"
        );
        assert_eq!(d.action, ErrorAction::SwitchAccount, "三层解析命中插件规则");
        assert!(!d.hard_stop);

        // hard_stop 建议：非例外来源采纳
        let stopping = DeclaredErrorPolicy {
            rules: vec![],
            classifications: vec![PluginErrorClassification {
                kind: ErrorKind::Unknown,
                statuses: vec![599],
                codes: vec![],
                scope: None,
                hard_stop: true,
            }],
        };
        let d2 = decide_with_declared(&snap, &stopping, "acme", "m", 599, "");
        assert!(d2.hard_stop, "插件 hard_stop 建议生效");
        assert_eq!(d2.action, ErrorAction::ReturnError);
    }

    #[test]
    fn infer_exception_kind_from_plugin_conditions() {
        let cfg = ErrorPolicyConfig::default();
        let mut conditioned =
            plugin_rule("secret-code", ErrorKind::Quota, ErrorAction::SwitchAccount);
        conditioned.rule.statuses.clear();
        conditioned.rule.code = "acme_daily_cap".into();
        // 未知状态码 500 + 业务码 → 插件条件规则反推出 Quota
        let inferred = cfg.infer_exception_kind(&[conditioned], 500, "acme_daily_cap", "acme", "m");
        assert_eq!(inferred, Some(ErrorKind::Quota));
    }

    #[test]
    fn extra_kinds_and_rule_retry_overrides_validate_and_resolve() {
        let mut cfg = ErrorPolicyConfig::default();
        let mut over = cfg
            .rules
            .iter()
            .find(|r| r.kind == ErrorKind::RateLimit)
            .cloned()
            .unwrap();
        over.id = "rule-agentrouter-429".into();
        over.name = "AgentRouter · 429 持续重试".into();
        over.provider = "agentrouter".into();
        over.extra_kinds = vec![ErrorKind::Quota];
        over.action = ErrorAction::RetryThenSwitch;
        over.resends = Some(10);
        over.interval_seconds = Some(1);
        over.cooldown = CooldownMode::None;
        cfg.overrides.push(over);

        assert!(cfg.validate().is_ok(), "附加类型与规则级重发参数合法");
        // 同一条 429 规则同时命中 rate_limit 与 quota
        let (hit, source) =
            cfg.resolve_with(&[], ErrorKind::RateLimit, 429, "", "agentrouter", "m");
        assert_eq!(hit.id, "rule-agentrouter-429");
        assert_eq!(source, RuleSource::Override);
        let (hit, _) = cfg.resolve_with(&[], ErrorKind::Quota, 429, "", "agentrouter", "m");
        assert_eq!(hit.id, "rule-agentrouter-429");
        assert_eq!(hit.resends, Some(10));
        assert_eq!(hit.interval_seconds, Some(1));

        // 决策沿用规则级重发间隔
        let snap = ErrorPolicySnapshot {
            settings: cfg.clone(),
            configured: true,
            legacy: false,
        };
        let d = decide_with(&snap, "agentrouter", "m", 429, "");
        assert_eq!(d.interval_ms, 1_000);
        assert_eq!(d.rule.id, "rule-agentrouter-429");

        // 校验边界：附加类型不能与主类型相同或重复，规则级重发越界拒绝
        let mut bad = cfg.clone();
        bad.overrides[0].extra_kinds = vec![ErrorKind::RateLimit];
        assert!(bad.validate().is_err());
        let mut dup = cfg.clone();
        dup.overrides[0].extra_kinds = vec![ErrorKind::Quota, ErrorKind::Quota];
        assert!(dup.validate().is_err());
        let mut over_resends = cfg.clone();
        over_resends.overrides[0].resends = Some(11);
        assert!(over_resends.validate().is_err());
        let mut over_interval = cfg.clone();
        over_interval.overrides[0].interval_seconds = Some(301);
        assert!(over_interval.validate().is_err());
        // 全局规则不允许附加类型或单独重发条件
        let mut global_extra = ErrorPolicyConfig::default();
        global_extra.rules[0].extra_kinds = vec![ErrorKind::Quota];
        assert!(global_extra.validate().is_err());
        let mut global_retry = ErrorPolicyConfig::default();
        global_retry.rules[0].resends = Some(1);
        assert!(global_retry.validate().is_err());
    }

    #[test]
    fn v2_balance_default_migrates_to_latest() {
        let mut cfg = ErrorPolicyConfig::default();
        cfg.rules[3] = v2_default_balance_rule();
        assert_eq!(cfg.rules[3].kind, ErrorKind::Balance);
        migrate_untouched_v1_defaults(&mut cfg);
        let balance = cfg
            .rules
            .iter()
            .find(|r| r.kind == ErrorKind::Balance)
            .unwrap();
        assert!(
            balance.exponential,
            "未改过的 v2 余额不足规则升级为指数退避"
        );
        assert_eq!(balance.fallback_cap_seconds, 21_600);
        // 用户改过的余额不足规则保持原样
        let mut touched = ErrorPolicyConfig::default();
        touched.rules[3] = v2_default_balance_rule();
        touched.rules[3].fallback_seconds = 42;
        migrate_untouched_v1_defaults(&mut touched);
        assert_eq!(touched.rules[3].fallback_seconds, 42);
        assert!(!touched.rules[3].exponential);
    }

    #[test]
    fn plugin_hard_stop_ignored_when_user_overrode() {
        let mut snap = ErrorPolicySnapshot::default();
        // 用户对同一插件规则 id 建了例外 → 插件的 hard_stop 不再压过用户选择。
        snap.settings.overrides.push(ErrorRule {
            id: "plugin:acme:rl".into(),
            name: "用户例外".into(),
            kind: ErrorKind::RateLimit,
            extra_kinds: Vec::new(),
            statuses: vec![418],
            code: String::new(),
            provider: "acme".into(),
            model: String::new(),
            enabled: true,
            action: ErrorAction::SwitchAccount,
            resends: None,
            interval_seconds: None,
            cooldown: CooldownMode::None,
            fallback_seconds: 60,
            exponential: false,
            fallback_cap_seconds: 1800,
            scope: CooldownScope::Auto,
        });
        let declared = DeclaredErrorPolicy {
            rules: vec![],
            classifications: vec![PluginErrorClassification {
                kind: ErrorKind::RateLimit,
                statuses: vec![418],
                codes: vec![],
                scope: None,
                hard_stop: true,
            }],
        };
        let d = decide_with_declared(&snap, &declared, "acme", "m", 418, "");
        assert_eq!(
            d.action,
            ErrorAction::SwitchAccount,
            "用户例外动作生效（插件 hard_stop 不覆盖）"
        );
        assert!(!d.hard_stop);
    }
}
