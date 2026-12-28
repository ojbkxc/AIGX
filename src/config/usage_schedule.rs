//! 余额自动查询调度策略配置（结构源自 A2A `config/usage_schedule.rs`）。
//!
//! 原统一控制账号余额自动查询的四组调度参数——AIGX 未移植 A2A 的 `usage_query`
//! 全局定时 sweep（该配置无运行期消费者）：
//! 1. **活跃调用后快速补查**：近期发生真实模型调用后缩短冷却补查，兼顾余额限制器时效；
//! 2. **空闲账号自动降频**：长期无模型调用的启用账号进入长间隔队列，减少无意义探测；
//! 3. **已禁用账号策略**：按最低间隔降频、跟随账号间隔或跳过自动查询；
//! 4. **同出口防风控错峰**：同提供商多账号共用直连或同一代理时按出口串行错峰。
//!
//! 诚实口径：`PUT /api/usage-schedule` 已拒绝写入任何非空补丁（返回 400），本结构仅用于
//! 兼容读取存量 `config.toml` 的 `[usage_schedule]` 段与 `GET` 回显；请勿在 UI 暗示其生效。
//! AIGX 实际的按账号定时读额度由 `provider_accounts/usage_jobs.rs` 的按账号间隔独立驱动。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// 云端配置键（A2A `KEY_USAGE_SCHEDULE`；AIGX 侧仅作审计/文档标识）。
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub const KEY_USAGE_SCHEDULE: &str = "usageQuerySchedule";

// ── 默认值（对齐当前云端 beta 调小版）────────────────────────────────

pub const DEFAULT_ACTIVE_RECHECK_ENABLED: bool = true;
pub const DEFAULT_ACTIVE_WINDOW_MINUTES: i64 = 10;
pub const DEFAULT_ACTIVE_RECHECK_SECONDS: i64 = 60;
pub const DEFAULT_ACTIVE_SETTLE_SECONDS: i64 = 10;

pub const DEFAULT_IDLE_THROTTLE_ENABLED: bool = true;
pub const DEFAULT_IDLE_MIN_INTERVAL_MINUTES: i64 = 10;
pub const DEFAULT_SHARED_EGRESS_IDLE_MIN_MINUTES: i64 = 15;

pub const DEFAULT_DISABLED_MIN_INTERVAL_MINUTES: i64 = 20;

pub const DEFAULT_SHARED_EGRESS_STAGGER_ENABLED: bool = true;
pub const DEFAULT_SHARED_EGRESS_STAGGER_SECONDS: i64 = 10;

// ── 上下界（与云端逐项一致）──────────────────────────────────────────

pub const MIN_ACTIVE_WINDOW_MINUTES: i64 = 1;
pub const MAX_ACTIVE_WINDOW_MINUTES: i64 = 1440;
pub const MIN_ACTIVE_RECHECK_SECONDS: i64 = 30;
pub const MAX_ACTIVE_RECHECK_SECONDS: i64 = 3600;
pub const MIN_ACTIVE_SETTLE_SECONDS: i64 = 0;
pub const MAX_ACTIVE_SETTLE_SECONDS: i64 = 300;
pub const MIN_IDLE_INTERVAL_MINUTES: i64 = 1;
pub const MAX_IDLE_INTERVAL_MINUTES: i64 = 1440;
pub const MIN_DISABLED_INTERVAL_MINUTES: i64 = 1;
pub const MAX_DISABLED_INTERVAL_MINUTES: i64 = 1440;
pub const MIN_SHARED_EGRESS_STAGGER_SECONDS: i64 = 5;
pub const MAX_SHARED_EGRESS_STAGGER_SECONDS: i64 = 600;

/// 已禁用账号在自动余额查询中的调度策略。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DisabledAccountScheduleMode {
    /// 按最低间隔降频轮询（默认 20 分钟）。
    #[default]
    Throttle,
    /// 不施加禁用降频，跟随账号自身配置的查询间隔。
    FollowAccount,
    /// 跳过自动查询（手动查询余额不受影响）。
    Skip,
}

impl DisabledAccountScheduleMode {
    #[allow(dead_code)] // 预留/线表符号：前端文案与审计展示用（见 main.rs 债务清单）
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Throttle => "throttle",
            Self::FollowAccount => "followAccount",
            Self::Skip => "skip",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "throttle" => Some(Self::Throttle),
            "followAccount" => Some(Self::FollowAccount),
            "skip" => Some(Self::Skip),
            _ => None,
        }
    }
}

/// 全局余额自动查询调度策略（扁平 camelCase，与云端 `UsageScheduleSettings` 同形）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageScheduleSettings {
    #[serde(default = "default_active_recheck_enabled")]
    pub active_recheck_enabled: bool,
    #[serde(default = "default_active_window_minutes")]
    pub active_window_minutes: i64,
    #[serde(default = "default_active_recheck_seconds")]
    pub active_recheck_seconds: i64,
    #[serde(default = "default_active_settle_seconds")]
    pub active_settle_seconds: i64,
    #[serde(default = "default_idle_throttle_enabled")]
    pub idle_throttle_enabled: bool,
    #[serde(default = "default_idle_min_interval_minutes")]
    pub idle_min_interval_minutes: i64,
    #[serde(default = "default_shared_egress_idle_min_minutes")]
    pub shared_egress_idle_min_minutes: i64,
    #[serde(default)]
    pub disabled_mode: DisabledAccountScheduleMode,
    #[serde(default = "default_disabled_min_interval_minutes")]
    pub disabled_min_interval_minutes: i64,
    #[serde(default = "default_shared_egress_stagger_enabled")]
    pub shared_egress_stagger_enabled: bool,
    #[serde(default = "default_shared_egress_stagger_seconds")]
    pub shared_egress_stagger_seconds: i64,
}

fn default_active_recheck_enabled() -> bool {
    DEFAULT_ACTIVE_RECHECK_ENABLED
}
fn default_active_window_minutes() -> i64 {
    DEFAULT_ACTIVE_WINDOW_MINUTES
}
fn default_active_recheck_seconds() -> i64 {
    DEFAULT_ACTIVE_RECHECK_SECONDS
}
fn default_active_settle_seconds() -> i64 {
    DEFAULT_ACTIVE_SETTLE_SECONDS
}
fn default_idle_throttle_enabled() -> bool {
    DEFAULT_IDLE_THROTTLE_ENABLED
}
fn default_idle_min_interval_minutes() -> i64 {
    DEFAULT_IDLE_MIN_INTERVAL_MINUTES
}
fn default_shared_egress_idle_min_minutes() -> i64 {
    DEFAULT_SHARED_EGRESS_IDLE_MIN_MINUTES
}
fn default_disabled_min_interval_minutes() -> i64 {
    DEFAULT_DISABLED_MIN_INTERVAL_MINUTES
}
fn default_shared_egress_stagger_enabled() -> bool {
    DEFAULT_SHARED_EGRESS_STAGGER_ENABLED
}
fn default_shared_egress_stagger_seconds() -> i64 {
    DEFAULT_SHARED_EGRESS_STAGGER_SECONDS
}

impl Default for UsageScheduleSettings {
    fn default() -> Self {
        Self {
            active_recheck_enabled: DEFAULT_ACTIVE_RECHECK_ENABLED,
            active_window_minutes: DEFAULT_ACTIVE_WINDOW_MINUTES,
            active_recheck_seconds: DEFAULT_ACTIVE_RECHECK_SECONDS,
            active_settle_seconds: DEFAULT_ACTIVE_SETTLE_SECONDS,
            idle_throttle_enabled: DEFAULT_IDLE_THROTTLE_ENABLED,
            idle_min_interval_minutes: DEFAULT_IDLE_MIN_INTERVAL_MINUTES,
            shared_egress_idle_min_minutes: DEFAULT_SHARED_EGRESS_IDLE_MIN_MINUTES,
            disabled_mode: DisabledAccountScheduleMode::Throttle,
            disabled_min_interval_minutes: DEFAULT_DISABLED_MIN_INTERVAL_MINUTES,
            shared_egress_stagger_enabled: DEFAULT_SHARED_EGRESS_STAGGER_ENABLED,
            shared_egress_stagger_seconds: DEFAULT_SHARED_EGRESS_STAGGER_SECONDS,
        }
    }
}

/// PUT /api/usage-schedule 的部分更新补丁（`None` = 保持当前值）。
///
/// 字段仅由 [`UsageScheduleSettings::apply`] 读取：当前版本 PUT 对非空补丁一律 400
/// （无全局 sweep 消费者），`apply` 只服务单测。`allow(dead_code)` 避免 rustc
/// dead_code 分析忽略派生 `PartialEq` 后把字段误报为「只写不读」。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[allow(dead_code)]
pub struct UsageSchedulePatch {
    pub active_recheck_enabled: Option<bool>,
    pub active_window_minutes: Option<i64>,
    pub active_recheck_seconds: Option<i64>,
    pub active_settle_seconds: Option<i64>,
    pub idle_throttle_enabled: Option<bool>,
    pub idle_min_interval_minutes: Option<i64>,
    pub shared_egress_idle_min_minutes: Option<i64>,
    pub disabled_mode: Option<DisabledAccountScheduleMode>,
    pub disabled_min_interval_minutes: Option<i64>,
    pub shared_egress_stagger_enabled: Option<bool>,
    pub shared_egress_stagger_seconds: Option<i64>,
}

impl UsageScheduleSettings {
    /// 应用部分更新（未给出的字段保持当前值）。
    ///
    /// 当前版本无全局 sweep 消费者：管理面 PUT 一律拒绝非空补丁（见
    /// `api/admin/usage_schedule.rs`），生产路径不调用，保留给单测锁口径。
    #[allow(dead_code)]
    pub fn apply(mut self, patch: UsageSchedulePatch) -> Self {
        if let Some(value) = patch.active_recheck_enabled {
            self.active_recheck_enabled = value;
        }
        if let Some(value) = patch.active_window_minutes {
            self.active_window_minutes = value;
        }
        if let Some(value) = patch.active_recheck_seconds {
            self.active_recheck_seconds = value;
        }
        if let Some(value) = patch.active_settle_seconds {
            self.active_settle_seconds = value;
        }
        if let Some(value) = patch.idle_throttle_enabled {
            self.idle_throttle_enabled = value;
        }
        if let Some(value) = patch.idle_min_interval_minutes {
            self.idle_min_interval_minutes = value;
        }
        if let Some(value) = patch.shared_egress_idle_min_minutes {
            self.shared_egress_idle_min_minutes = value;
        }
        if let Some(value) = patch.disabled_mode {
            self.disabled_mode = value;
        }
        if let Some(value) = patch.disabled_min_interval_minutes {
            self.disabled_min_interval_minutes = value;
        }
        if let Some(value) = patch.shared_egress_stagger_enabled {
            self.shared_egress_stagger_enabled = value;
        }
        if let Some(value) = patch.shared_egress_stagger_seconds {
            self.shared_egress_stagger_seconds = value;
        }
        self
    }

    /// 全量校验（任一越界拒绝保存）。
    ///
    /// 与 `apply` 同理：PUT 已不消费补丁，仅单测锁口径（越界/边界值断言）。
    #[allow(dead_code)]
    pub fn validate(&self) -> Result<(), String> {
        if !(MIN_ACTIVE_WINDOW_MINUTES..=MAX_ACTIVE_WINDOW_MINUTES)
            .contains(&self.active_window_minutes)
        {
            return Err(format!(
                "活跃时间窗口必须是 {MIN_ACTIVE_WINDOW_MINUTES}~{MAX_ACTIVE_WINDOW_MINUTES} 分钟的整数"
            ));
        }
        if !(MIN_ACTIVE_RECHECK_SECONDS..=MAX_ACTIVE_RECHECK_SECONDS)
            .contains(&self.active_recheck_seconds)
        {
            return Err(format!(
                "调用后补查间隔必须是 {MIN_ACTIVE_RECHECK_SECONDS}~{MAX_ACTIVE_RECHECK_SECONDS} 秒的整数"
            ));
        }
        if !(MIN_ACTIVE_SETTLE_SECONDS..=MAX_ACTIVE_SETTLE_SECONDS)
            .contains(&self.active_settle_seconds)
        {
            return Err(format!(
                "调用落账缓冲必须是 {MIN_ACTIVE_SETTLE_SECONDS}~{MAX_ACTIVE_SETTLE_SECONDS} 秒的整数"
            ));
        }
        if !(MIN_IDLE_INTERVAL_MINUTES..=MAX_IDLE_INTERVAL_MINUTES)
            .contains(&self.idle_min_interval_minutes)
        {
            return Err(format!(
                "空闲最短刷新间隔必须是 {MIN_IDLE_INTERVAL_MINUTES}~{MAX_IDLE_INTERVAL_MINUTES} 分钟的整数"
            ));
        }
        if !(MIN_IDLE_INTERVAL_MINUTES..=MAX_IDLE_INTERVAL_MINUTES)
            .contains(&self.shared_egress_idle_min_minutes)
        {
            return Err(format!(
                "同出口空闲最短间隔必须是 {MIN_IDLE_INTERVAL_MINUTES}~{MAX_IDLE_INTERVAL_MINUTES} 分钟的整数"
            ));
        }
        if !(MIN_DISABLED_INTERVAL_MINUTES..=MAX_DISABLED_INTERVAL_MINUTES)
            .contains(&self.disabled_min_interval_minutes)
        {
            return Err(format!(
                "已禁用账号最短间隔必须是 {MIN_DISABLED_INTERVAL_MINUTES}~{MAX_DISABLED_INTERVAL_MINUTES} 分钟的整数"
            ));
        }
        if !(MIN_SHARED_EGRESS_STAGGER_SECONDS..=MAX_SHARED_EGRESS_STAGGER_SECONDS)
            .contains(&self.shared_egress_stagger_seconds)
        {
            return Err(format!(
                "同出口错峰间隔必须是 {MIN_SHARED_EGRESS_STAGGER_SECONDS}~{MAX_SHARED_EGRESS_STAGGER_SECONDS} 秒的整数"
            ));
        }
        Ok(())
    }

    /// 容错归一（配置加载/快照安装用）：越界字段逐项回落默认值。
    ///
    /// 与 [`Self::validate`] 的分工：管理面 PUT 严格拒绝坏值；`config.toml`
    /// 手改出的越界值不能拖垮整个调度（对齐云端 `from_raw` 的逐项回落）。
    pub fn sanitized(self) -> Self {
        let defaults = Self::default();
        Self {
            active_window_minutes: if (MIN_ACTIVE_WINDOW_MINUTES..=MAX_ACTIVE_WINDOW_MINUTES)
                .contains(&self.active_window_minutes)
            {
                self.active_window_minutes
            } else {
                defaults.active_window_minutes
            },
            active_recheck_seconds: if (MIN_ACTIVE_RECHECK_SECONDS..=MAX_ACTIVE_RECHECK_SECONDS)
                .contains(&self.active_recheck_seconds)
            {
                self.active_recheck_seconds
            } else {
                defaults.active_recheck_seconds
            },
            active_settle_seconds: if (MIN_ACTIVE_SETTLE_SECONDS..=MAX_ACTIVE_SETTLE_SECONDS)
                .contains(&self.active_settle_seconds)
            {
                self.active_settle_seconds
            } else {
                defaults.active_settle_seconds
            },
            idle_min_interval_minutes: if (MIN_IDLE_INTERVAL_MINUTES..=MAX_IDLE_INTERVAL_MINUTES)
                .contains(&self.idle_min_interval_minutes)
            {
                self.idle_min_interval_minutes
            } else {
                defaults.idle_min_interval_minutes
            },
            shared_egress_idle_min_minutes: if (MIN_IDLE_INTERVAL_MINUTES
                ..=MAX_IDLE_INTERVAL_MINUTES)
                .contains(&self.shared_egress_idle_min_minutes)
            {
                self.shared_egress_idle_min_minutes
            } else {
                defaults.shared_egress_idle_min_minutes
            },
            disabled_min_interval_minutes: if (MIN_DISABLED_INTERVAL_MINUTES
                ..=MAX_DISABLED_INTERVAL_MINUTES)
                .contains(&self.disabled_min_interval_minutes)
            {
                self.disabled_min_interval_minutes
            } else {
                defaults.disabled_min_interval_minutes
            },
            shared_egress_stagger_seconds: if (MIN_SHARED_EGRESS_STAGGER_SECONDS
                ..=MAX_SHARED_EGRESS_STAGGER_SECONDS)
                .contains(&self.shared_egress_stagger_seconds)
            {
                self.shared_egress_stagger_seconds
            } else {
                defaults.shared_egress_stagger_seconds
            },
            ..self
        }
    }
}

/// 从云端形状的 raw 对象容错读取（缺项/越界逐项回落默认）。
///
/// AIGX 的持久化是 `config.toml` 强类型段；本函数留给「A2A 账号/配置导入」
/// 与单测复用（与云端 `from_raw` 同口径）。
#[allow(dead_code)] // 预留/线表符号：A2A 配置导入接线前仅单测使用（见 main.rs 债务清单）
pub fn from_raw(raw: &Map<String, Value>) -> UsageScheduleSettings {
    let Some(obj) = raw.get(KEY_USAGE_SCHEDULE).and_then(Value::as_object) else {
        return UsageScheduleSettings::default();
    };
    from_object(obj)
}

/// 从扁平 camelCase JSON 对象容错读取（[`from_raw`] 的内层）。
#[allow(dead_code)] // 同上（from_raw 的配套解析）
pub fn from_object(obj: &Map<String, Value>) -> UsageScheduleSettings {
    let default = UsageScheduleSettings::default;
    let int_or = |key: &str, min: i64, max: i64, fallback: i64| {
        obj.get(key)
            .and_then(Value::as_i64)
            .filter(|value| (min..=max).contains(value))
            .unwrap_or(fallback)
    };
    let bool_or =
        |key: &str, fallback: bool| obj.get(key).and_then(Value::as_bool).unwrap_or(fallback);
    let d = default();
    UsageScheduleSettings {
        active_recheck_enabled: bool_or("activeRecheckEnabled", d.active_recheck_enabled),
        active_window_minutes: int_or(
            "activeWindowMinutes",
            MIN_ACTIVE_WINDOW_MINUTES,
            MAX_ACTIVE_WINDOW_MINUTES,
            d.active_window_minutes,
        ),
        active_recheck_seconds: int_or(
            "activeRecheckSeconds",
            MIN_ACTIVE_RECHECK_SECONDS,
            MAX_ACTIVE_RECHECK_SECONDS,
            d.active_recheck_seconds,
        ),
        active_settle_seconds: int_or(
            "activeSettleSeconds",
            MIN_ACTIVE_SETTLE_SECONDS,
            MAX_ACTIVE_SETTLE_SECONDS,
            d.active_settle_seconds,
        ),
        idle_throttle_enabled: bool_or("idleThrottleEnabled", d.idle_throttle_enabled),
        idle_min_interval_minutes: int_or(
            "idleMinIntervalMinutes",
            MIN_IDLE_INTERVAL_MINUTES,
            MAX_IDLE_INTERVAL_MINUTES,
            d.idle_min_interval_minutes,
        ),
        shared_egress_idle_min_minutes: int_or(
            "sharedEgressIdleMinMinutes",
            MIN_IDLE_INTERVAL_MINUTES,
            MAX_IDLE_INTERVAL_MINUTES,
            d.shared_egress_idle_min_minutes,
        ),
        disabled_mode: obj
            .get("disabledMode")
            .and_then(Value::as_str)
            .and_then(DisabledAccountScheduleMode::parse)
            .unwrap_or(d.disabled_mode),
        disabled_min_interval_minutes: int_or(
            "disabledMinIntervalMinutes",
            MIN_DISABLED_INTERVAL_MINUTES,
            MAX_DISABLED_INTERVAL_MINUTES,
            d.disabled_min_interval_minutes,
        ),
        shared_egress_stagger_enabled: bool_or(
            "sharedEgressStaggerEnabled",
            d.shared_egress_stagger_enabled,
        ),
        shared_egress_stagger_seconds: int_or(
            "sharedEgressStaggerSeconds",
            MIN_SHARED_EGRESS_STAGGER_SECONDS,
            MAX_SHARED_EGRESS_STAGGER_SECONDS,
            d.shared_egress_stagger_seconds,
        ),
    }
}

// ── 进程级快照 ──────────────────────────────────────────────────────

/// 进程级快照：**当前只写不读**——AIGX 未实现消费它的 `usage_query` 全局 sweep，
/// `PUT /api/usage-schedule` 非空写入已被拒绝；`install_usage_schedule` 仅由
/// `ConfigManager` 加载存量配置时同步，不代表任何后台定时查询在按此执行。
static INSTALLED: std::sync::OnceLock<std::sync::RwLock<UsageScheduleSettings>> =
    std::sync::OnceLock::new();

fn cell() -> &'static std::sync::RwLock<UsageScheduleSettings> {
    INSTALLED.get_or_init(|| std::sync::RwLock::new(UsageScheduleSettings::default()))
}

/// 安装快照（启动加载 / 配置保存后调用；越界字段逐项回落默认）。
pub fn install_usage_schedule(settings: UsageScheduleSettings) {
    *cell().write().unwrap_or_else(|error| error.into_inner()) = settings.sanitized();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_settings_match_beta_and_pass_validation() {
        let settings = UsageScheduleSettings::default();
        assert_eq!(settings.active_window_minutes, 10);
        assert_eq!(settings.active_recheck_seconds, 60);
        assert_eq!(settings.active_settle_seconds, 10);
        assert_eq!(settings.idle_min_interval_minutes, 10);
        assert_eq!(settings.shared_egress_idle_min_minutes, 15);
        assert_eq!(settings.disabled_min_interval_minutes, 20);
        assert_eq!(settings.shared_egress_stagger_seconds, 10);
        assert!(settings.active_recheck_enabled);
        assert!(settings.idle_throttle_enabled);
        assert!(settings.shared_egress_stagger_enabled);
        assert_eq!(
            settings.disabled_mode,
            DisabledAccountScheduleMode::Throttle
        );
        assert!(settings.validate().is_ok());
    }

    /// 校验拒绝越界；sanitized 逐项回落默认。
    #[test]
    fn validate_rejects_and_sanitize_falls_back_per_field() {
        let bad = UsageScheduleSettings {
            active_window_minutes: 0,
            active_recheck_seconds: 10,
            active_settle_seconds: 301,
            idle_min_interval_minutes: 0,
            shared_egress_idle_min_minutes: 5000,
            disabled_min_interval_minutes: 0,
            shared_egress_stagger_seconds: 1,
            ..UsageScheduleSettings::default()
        };
        assert!(bad.validate().is_err(), "越界必须拒绝保存");
        let sane = bad.sanitized();
        let defaults = UsageScheduleSettings::default();
        assert_eq!(sane.active_window_minutes, defaults.active_window_minutes);
        assert_eq!(sane.active_recheck_seconds, defaults.active_recheck_seconds);
        assert_eq!(sane.active_settle_seconds, defaults.active_settle_seconds);
        assert_eq!(
            sane.idle_min_interval_minutes,
            defaults.idle_min_interval_minutes
        );
        assert_eq!(
            sane.shared_egress_idle_min_minutes,
            defaults.shared_egress_idle_min_minutes
        );
        assert_eq!(
            sane.disabled_min_interval_minutes,
            defaults.disabled_min_interval_minutes
        );
        assert_eq!(
            sane.shared_egress_stagger_seconds,
            defaults.shared_egress_stagger_seconds
        );
        // 未越界字段保持原值
        assert!(sane.validate().is_ok());
    }

    /// 边界值本身可保存（闭区间）。
    #[test]
    fn bounds_are_inclusive() {
        let at_bounds = UsageScheduleSettings {
            active_window_minutes: MAX_ACTIVE_WINDOW_MINUTES,
            active_recheck_seconds: MIN_ACTIVE_RECHECK_SECONDS,
            active_settle_seconds: MIN_ACTIVE_SETTLE_SECONDS,
            idle_min_interval_minutes: MAX_IDLE_INTERVAL_MINUTES,
            shared_egress_idle_min_minutes: MIN_IDLE_INTERVAL_MINUTES,
            disabled_min_interval_minutes: MAX_DISABLED_INTERVAL_MINUTES,
            shared_egress_stagger_seconds: MIN_SHARED_EGRESS_STAGGER_SECONDS,
            ..UsageScheduleSettings::default()
        };
        assert!(at_bounds.validate().is_ok());
        assert_eq!(at_bounds.sanitized(), at_bounds);
        let stagger_max = UsageScheduleSettings {
            shared_egress_stagger_seconds: MAX_SHARED_EGRESS_STAGGER_SECONDS,
            ..UsageScheduleSettings::default()
        };
        assert!(stagger_max.validate().is_ok());
    }

    /// 部分更新只改给出的字段。
    #[test]
    fn patch_applies_only_given_fields() {
        let base = UsageScheduleSettings::default();
        let next = base.apply(UsageSchedulePatch {
            active_recheck_enabled: Some(false),
            disabled_mode: Some(DisabledAccountScheduleMode::Skip),
            shared_egress_stagger_seconds: Some(45),
            ..UsageSchedulePatch::default()
        });
        assert!(!next.active_recheck_enabled);
        assert_eq!(next.disabled_mode, DisabledAccountScheduleMode::Skip);
        assert_eq!(next.shared_egress_stagger_seconds, 45);
        assert_eq!(next.active_window_minutes, base.active_window_minutes);
        assert_eq!(next.idle_throttle_enabled, base.idle_throttle_enabled);
    }

    /// 扁平 camelCase 序列化与反序列化（缺项按默认）。
    #[test]
    fn serde_uses_flat_camel_case_with_defaults() {
        let value = serde_json::to_value(UsageScheduleSettings::default()).unwrap();
        assert_eq!(value["activeRecheckEnabled"], json!(true));
        assert_eq!(value["activeWindowMinutes"], json!(10));
        assert_eq!(value["disabledMode"], json!("throttle"));
        assert!(value.get("activeRecheck").is_none(), "必须是扁平形状");

        let parsed: UsageScheduleSettings = serde_json::from_value(json!({
            "activeWindowMinutes": 30,
            "disabledMode": "followAccount"
        }))
        .unwrap();
        assert_eq!(parsed.active_window_minutes, 30);
        assert_eq!(
            parsed.disabled_mode,
            DisabledAccountScheduleMode::FollowAccount
        );
        assert_eq!(parsed.active_recheck_seconds, 60, "缺项回落默认");
    }

    /// 云端 raw 形状容错读取：坏字段逐项回落。
    #[test]
    fn from_raw_falls_back_per_field() {
        let mut raw = Map::new();
        raw.insert(
            KEY_USAGE_SCHEDULE.to_string(),
            json!({
                "activeRecheckEnabled": false,
                "activeWindowMinutes": 0,
                "activeRecheckSeconds": 120,
                "disabledMode": "skip",
                "sharedEgressStaggerSeconds": 1
            }),
        );
        let parsed = from_raw(&raw);
        assert!(!parsed.active_recheck_enabled);
        assert_eq!(
            parsed.active_window_minutes, DEFAULT_ACTIVE_WINDOW_MINUTES,
            "0 越界回落默认"
        );
        assert_eq!(parsed.active_recheck_seconds, 120);
        assert_eq!(parsed.disabled_mode, DisabledAccountScheduleMode::Skip);
        assert_eq!(
            parsed.shared_egress_stagger_seconds, DEFAULT_SHARED_EGRESS_STAGGER_SECONDS,
            "1 低于下限回落默认"
        );
    }

    /// 枚举字面量与解析互逆（前端契约 throttle|followAccount|skip）。
    #[test]
    fn disabled_mode_parse_roundtrip() {
        for mode in [
            DisabledAccountScheduleMode::Throttle,
            DisabledAccountScheduleMode::FollowAccount,
            DisabledAccountScheduleMode::Skip,
        ] {
            assert_eq!(
                DisabledAccountScheduleMode::parse(mode.as_str()),
                Some(mode)
            );
        }
        assert_eq!(DisabledAccountScheduleMode::parse("unknown"), None);
        assert_eq!(
            DisabledAccountScheduleMode::default(),
            DisabledAccountScheduleMode::Throttle
        );
    }
}
