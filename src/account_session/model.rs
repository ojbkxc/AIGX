//! 账号会话数据模型 —— 渠道内的账号级调度单元。
//!
//! 一个 `AccountSession` 代表「渠道下的一把上游凭证」：上游地址、凭证、
//! 出口代理、优先级/权重/并发上限，以及运行态统计与按上游真名的冷却表。
//!
//! 设计要点（参照 Agent2API 的踩坑结论）：
//! - 凭证不进 `Channel` 结构，独立 KV（`acctses:{channel_id}:{id}`），
//!   避免渠道调度克隆与日志泄漏凭证；
//! - 冷却键必须是**上游真名**（映射后的模型名），否则映射渠道的冷却永远
//!   命中不到同一模型；
//! - `in_flight` 是运行态并发计数，不落盘。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// 凭证形态：粘贴型 API Key（鉴权头由 provider 协议决定）。
pub const CREDENTIAL_KIND_API_KEY: &str = "api_key";
/// 凭证形态：登录态（Cookie / JWT + 专用请求头，如 Cline / Qoder / Trae）。
pub const CREDENTIAL_KIND_SESSION: &str = "session";
/// 凭证形态：免鉴权（bridge 不发送鉴权头，用于 IP 白名单型上游）。
pub const CREDENTIAL_KIND_NONE: &str = "none";

/// `cooldowns` 里的整号冷却哨兵键。
///
/// 账号级限流（429 + account/organization 措辞）、认证失败、余额耗尽
/// 影响的是**整个账号**而不是某个模型。用 `"*"` 占位避免逐模型写一遍
/// （漏掉未请求过的模型会让它们仍被调度）。`"*"` 不是合法的上游模型名
/// （模型名只允许字母数字与 `- _ . / :`），不会与真实模型冲突。
pub const ACCOUNT_WIDE_COOLDOWN: &str = "*";

/// 配置态：登录态已被上游拒绝，**需要人工重新登录**（#35 C1）。
///
/// 只出现在**不可自动续期**的家（loomy 这类 `!supports_refresh` 的 session
/// 型供应商）：上游把凭据本身拒了（401/403），AIGX 手里没有 refresh token，
/// 谁也续不了——除了人来登一次，没有任何自动路径能救。
///
/// 为什么要单独一个值而不是复用 `disabled`（lead 派单口径）：
/// - `disabled` = 管理员**主动**关的，恢复动作是「重新启用」；
/// - `needs_relogin` = 上游踢的，恢复动作是「重新登录（换凭据）」；
///   把二者混成一个值，运维面板就会让人去点一个点了也没用的开关。
///
/// 与 `expires_at` 无关：本状态**不改** `expires_at`（不写估算过期时间，
/// 那是「两周后集体假红」的坑）。
pub const STATUS_NEEDS_RELOGIN: &str = "needs_relogin";

/// 连续被上游拒绝多少次才认定「登录态已死」（#35 C1）。
///
/// 3 次是**假阳性与真静默的折中**：上游偶发 401（网关抖动、时钟偏差、
/// 单号被限流误判）不该把账号打成「等人来登」；但真死了又不该像现在
/// 这样只写 cooldown、面板上一片 `enabled` 无人知晓。
pub const RELOGIN_REJECTION_THRESHOLD: u64 = 3;

/// 到期提醒提前量（秒）——固定寿命上游在到期前 3 天提醒重登（#35 C2）。
pub const RELOGIN_REMINDER_BEFORE_SECS: i64 = 3 * 24 * 3600;

/// 已**取证确认**的登录态寿命（provider → 秒）。
///
/// ⚠️ 只收有确证的家，别填估算值。loomy 的依据是登录请求里的
/// `expire: 14 * 24 * 3600`（`account_login/loomy.rs`），上游 14 天硬寿命；
/// 其余家（含其它 session 型供应商）的真实存活期没有证据（#36 取证域），
/// 写进来就会在两周后集体假红。**不在表里 = 不出到期提醒**（宁缺勿假红），
/// 真死了由 C1 的上游实证链（连续 401/403）兜住。
///
/// 为什么写在 model 而不是 `registry::SessionMeta`：这条表只服务 #35 的
/// 提醒判定，放 catalog 会让「ProviderSpec 声明了 TTL」与「我们取证确认了
/// TTL」两种语义混成一件事。
const RELOGIN_KNOWN_TTL_SECS: &[(&str, i64)] = &[("loomy", 14 * 24 * 3600)];

/// 该 provider 已确证的登录态寿命（秒）；`None` = 未知/不过期，不提醒。
pub fn relogin_ttl_secs(provider: &str) -> Option<i64> {
    RELOGIN_KNOWN_TTL_SECS
        .iter()
        .find(|(name, _)| *name == provider)
        .map(|(_, secs)| *secs)
}

// ── 插件账号契约（对齐 Agent2API v3.5.0-beta.1）────────────────────
//
// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
// 账号池里的一行现在有两种形态：
// 1. **原生账号**：凭证在 `credential`（AIGX 既有形态，加密落盘）；
// 2. **插件账号**：凭证是插件自己产出的**不透明 JSON**（`plugin_secret`），
//    展示字段是插件自报的 `plugin_public`，插件私有状态在 `plugin_state`
//    （带 CAS revision）。网关不理解 secret 的内部结构，只按白名单派生
//    公开标量（hasAccessToken / canRefresh / expiresAt）。

/// 插件状态表的总量上限（2 MiB，与 A2A `plugin_state_compare_exchange` 同口径）。
pub const PLUGIN_STATE_MAX_BYTES: usize = 2 * 1024 * 1024;
/// 单账号插件状态的键数上限。
pub const PLUGIN_STATE_MAX_KEYS: usize = 128;
/// 插件状态键长度上限。
pub const PLUGIN_STATE_MAX_KEY_LEN: usize = 160;

/// 余额自动查询的执行参数（对齐 A2A 的 per-account `usageQuery`）。
///
/// `AccountSession.usage_query_interval_secs` 负责「多久查一次」；本结构
/// 负责「这一次查询怎么跑」：失败重试次数、单次超时与调度模式。缺省值与
/// A2A 相同（retries=3、timeout=60s、schedule_mode=global）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageQuerySettings {
    /// 失败重试次数（0 = 不重试；上限 [`MAX_USAGE_QUERY_RETRIES`]）。
    #[serde(default = "default_usage_retries")]
    pub retries: u32,
    /// 单次查询超时（秒，15..=[`MAX_USAGE_QUERY_TIMEOUT_SECS`]）。
    ///
    /// 接收 A2A 的 `timeoutSeconds` 写法（导入 A2A 账号时该键是驼峰）。
    #[serde(default = "default_usage_timeout", alias = "timeoutSeconds")]
    pub timeout_seconds: u64,
    /// 调度模式：`global`（默认，跟随全局补查/降频/错峰策略）或
    /// `fixed`（严格按账号自身间隔，跳过全局策略）。
    ///
    /// 序列化键为 snake_case `schedule_mode`；`alias = "scheduleMode"` 兼容
    /// A2A 账号导入的驼峰写法（与 `timeout_seconds` 的 alias 惯例一致）。
    #[serde(default, alias = "scheduleMode")]
    pub schedule_mode: UsageScheduleMode,
}

/// 单账号余额查询调度模式（A2A `UsageScheduleMode`）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageScheduleMode {
    /// 遵循全局智能调度策略（默认：活跃补查、空闲/禁用降频、同出口错峰）。
    #[default]
    Global,
    /// 严格按账号设定的固定间隔执行，跳过全局补查、降频与同出口错峰。
    Fixed,
}

impl UsageScheduleMode {
    #[allow(dead_code)] // 预留/线表符号：前端契约/审计展示用（见 main.rs 债务清单）
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Fixed => "fixed",
        }
    }

    #[allow(dead_code)] // 预留/线表符号：字符串入口解析（serde 之外，见 main.rs 债务清单）
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "global" => Some(Self::Global),
            "fixed" => Some(Self::Fixed),
            _ => None,
        }
    }
}

/// A2A `DEFAULT_QUERY_RETRIES`。
pub const DEFAULT_USAGE_QUERY_RETRIES: u32 = 3;
/// A2A `MAX_QUERY_RETRIES`。
pub const MAX_USAGE_QUERY_RETRIES: u32 = 10;
/// A2A `DEFAULT_QUERY_TIMEOUT_SECONDS`。
pub const DEFAULT_USAGE_QUERY_TIMEOUT_SECS: u64 = 60;
/// A2A `MAX_QUERY_TIMEOUT_SECONDS`。
pub const MAX_USAGE_QUERY_TIMEOUT_SECS: u64 = 180;
/// A2A 超时下限。
pub const MIN_USAGE_QUERY_TIMEOUT_SECS: u64 = 15;

fn default_usage_retries() -> u32 {
    DEFAULT_USAGE_QUERY_RETRIES
}

fn default_usage_timeout() -> u64 {
    DEFAULT_USAGE_QUERY_TIMEOUT_SECS
}

impl Default for UsageQuerySettings {
    fn default() -> Self {
        Self {
            retries: DEFAULT_USAGE_QUERY_RETRIES,
            timeout_seconds: DEFAULT_USAGE_QUERY_TIMEOUT_SECS,
            schedule_mode: UsageScheduleMode::Global,
        }
    }
}

impl UsageQuerySettings {
    /// 归一化：越界值收进合法区间（与 A2A `query_retries_of` /
    /// `query_timeout_of` 的过滤口径一致——越界回落缺省，不 clamp）。
    pub fn normalized(&self) -> Self {
        Self {
            retries: if self.retries <= MAX_USAGE_QUERY_RETRIES {
                self.retries
            } else {
                DEFAULT_USAGE_QUERY_RETRIES
            },
            timeout_seconds: if (MIN_USAGE_QUERY_TIMEOUT_SECS..=MAX_USAGE_QUERY_TIMEOUT_SECS)
                .contains(&self.timeout_seconds)
            {
                self.timeout_seconds
            } else {
                DEFAULT_USAGE_QUERY_TIMEOUT_SECS
            },
            // 枚举没有非法态，原样保留（缺省 Global）。
            schedule_mode: self.schedule_mode,
        }
    }
}

/// 「余额不足处理」设置（A2A 兼容字段 `lowBalance`：`{mode, threshold}`）。
///
/// 对齐 Agent2API `usage_records::default_low_balance` / 旧 `normalize_low_balance`：
/// - `mode = off`：不处理（阈值归零存放，不留「关了还挂旧阈值」的脏数据）；
/// - `mode = skip`：最近读数**严格小于**阈值时选路跳过（余额回升自动恢复）；
/// - `mode = disable`：同 skip 档，语义上是整号禁用（AIGX 选号层同样按跳过消费，
///   与扁平 `limiters` 的 disable 动作一致）；
/// - 缺省按 provider 区分：`cline-free` 免费池余额贴 0 是常态 → `off`；
///   其余 → `skip`、阈值 [`DEFAULT_LOW_BALANCE_THRESHOLD`]。
///
/// 优先级：显式 `limiters`（扁平规则）是源真值；没有余额规则时按本字段推导
/// （与上游「限制器上线后 lowBalance 只是兼容入口」同一取舍）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LowBalanceSetting {
    /// `off` / `skip` / `disable`。
    #[serde(default = "default_low_balance_mode_skip")]
    pub mode: String,
    /// 余额阈值（off 档恒 0；其它档必须有限且 > 0）。
    #[serde(default)]
    pub threshold: f64,
}

/// 余额不足档的缺省阈值（A2A `DEFAULT_LOW_BALANCE_THRESHOLD`）。
pub const DEFAULT_LOW_BALANCE_THRESHOLD: f64 = 1.0;

fn default_low_balance_mode_skip() -> String {
    "skip".to_string()
}

/// 各 provider 缺省的「余额不足处理」档（A2A `default_low_balance_mode`）。
///
/// Cline 免费池 → `off`（余额长期贴 0 / 欠费是常态，默认跳过会把整个池从
/// 选路里剔掉）；其余 provider → `skip`（没钱让路、有钱照常）。
pub fn default_low_balance_mode(provider: &str) -> &'static str {
    match provider {
        "cline-free" => "off",
        _ => "skip",
    }
}

/// 缺省档的完整形状（与上游 `default_low_balance` 一致：off 档阈值归零）。
pub fn default_low_balance(provider: &str) -> LowBalanceSetting {
    if default_low_balance_mode(provider) == "off" {
        LowBalanceSetting {
            mode: "off".to_string(),
            threshold: 0.0,
        }
    } else {
        LowBalanceSetting {
            mode: "skip".to_string(),
            threshold: DEFAULT_LOW_BALANCE_THRESHOLD,
        }
    }
}

impl Default for LowBalanceSetting {
    fn default() -> Self {
        default_low_balance("")
    }
}

impl LowBalanceSetting {
    /// 写入侧归一化（A2A `normalize_low_balance`）：
    /// mode 三选一；off 档阈值归零；skip/disable 档要求阈值有限且 > 0。
    pub fn normalized(&self) -> Result<Self, String> {
        let mode = self.mode.trim();
        if !matches!(mode, "off" | "skip" | "disable") {
            return Err("余额不足的处理方式必须是「不处理 / 跳过 / 禁用」之一".to_string());
        }
        if mode == "off" {
            return Ok(Self {
                mode: "off".to_string(),
                threshold: 0.0,
            });
        }
        if !self.threshold.is_finite() || self.threshold <= 0.0 {
            return Err("余额阈值必须是大于 0 的数字".to_string());
        }
        Ok(Self {
            mode: mode.to_string(),
            threshold: self.threshold,
        })
    }

    /// 该档是否应拦截（skip / disable）。
    pub fn blocks(&self) -> bool {
        matches!(self.mode.as_str(), "skip" | "disable")
    }

    /// 最近读数（`available`）是否低于阈值（等于阈值仍可用，与上游同口径）。
    pub fn under_threshold(&self, available: f64) -> bool {
        self.blocks() && available < self.threshold
    }
}

/// 一条账号限制规则（余额 / Token 两类，对齐前端 `LimiterRule` 与 Agent2API
/// 的 `accounts-dialog-limiter`；JSON 字段名与 Agent2API `LimiterRule::to_json`
/// 同名：`type` / `action` / `threshold` / `reset` / `period` / `enabled`）。
///
/// 语义（本任务先落地存储与回显，调度器消费在后续任务接入）：
/// - `balance`：账号余额低于 `threshold` 时触发（跟随余额读数，无窗口概念）；
/// - `token`：`reset = daily` 自然日（每天 0 点重置）或 `reset = fixed` 固定
///   `period` 秒窗口内，累计消耗达到 `threshold` 时触发；
/// - 动作 `skip` = 选号阶段跳过该账号（余额回升 / 周期重置后自动恢复）；
///   `disable` = 停用该账号（需手动重新启用）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AccountLimiterRule {
    /// 规则类型：`balance` / `token`（`type` 是 Rust 关键字，serde rename）。
    #[serde(rename = "type", default)]
    pub kind: String,
    /// 触发动作：`skip` / `disable`。
    #[serde(default)]
    pub action: String,
    /// 阈值：余额数值（balance）或 Token 个数（token），恒 > 0。
    #[serde(default)]
    pub threshold: f64,
    /// Token 规则的重置方式：`fixed` / `daily`；balance 规则不携带。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset: Option<String>,
    /// Token 固定周期的秒数（30 分钟 ~ 24 小时，与前端口径一致）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<u64>,
    /// 规则开关（缺省启用；`enabled: false` 的规则保留但不生效）。
    #[serde(default = "default_limiter_enabled")]
    pub enabled: bool,
}

fn default_limiter_enabled() -> bool {
    true
}

/// Token 固定周期的合法区间（秒），与前端 `TOKEN_PERIOD_MIN/MAX_SECS` 同口径。
const TOKEN_PERIOD_MIN_SECS: u64 = 30 * 60;
const TOKEN_PERIOD_MAX_SECS: u64 = 24 * 3600;

/// 单账号限制规则条数上限（防一次性灌入海量规则拖慢选号）。
const MAX_LIMITER_RULES: usize = 50;

impl AccountLimiterRule {
    /// 写入前的基本合法性校验；错误返回中文文案（前端 toast 直接展示）。
    ///
    /// 周期区间与前端同一套硬约束 —— 前端表单已卡 30 分钟 ~ 24 小时，
    /// 后端再卡一道是防绕过前端直调 API 填进病态值。
    pub fn validate(&self) -> Result<(), String> {
        if self.kind != "balance" && self.kind != "token" {
            return Err(format!("限制器类型必须是 balance 或 token：{}", self.kind));
        }
        if self.action != "skip" && self.action != "disable" {
            return Err(format!("限制器动作必须是 skip 或 disable：{}", self.action));
        }
        if !self.threshold.is_finite() || self.threshold <= 0.0 {
            return Err("限制阈值必须是大于 0 的数字".to_string());
        }
        if self.kind == "token" {
            match self.reset.as_deref() {
                Some("fixed") => {
                    let period = self.period.unwrap_or(0);
                    if !(TOKEN_PERIOD_MIN_SECS..=TOKEN_PERIOD_MAX_SECS).contains(&period) {
                        return Err("重置周期必须是 30 分钟 ~ 24 小时".to_string());
                    }
                }
                // daily 没有周期长度，只有「每天 0 点」这一个锚点
                Some("daily") => {}
                other => {
                    return Err(format!(
                        "Token 规则的重置方式必须是 fixed 或 daily：{:?}",
                        other
                    ));
                }
            }
        }
        Ok(())
    }
}

/// 校验一批限制规则（条数上限 + 逐条合法性）；任何一条非法即整体失败。
///
/// 任何一条非法就整单拒绝：半保存的限制器（部分生效部分忽略）比不保存
/// 更难排查。
pub fn validate_limiter_rules(rules: &[AccountLimiterRule]) -> Result<(), String> {
    if rules.len() > MAX_LIMITER_RULES {
        return Err(format!("限制规则最多 {MAX_LIMITER_RULES} 条"));
    }
    for rule in rules {
        rule.validate()?;
    }
    Ok(())
}

/// 粘贴型凭证。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Credential {
    /// 凭证形态（`api_key` / `none`）。
    #[serde(default = "default_credential_kind")]
    pub kind: String,
    /// 主密钥；落盘前加密（见 [`crate::account_session::secret`]）。
    ///
    /// 大多数家只��这一个字段（单 token / cookie / key）。
    #[serde(default)]
    pub secret: String,
    /// 额外凭证字段（多层凭证）。
    ///
    /// 有些家要的不止一个值 —— Agent2API 的账号记录就是**扁平 JSON**：
    /// Trae 要 `accessToken` + `refreshToken` + `deviceId` + `machineId` + `uid`，
    /// CodeArts 要 `access_key_id` + `secret_access_key` + `security_token`，
    /// OfficeAce 要**两层**（网关凭据 `model_app_key`/`model_app_secret` +
    /// 控制面临时 AK/SK/STS）。单 secret 字段承载不了这些。
    ///
    /// 这里放**除主密钥外**的具名字段；主密钥仍走 `secret`（多数家与
    /// Agent2API 的 `accessToken`/`token`/`cookie` 对应）。
    ///
    /// 值同样加密落盘（与 `secret` 同信封）。
    #[serde(default)]
    pub fields: std::collections::HashMap<String, String>,
}

impl Default for Credential {
    fn default() -> Self {
        Self {
            kind: default_credential_kind(),
            secret: String::new(),
            fields: std::collections::HashMap::new(),
        }
    }
}

fn default_credential_kind() -> String {
    CREDENTIAL_KIND_API_KEY.to_string()
}

impl Credential {
    /// 明文密钥。
    ///
    /// 认三种存储形态（见 [`crate::account_session::secret::open_secret`]）：
    /// `enc1:`（AES-256-GCM 真加密）、`enc:`（旧的可逆 base64 混淆，存量）、
    /// 明文（尚未加密的存量）。
    pub fn secret_plain(&self) -> String {
        crate::account_session::secret::open_secret(
            &self.secret,
            &crate::account_session::secret::data_dir(),
        )
    }

    /// 落盘前的加密副本。
    ///
    /// 新写入一律用 `enc1:`（AES-256-GCM，密钥在库外的 `account.key`）；
    /// 已是信封的原样返回（幂等）。加密失败时**不退化成明文** —— 那样等于
    /// 让「加密」变成摆设。
    pub fn encoded(&self) -> Self {
        let mut next = self.clone();
        let dir = crate::account_session::secret::data_dir();
        next.secret = crate::account_session::secret::seal_or_keep(&next.secret, &dir);
        for value in next.fields.values_mut() {
            if !value.is_empty() && !value.starts_with("enc1:") {
                *value = crate::account_session::secret::seal_or_keep(value, &dir);
            }
        }
        if next.kind.is_empty() {
            next.kind = default_credential_kind();
        }
        next
    }

    /// 取一个具名凭证字段的明文。
    ///
    /// `name` 为空时返回主密钥（`secret`）—— 调用方可以只问「这个家的
    /// 凭证」而不用关心它落在 `secret` 还是 `fields`。
    pub fn field_plain(&self, name: &str) -> String {
        if name.is_empty() {
            return self.secret_plain();
        }
        self.fields
            .get(name)
            .map(|v| {
                crate::account_session::secret::open_secret(
                    v,
                    &crate::account_session::secret::data_dir(),
                )
            })
            .unwrap_or_default()
    }

    /// 设一个具名凭证字段（明文入，明文存 —— 落盘前由 `encoded` 处理）。
    pub fn set_field(&mut self, name: &str, value: &str) {
        if name.is_empty() {
            self.secret = value.to_string();
        } else {
            self.fields.insert(name.to_string(), value.to_string());
        }
    }

    /// 这个家需要哪些具名字段（不含主密钥）。
    ///
    /// 移植 Agent2API 的账号结构时按它填 —— 少填的字段在调用处会拿到空串，
    /// 上游会明确报「缺什么」，而不是静默用空值发请求。
    pub fn field_names(&self) -> Vec<&str> {
        let mut names: Vec<&str> = self.fields.keys().map(|k| k.as_str()).collect();
        names.sort_unstable();
        names
    }
}

/// 渠道下的单个上游账号。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSession {
    pub id: String,
    /// 归属渠道（`ChannelType::Account` 渠道的 id）。
    #[serde(default)]
    pub channel_id: String,
    #[serde(default)]
    pub name: String,
    /// 上游协议类型（`registry::ProviderSpec::kind`）。
    #[serde(default = "default_provider")]
    pub provider: String,
    /// 账号级上游地址；空 = 用 provider 目录里的默认地址。
    #[serde(default)]
    pub base_url: String,
    /// 账号级对话路径覆盖（如 `/api/chat`）；空 = 默认 `<base>/chat/completions`。
    ///
    /// 登录态型供应商的私有接口常常不是标准 OpenAI 路径，用它来定「请求形态」。
    #[serde(default)]
    pub chat_path: Option<String>,
    #[serde(default)]
    pub credential: Credential,
    /// 账号级出口代理（`http://` / `https://` / `socks5://`）；空 = 直连。
    #[serde(default)]
    pub proxy: Option<String>,
    /// 配置态状态：`enabled` / `disabled` / `expired`。
    #[serde(default = "default_status")]
    pub status: String,
    /// 优先级（数值越大越优先，同优先级按权重随机）。
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_weight")]
    pub weight: u32,
    /// 手动排序（同 `priority` 组内**升序先试**；0 = 存量中位，负数置顶）。
    ///
    /// 由管理面「置顶 / 整队重排」写入（SPEC 1.0.49 §9）：`promote` 写
    /// 组内最小 - 1，`PUT /order` 按数组顺序写 index + 1。只影响同
    /// `priority` 组内的选号次序，**不改变** `priority` 语义；存量数据
    /// 全为 0（`serde(default)`），整组同档 → 选路行为与改造前一致。
    #[serde(default)]
    pub sort_order: i64,
    /// 单账号并发上限（0 = 不限制）。
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: u32,
    /// 单账号每分钟最大请求数（RPM，60 秒滑动窗口；0 = 不限制）。
    ///
    /// 由 [`crate::account_session::rpm::AccountRateLimiter`] 在选号准入时
    /// 原子占位；满额账号按「并发满」同一口径进候选队尾兜底。
    #[serde(default)]
    pub max_rpm: u32,
    /// 账号级模型白名单（空 = 不限，跟随渠道）。
    #[serde(default)]
    pub models: Vec<String>,
    /// 可见模型名 → 上游真名别名（**仅当目录明确声明上游真名且与可见名不同**）。
    ///
    /// 由目录应用（`catalog::apply_catalog_to_session`）写入，数据面按账号逐次
    /// 命中后把出站 `model` 换成上游真名（见 `bridge::account::AccountBridge`）。
    /// 空 = 全部原样透传（与改造前一致，存量零迁移）。键是客户端可见名，
    /// 值是上游清单实际写法；两者相同则不落表。
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_aliases: HashMap<String, String>,
    /// 账号级额外请求头（登录态型供应商用：逐家补齐专用头，如 `x-token` / `origin`）。
    ///
    /// 与 provider 目录里的默认头合并，同名时以账号级为准；
    /// 值里的 `{credential}` 会被替换成凭证明文。
    #[serde(default)]
    pub extra_headers: HashMap<String, String>,
    /// 账号限制规则（余额 / Token 两类，见 [`AccountLimiterRule`]）。
    ///
    /// 空数组 = 未配置限制（与字段缺省同义）。随账号 KV 一起落盘；
    /// 调度器在选号阶段消费（后续任务接入）。
    #[serde(default)]
    pub limiters: Vec<AccountLimiterRule>,
    /// 限制条件组（Phase1-A2 契约，对齐上游 core/limiter Group）。
    ///
    /// **双读**：非空时优先生效；为空时把 [`Self::limiters`] 扁平规则降维
    /// 成单条件组（`limiter::groups_from_flat`），存量数据零迁移。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub limiter_groups: Vec<crate::account_session::limiter::LimiterGroup>,
    /// 续期令牌（refreshToken / Coding Plan JWT / deviceId 等）。
    ///
    /// 与 `credential.secret` 同口径落盘（`enc1:` AES-256-GCM，见
    /// [`crate::account_session::secret`]；存量 `enc:` 读兼容）。AIGX 目前
    /// **不自动续期**（各家续期接口不同、失败形态各异），这个字段先存下来，
    /// 供后续接入各家 refresh 链路与手工导出使用；空 = 该家没有续期凭证。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub refresh_secret: String,
    /// 上游真名 → 冷却到期 unix 秒。
    ///
    /// 特殊键 [`ACCOUNT_WIDE_COOLDOWN`]（`"*"`）表示**整号冷却**：账号级
    /// 限流 / 认证失败 / 余额耗尽会让该账号所有模型都不可用，此时逐模型
    /// 写一遍既浪费存储又漏掉未请求过的模型。前端展示时 `*` 渲染成
    /// 「全部模型」。
    #[serde(default)]
    pub cooldowns: HashMap<String, i64>,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub success_count: u64,
    #[serde(default)]
    pub error_count: u64,
    /// 连续失败次数（成功即清零；用于指数退避，区别于累计 `error_count`）。
    #[serde(default)]
    pub consecutive_errors: u64,
    /// 累计成功请求延迟（毫秒），与 `success_count` 求均值。
    #[serde(default)]
    pub total_latency_ms: u64,
    /// 凭证过期时间（unix 秒；None / 0 = 不过期）。
    #[serde(default)]
    pub expires_at: Option<i64>,
    /// 连续被上游拒绝**凭证本身**的次数（401/403 且该家不可自动续期）。
    ///
    /// 与 [`Self::consecutive_errors`] 不同：那个是「这次请求失败了」（含
    /// 限流、网络抖动），这个是「上游说这把钥匙不是钥匙」。成功一次即清零；
    /// 达到 [`RELOGIN_REJECTION_THRESHOLD`] 转 [`STATUS_NEEDS_RELOGIN`]（#35 C1）。
    #[serde(default)]
    pub consecutive_rejections: u64,
    /// 本次登录态的建立时间（unix 秒）。**只在登录成功落盘处写**，
    /// 运行期不改动；`None` = 存量数据（升级前建的账号）或非登录态型。
    ///
    /// 用途是 #35 C2 的到期提醒：`logged_in_at + 已确证寿命` 才是提醒锚点。
    /// 刻意与 [`Self::expires_at`] 分开——后者是上游给的**权威**过期时间，
    /// Loomy 这类根本不给（只有我们请求时 `expire: 14d` 的一厢情愿），
    /// 拿估算值填它会让选路在两周后集体假红（lead 红线：不写估算 expires_at）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logged_in_at: Option<i64>,
    /// 最近一次「登录态即将到期」提醒的发出时间（unix 秒，#35 C2）。
    ///
    /// 去重位：同一轮登录态只提醒一次。重登成功时 `logged_in_at` 被刷新，
    /// `relogin_notified_at < logged_in_at` → 下一轮到期重新计入提醒。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relogin_notified_at: Option<i64>,
    /// 运行态并发占用（不落盘）。
    #[serde(skip)]
    pub in_flight: u32,
    /// 余额自动查询间隔（秒）。`None` / 0 = 关闭（默认）。
    ///
    /// 对照 Agent2API 的 per-account `usageQuery`：每个账号独立定频，
    /// 由 `account_session::usage_query` 的巡检按到期判定触发。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_query_interval_secs: Option<u64>,
    /// 上次余额查询时间（unix 秒；`None` = 从未查过）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_balance_at: Option<i64>,
    /// 上次余额查询结果快照（归一后的 `AccountBalance` 形状）。
    ///
    /// 存快照而不是只存数字：前端要展示明细桶与订阅信息，且查询可能失败
    /// （失败时保留上一次成功的快照，只更新 `last_balance_error`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_balance: Option<serde_json::Value>,
    /// 上次余额查询失败原因（成功后清空）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_balance_error: Option<String>,

    // ── 插件账号契约（A2A v3.5.0-beta.1）────────────────────────────
    //
    // 全部 `serde(default)`：存量账号 JSON 没有这些键，读回来落在
    // 「非插件账号」的零值上，调度行为与改造前逐字节等价。
    /// 插件凭证（**不透明 JSON**，密钥由插件自己定义；网关不解析其结构）。
    ///
    /// 与 `credential` 并存：原生账号走 `credential`，插件账号走本字段；
    /// 两者都不进日志与公开投影。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_secret: Option<serde_json::Value>,
    /// 插件公开视图（插件 `account.view` / 登录结果的展示字段）。
    ///
    /// 公开出口前会过滤敏感键（见 [`crate::account_session::plugin`]），
    /// 但**写入时**原样保存——插件可能需要私有字段参与自己的展示逻辑。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_public: Option<serde_json::Value>,
    /// 插件私有状态表：`{key: {revision, schema, value}}`。
    ///
    /// 读写走比较-交换（[`crate::account_session::plugin`] 的 CAS 方法），
    /// 总量 ≤ [`PLUGIN_STATE_MAX_BYTES`]、键数 ≤ [`PLUGIN_STATE_MAX_KEYS`]。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_state: Option<serde_json::Value>,
    /// 插件身份提示（A2A `pluginIdentity`）：插件自报的稳定身份串。
    ///
    /// 主键归并不信任它单独成立——与 provider + 身份字段摘要（uid/email/
    /// accountId…）联合判定，见 `plugin::derive_account_id`。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub identity_key: String,
    /// 插件账号「需重新登录」标记（A2A 顶层 `needsRelogin`）。
    ///
    /// 与 [`Self::status`] 的 `needs_relogin` 是同一语义的两个来源：原生
    /// 账号由连续 401/403 计数翻转 status，插件账号由插件自报本字段。
    /// [`Self::needs_relogin`] 方法把两者合并成一个问法。
    #[serde(default)]
    pub needs_relogin: bool,
    /// 账号是否在管理面列表默认隐藏（A2A `hiddenAccounts` 的逐账号来源）。
    #[serde(default)]
    pub hidden: bool,
    /// 插件账号的逐模型限流标记（A2A `rateLimits`：`{model: {...}}`）。
    #[serde(default)]
    pub rate_limits: serde_json::Map<String, serde_json::Value>,
    /// 是否允许选路跳过该账号（A2A `allowRouteSkip`，缺省 true）。
    ///
    /// `false` = 该账号只允许「显式指定」时使用，自动选路跳过。选路消费
    /// 由后续任务接入；本波先保证字段与导入/导出/回显闭环。
    #[serde(default = "default_allow_route_skip")]
    pub allow_route_skip: bool,
    /// 插件账号的出站 User-Agent 覆盖（空 = 用 provider 默认）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub user_agent: String,
    /// 余额查询的执行参数（重试 / 超时）；缺省 = A2A 默认值。
    #[serde(default)]
    pub usage_query: UsageQuerySettings,
    /// 余额不足处理（A2A 兼容字段 `lowBalance`）。缺省 = 按 provider 推导
    /// （[`default_low_balance`]）；显式 `limiters` 里的余额规则优先。
    #[serde(default, alias = "lowBalance", skip_serializing_if = "Option::is_none")]
    pub low_balance: Option<LowBalanceSetting>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_allow_route_skip() -> bool {
    true
}

fn default_provider() -> String {
    crate::account_session::registry::DEFAULT_PROVIDER_KIND.to_string()
}

fn default_status() -> String {
    "enabled".to_string()
}

fn default_weight() -> u32 {
    1
}

fn default_max_concurrency() -> u32 {
    3
}

/// 单账号每分钟最大请求数（RPM）上限（对齐任务口径；0 = 不限）。
///
/// 管理面单账号/批量更新共用：超过该值的写入直接 400，防止误填巨大值
/// 让限制形同虚设。
pub const MAX_RPM_LIMIT: u32 = 10_000;

impl AccountSession {
    /// 新建账号（字段默认值集中在此，批量导入/管理接口共用）。
    pub fn new(channel_id: impl Into<String>, name: impl Into<String>) -> Self {
        let now = chrono::Utc::now().timestamp();
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            channel_id: channel_id.into(),
            name: name.into(),
            provider: default_provider(),
            base_url: String::new(),
            chat_path: None,
            credential: Credential::default(),
            proxy: None,
            status: default_status(),
            priority: 0,
            weight: default_weight(),
            sort_order: 0,
            max_concurrency: default_max_concurrency(),
            max_rpm: 0,
            models: Vec::new(),
            model_aliases: HashMap::new(),
            extra_headers: HashMap::new(),
            limiters: Vec::new(),
            limiter_groups: Vec::new(),
            refresh_secret: String::new(),
            cooldowns: HashMap::new(),
            last_used_at: None,
            last_error: None,
            success_count: 0,
            error_count: 0,
            consecutive_errors: 0,
            total_latency_ms: 0,
            expires_at: None,
            consecutive_rejections: 0,
            logged_in_at: None,
            relogin_notified_at: None,
            in_flight: 0,
            usage_query_interval_secs: None,
            last_balance_at: None,
            last_balance: None,
            last_balance_error: None,
            plugin_secret: None,
            plugin_public: None,
            plugin_state: None,
            identity_key: String::new(),
            needs_relogin: false,
            hidden: false,
            rate_limits: serde_json::Map::new(),
            allow_route_skip: default_allow_route_skip(),
            user_agent: String::new(),
            usage_query: UsageQuerySettings::default(),
            low_balance: None,
            created_at: now,
            updated_at: now,
        }
    }

    /// 是否插件账号（凭证在 `plugin_secret`，网关不解析结构）。
    pub fn is_plugin_account(&self) -> bool {
        self.plugin_secret.is_some()
    }

    /// 配置态是否启用。
    pub fn is_enabled(&self) -> bool {
        self.status == "enabled"
    }

    /// 配置态是否「等人工重新登录」（#35 C1）。
    ///
    /// 单独成问而不写 `session.status == "needs_relogin"`：这个值同时出现在
    /// 选路跳过、502 计数、管理面徽标与提醒巡检四处，拼写漂移就是静默失效。
    ///
    /// 插件账号另有插件自报的 [`Self::needs_relogin`] 布尔位（A2A 同名字段），
    /// 两个来源任一为真即「需要重登」——插件不懂 AIGX 的 status 字面量，
    /// 反过来 AIGX 的拒绝计数也不会替插件写它的字段。
    pub fn needs_relogin(&self) -> bool {
        self.status == STATUS_NEEDS_RELOGIN || self.needs_relogin
    }

    /// 本轮登录态的确证到期时刻（unix 秒）；`None` = 无确证寿命 / 无登录锚点。
    ///
    /// **只是提醒锚点**：不写 `expires_at`、不参与选路与过期判定（#36 取证
    /// 之前它是我们对上游寿命唯一的、且有据可查的读数）。
    pub fn relogin_due_at(&self) -> Option<i64> {
        let at = self.logged_in_at.filter(|at| *at > 0)?;
        relogin_ttl_secs(&self.provider).map(|ttl| at.saturating_add(ttl))
    }

    /// #35 C2：本轮登录态**是否到了该提醒的份上**（且本轮尚未提醒过）。
    ///
    /// 三个条件缺一不可：
    /// 1. 落在「到期前 3 天」窗口内（[`RELOGIN_REMINDER_BEFORE_SECS`]）；
    /// 2. **已过期不提醒**——到期后上游会直接拒（401/403），那条路有 C1 的
    ///    实证链兜底；这里再喊一次就是两份重复噪音，且「靠算术断定已死」
    ///    正是 lead 划红线的假红来源；
    /// 3. 本轮没提醒过（`relogin_notified_at` 为空，或提醒发生在本次登录
    ///    之前 —— 重登后 `logged_in_at` 被刷新，提醒重新计入）。
    pub fn relogin_reminder_pending(&self, now: i64) -> bool {
        let Some(due) = self.relogin_due_at() else {
            return false;
        };
        if now >= due {
            return false;
        }
        if now < due.saturating_sub(RELOGIN_REMINDER_BEFORE_SECS) {
            return false;
        }
        self.relogin_notified_at
            .is_none_or(|at| at < self.logged_in_at.unwrap_or(0))
    }

    /// 记一次「上游拒绝这枚凭据」（401/403，且该家不可自动续期，#35 C1）。
    ///
    /// 返回 `true` = **本次刚好**把配置态转成 [`STATUS_NEEDS_RELOGIN`]。
    ///
    /// 只在 `enabled` 态转换：`disabled` 是管理员的主动决定、`expired` 已经
    /// 是更准确的读数，都不该被这里覆盖（否则「谁关的号」这个问题就没人答得上了）。
    /// **不碰 `expires_at`**——那是选路判据，估算值写进去会让账号两周后集体假红。
    pub fn note_credential_rejected(&mut self, last_error: impl Into<String>) -> bool {
        self.consecutive_rejections = self.consecutive_rejections.saturating_add(1);
        self.last_error = Some(last_error.into());
        self.updated_at = chrono::Utc::now().timestamp();
        if self.consecutive_rejections < RELOGIN_REJECTION_THRESHOLD || !self.is_enabled() {
            return false;
        }
        self.status = STATUS_NEEDS_RELOGIN.to_string();
        // 提醒去重位随状态一起复位：C2 那条「即将到期」的提醒发过没发过，
        // 都不构成「已经告诉用户要重新登录」的理由。不复位的话，凡是先收到
        // 过期提醒、两天后果然死掉的账号（最常见的一条时间线）就**永远收不到
        // C1 告警** —— 这正是要治的静默失效本身。
        self.relogin_notified_at = None;
        true
    }

    /// #35 C1：该不该为「已失效、需人工重登」发声（本轮尚未发过）。
    pub fn relogin_required_pending(&self) -> bool {
        self.needs_relogin() && self.relogin_notified_at.is_none()
    }

    /// 清掉「等人工重登」信号：拒绝计数归零，`needs_relogin` 回到 `enabled`。
    ///
    /// **只回滚本模块写过的状态**——人工停用（`disabled`）不在此复活。
    /// 调用点：上游接受了一次请求（记成功）、凭据被换（重登成功）。
    pub fn reset_relogin_signal(&mut self) {
        self.consecutive_rejections = 0;
        // 插件自报的重登位同属「换凭据即恢复」语义（重登/重新粘贴成功时清）
        self.needs_relogin = false;
        if self.status == STATUS_NEEDS_RELOGIN {
            self.status = "enabled".to_string();
        }
    }

    /// 本轮登录态到期提醒已发出（#35 C2 的去重位）。
    pub fn mark_relogin_notified(&mut self, now: i64) {
        self.relogin_notified_at = Some(now);
    }

    /// 凭证是否已过期（`expires_at` 为 0 / None 视为不过期）。
    pub fn is_expired(&self, now: i64) -> bool {
        self.expires_at.is_some_and(|at| at > 0 && at <= now)
    }

    /// 对外展示的运行态（`expired` / `needs_relogin` / `disabled` / `enabled`）。
    ///
    /// `needs_relogin` 单独成值而不是并入 `disabled`（#35 契约：前端零特判，
    /// 照此渲染徽标）：管理员看到的是「这把钥匙被上游拒了，去重登」，
    /// 不是「我把号关了，谁开的？」。
    pub fn runtime_status(&self, now: i64) -> &'static str {
        if self.is_expired(now) {
            "expired"
        } else if self.needs_relogin() {
            STATUS_NEEDS_RELOGIN
        } else if !self.is_enabled() {
            "disabled"
        } else {
            "enabled"
        }
    }

    /// 是否支持指定模型（`models` 为空 = 全部支持）。
    ///
    /// 大小写不敏感（下游请求大小写归一，与 A2A `entry_id_in_manifest` 同口径）。
    pub fn supports_model(&self, model: &str) -> bool {
        self.models.is_empty() || self.models.iter().any(|m| m.eq_ignore_ascii_case(model))
    }

    /// 是否支持指定模型（兼容「用户可见名 / 上游真名」两种配置口径）。
    ///
    /// 数据面传入的 `model` 是映射后的上游真名，而管理面白名单通常按渠道
    /// `models`（用户可见名）填写；两者任一命中即视为支持。
    pub fn supports_model_any(&self, model: &str, alias: Option<&str>) -> bool {
        if self.supports_model(model) {
            return true;
        }
        alias.is_some_and(|other| self.models.iter().any(|m| m.eq_ignore_ascii_case(other)))
    }

    /// 该可见模型对应的**上游真名别名**（目录明确声明时才返回）。
    ///
    /// 数据面/探活在把请求发上游前用它把 `model` 换成上游清单的实际写法
    /// （如 AutoClaw 的 `glm-5.3 → zaicoding_glm-5.3`）。先精确命中，再按
    /// 大小写不敏感命中（与 [`Self::supports_model`] 同口径）；无别名 → None
    /// = 原样透传，行为与改造前一致。
    pub fn upstream_alias(&self, model: &str) -> Option<&str> {
        if self.model_aliases.is_empty() {
            return None;
        }
        if let Some(alias) = self.model_aliases.get(model) {
            return Some(alias.as_str());
        }
        self.model_aliases
            .iter()
            .find(|(visible, _)| visible.eq_ignore_ascii_case(model))
            .map(|(_, alias)| alias.as_str())
    }

    /// 该上游模型的冷却到期时间（unix 秒）。
    ///
    /// 整号冷却优先返回：账号级限流期间问任何模型都该得到那个到期时间。
    pub fn cooling_until(&self, model: &str) -> Option<i64> {
        self.cooldowns
            .get(ACCOUNT_WIDE_COOLDOWN)
            .or_else(|| self.cooldowns.get(model))
            .copied()
            .filter(|until| *until > 0)
    }

    /// 该上游模型是否处于冷却期。
    pub fn is_cooling(&self, model: &str, now: i64) -> bool {
        self.cooling_until(model).is_some_and(|until| until > now)
    }

    /// 选号阶段的限制器裁决（Phase1-A2）：**仅条件组**——存量扁平规则
    /// 走既有消费路径（balance_low 桶），在此重复求值会双计。未配置时
    /// 早退零开销（性能红线：选号热路径不为一项空配置付循环代价）。
    /// 余额类即时生效；本地计数类在计数器接入前恒 unknown 不命中
    ///（宁放勿误伤）。消费点在 `acquire` 门控（A2 接线）。
    pub fn limiter_group_verdict(&self) -> crate::account_session::limiter::LimiterVerdict {
        if self.limiter_groups.is_empty() {
            return Default::default();
        }
        crate::account_session::limiter::evaluate_groups(
            &self.limiter_groups,
            self.last_balance.as_ref(),
        )
    }

    /// [`Self::limiter_group_verdict`] 的免费模型豁免版（A2A v3.6.6：
    /// 倍率 0 的限时免费调用不消耗积分，纯余额类 Skip 组不生效）。
    ///
    /// `exempt_balance = false` 时与 [`Self::limiter_group_verdict`] 逐字节
    /// 等价；`Disable` 组与含本地计数（tokens/requests）命中的组不豁免。
    /// 消费点：`bridge::account::pick_account` 的 `session_gate`。
    pub fn limiter_group_verdict_exempt_balance(
        &self,
        exempt_balance: bool,
    ) -> crate::account_session::limiter::LimiterVerdict {
        if self.limiter_groups.is_empty() {
            return Default::default();
        }
        crate::account_session::limiter::evaluate_groups_ex(
            &self.limiter_groups,
            self.last_balance.as_ref(),
            exempt_balance,
        )
    }

    /// 余额限制器是否跳过此账号（选路消费，P1-6）。
    ///
    /// 口径（对齐 A2A `balance_blocked` 的有效规则推导）：
    /// - 有扁平 balance 规则（`limiters`）→ **规则是源真值**，只看启用规则的
    ///   `available < threshold`；
    /// - `limiters` 非空但没有 balance 规则（只有 token 规则）→ 不拦
    ///   （上游在写 limiters 时会把旧 lowBalance 同步成 off）；
    /// - `limiters` 为空 → 按 [`LowBalanceSetting`]（显式 `low_balance` 或
    ///   provider 缺省；A2A 缺省 = 大多数家 skip/1，cline-free off）推导。
    ///
    /// `available` 为 None（判不出）时一律放行：跳过是对「这个账号此刻没钱」
    /// 的断言，断言拿不出证据就不能拦请求。
    pub fn should_skip_by_balance(&self) -> bool {
        let available = self
            .last_balance
            .as_ref()
            .and_then(|balance| balance.get("available"))
            .and_then(|value| value.as_f64());
        let has_balance_rule = self
            .limiters
            .iter()
            .any(|limiter| limiter.kind == "balance");
        if has_balance_rule {
            for limiter in &self.limiters {
                if !limiter.enabled || limiter.kind != "balance" {
                    continue;
                }
                if limiter.action == "skip" || limiter.action == "disable" {
                    if let Some(available) = available {
                        if available < limiter.threshold {
                            return true;
                        }
                    }
                }
            }
            return false;
        }
        // 只有 token 规则：视为「用户配置过 limiters」，不再按 lowBalance 推导。
        if !self.limiters.is_empty() {
            return false;
        }
        match available {
            Some(available) => self.effective_low_balance().under_threshold(available),
            None => false,
        }
    }

    /// 当前生效的「余额不足处理」档：显式 `low_balance` 优先（非法阈值按
    /// 上游读侧口径回落缺省 1），否则按 provider 缺省推导。
    pub fn effective_low_balance(&self) -> LowBalanceSetting {
        match &self.low_balance {
            Some(setting) => {
                let mode = match setting.mode.trim() {
                    "off" => "off",
                    "skip" => "skip",
                    "disable" => "disable",
                    // 脏数据：按缺省档处理（宁可当作 skip 也不当作 off 静默放行）
                    _ => default_low_balance_mode(&self.provider),
                };
                if mode == "off" {
                    return LowBalanceSetting {
                        mode: "off".to_string(),
                        threshold: 0.0,
                    };
                }
                let threshold = if setting.threshold.is_finite() && setting.threshold > 0.0 {
                    setting.threshold
                } else {
                    DEFAULT_LOW_BALANCE_THRESHOLD
                };
                LowBalanceSetting {
                    mode: mode.to_string(),
                    threshold,
                }
            }
            None => default_low_balance(&self.provider),
        }
    }

    /// 公开视图（A2A `lowBalance`）：恒为 `{mode, threshold}`，缺省已物化。
    pub fn low_balance_view(&self) -> serde_json::Value {
        let setting = self.low_balance_public();
        serde_json::json!({ "mode": setting.mode, "threshold": setting.threshold })
    }

    /// 公开形态的「余额不足处理」（A2A `lowBalance` 出口口径）：
    /// 扁平 `limiters` 是源真值 —— 有余额规则时取首条（skip/disable + 阈值）；
    /// 有 `limiters` 但没有余额规则时视为 off（上游同步口径）；都没有才按
    /// 显式 `low_balance` / provider 缺省推导。
    pub fn low_balance_public(&self) -> LowBalanceSetting {
        if let Some(rule) = self.limiters.iter().find(|rule| rule.kind == "balance") {
            return LowBalanceSetting {
                mode: if rule.action == "disable" {
                    "disable".to_string()
                } else {
                    "skip".to_string()
                },
                threshold: if rule.threshold.is_finite() && rule.threshold > 0.0 {
                    rule.threshold
                } else {
                    DEFAULT_LOW_BALANCE_THRESHOLD
                },
            };
        }
        if !self.limiters.is_empty() {
            return LowBalanceSetting {
                mode: "off".to_string(),
                threshold: 0.0,
            };
        }
        self.effective_low_balance()
    }

    /// 平均成功延迟（毫秒；无成功样本时为 0）。
    pub fn avg_latency_ms(&self) -> u64 {
        self.total_latency_ms
            .checked_div(self.success_count)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 账号级调度模式：默认 global、序列化键 `schedule_mode`、A2A 驼峰
    /// `scheduleMode` 可导入、normalized 不丢模式。
    #[test]
    fn usage_query_schedule_mode_defaults_alias_and_roundtrip() {
        let settings = UsageQuerySettings::default();
        assert_eq!(settings.schedule_mode, UsageScheduleMode::Global);
        // snake_case 序列化（前端契约 usage_query.schedule_mode）
        let value = serde_json::to_value(&settings).unwrap();
        assert_eq!(value["schedule_mode"], "global");
        assert!(value.get("scheduleMode").is_none());
        // A2A 驼峰导入兼容
        let parsed: UsageQuerySettings = serde_json::from_value(json!({
            "retries": 2,
            "timeoutSeconds": 30,
            "scheduleMode": "fixed"
        }))
        .unwrap();
        assert_eq!(parsed.schedule_mode, UsageScheduleMode::Fixed);
        assert_eq!(parsed.retries, 2);
        assert_eq!(parsed.timeout_seconds, 30);
        assert_eq!(
            parsed.normalized().schedule_mode,
            UsageScheduleMode::Fixed,
            "归一化不得丢调度模式"
        );
        // 字面量与解析互逆（global | fixed）
        for mode in [UsageScheduleMode::Global, UsageScheduleMode::Fixed] {
            assert_eq!(UsageScheduleMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(UsageScheduleMode::parse("other"), None);
        // 缺项回落 Global（存量账号数据零迁移）
        let bare: UsageQuerySettings = serde_json::from_value(json!({})).unwrap();
        assert_eq!(bare.schedule_mode, UsageScheduleMode::Global);
    }

    /// 凭证加解密用**全局**的 data_dir（密钥文件所在目录）—— 并行测试会
    /// 互相换钥匙，所以这里用跨模块共享锁（`secret::test_lock`）把
    /// 「设目录 + 跑断言」串起来（自有锁只管得住本模块，管不住 `channel`
    /// 等其他模块同样操作全局目录的测试）。
    fn with_secret_dir<R>(tag: &str, f: impl FnOnce() -> R) -> R {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let _guard = crate::account_session::secret::test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("aigx-cred-{tag}-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::account_session::secret::set_data_dir(&dir);
        f()
    }

    #[test]
    fn credential_roundtrip_keeps_plaintext_recoverable() {
        with_secret_dir("roundtrip", || {
            let cred = Credential {
                kind: CREDENTIAL_KIND_API_KEY.to_string(),
                secret: "sk-test-1234567890".to_string(),
                fields: std::collections::HashMap::new(),
            };
            let encoded = cred.encoded();
            // 新写入用 AES-256-GCM 真加密（不是可逆的 base64 混淆）
            assert!(encoded.secret.starts_with("enc1:"));
            assert!(!encoded.secret.contains("sk-test"));
            assert_eq!(encoded.secret_plain(), "sk-test-1234567890");
        });
    }

    #[test]
    fn credential_multi_fields_roundtrip() {
        with_secret_dir("multi", || {
            let mut cred = Credential {
                kind: CREDENTIAL_KIND_SESSION.to_string(),
                secret: "access-token-value".to_string(),
                fields: std::collections::HashMap::new(),
            };
            cred.set_field("refreshToken", "refresh-value");
            cred.set_field("deviceId", "device-value");
            let encoded = cred.encoded();
            // 每个字段各自加密
            assert!(encoded.fields["refreshToken"].starts_with("enc1:"));
            assert!(!encoded.fields["deviceId"].contains("device-value"));
            assert_eq!(encoded.secret_plain(), "access-token-value");
            assert_eq!(encoded.field_plain("refreshToken"), "refresh-value");
            assert_eq!(encoded.field_plain("deviceId"), "device-value");
            assert_eq!(encoded.field_names(), vec!["deviceId", "refreshToken"]);
        });
    }

    #[test]
    fn legacy_enc_credential_still_readable() {
        with_secret_dir("legacy", || {
            // 存量数据是 base64 混淆的 enc: 前缀 —— 必须还能读
            let legacy = crate::channel::Channel::encode_api_key("sk-legacy-value");
            let cred = Credential {
                kind: CREDENTIAL_KIND_API_KEY.to_string(),
                secret: legacy,
                fields: std::collections::HashMap::new(),
            };
            assert_eq!(cred.secret_plain(), "sk-legacy-value");
        });
    }

    #[test]
    fn cooling_is_per_upstream_model() {
        let mut session = AccountSession::new("ch-1", "acct-a");
        session.cooldowns.insert("upstream-x".to_string(), 100);
        assert!(session.is_cooling("upstream-x", 50));
        assert!(!session.is_cooling("other-model", 50));
        assert!(!session.is_cooling("upstream-x", 120));
    }

    #[test]
    fn expired_credential_reports_expired_status() {
        let mut session = AccountSession::new("ch-1", "acct-a");
        session.expires_at = Some(10);
        assert_eq!(session.runtime_status(100), "expired");
        session.expires_at = None;
        assert_eq!(session.runtime_status(100), "enabled");
    }

    #[test]
    fn upstream_alias_maps_only_declared_names() {
        // 目录声明的上游真名 → 出站前替换；无别名 = 原样（None）。
        let mut session = AccountSession::new("ch-1", "autoclaw-1");
        session
            .model_aliases
            .insert("glm-5.3".to_string(), "zaicoding_glm-5.3".to_string());
        assert_eq!(session.upstream_alias("glm-5.3"), Some("zaicoding_glm-5.3"));
        // 大小写不敏感命中（与 supports_model 同口径）
        assert_eq!(session.upstream_alias("GLM-5.3"), Some("zaicoding_glm-5.3"));
        // 未声明 → None（原样透传）
        assert_eq!(session.upstream_alias("hy3"), None);
        // 空表零成本返回 None
        let plain = AccountSession::new("ch-1", "x");
        assert_eq!(plain.upstream_alias("glm-5.3"), None);
    }

    // ── #35 C1：不可续期家的「需人工重登」判定 ──────────────────────────

    #[test]
    fn new_account_defaults_to_enabled_without_relogin_state() {
        // 「enabled 初值」+ 新字段零值：新建与存量行都必须落在可直接调度的态
        let session = AccountSession::new("ch-1", "loomy-1");
        assert_eq!(session.status, "enabled");
        assert!(session.is_enabled());
        assert!(!session.needs_relogin());
        assert_eq!(session.consecutive_rejections, 0);
        assert_eq!(session.logged_in_at, None);
        assert_eq!(session.relogin_notified_at, None);
        assert_eq!(session.runtime_status(1_700_000_000), "enabled");
        // api_key 型默认 provider 不在确证寿命表里 → 没有到期锚点
        assert_eq!(session.relogin_due_at(), None);
    }

    #[test]
    fn legacy_row_deserializes_with_relogin_defaults() {
        // 零迁移：#35 之前落盘的账号 JSON 没有这三个字段，读回来必须是
        // 「未拒绝 / 无登录锚点」而不是 0 值 panic 或误判到期。
        let session: AccountSession =
            serde_json::from_str(r#"{"id":"a","channel_id":"c","provider":"loomy"}"#)
                .expect("存量行应可反序列化");
        assert_eq!(session.status, "enabled");
        assert_eq!(session.consecutive_rejections, 0);
        assert_eq!(session.logged_in_at, None);
        assert_eq!(session.relogin_due_at(), None);
        assert!(!session.relogin_reminder_pending(chrono::Utc::now().timestamp()));
    }

    #[test]
    fn three_rejections_switch_to_needs_relogin_without_touching_expiry() {
        let mut session = AccountSession::new("ch-1", "loomy-1");
        session.provider = "loomy".to_string();
        // 上游从不给 loomy 过期时间；这里给一个「远期」值验证 C1 不去改它
        let before = Some(9_999_999_999);
        session.expires_at = before;
        assert!(!session.note_credential_rejected("upstream 401"));
        assert!(!session.note_credential_rejected("upstream 401"));
        assert!(
            session.note_credential_rejected("upstream 403"),
            "第 3 次应刚好翻转（返回 true 供调用方发一次告警）"
        );
        assert_eq!(session.status, STATUS_NEEDS_RELOGIN);
        assert!(session.needs_relogin());
        assert!(!session.is_enabled());
        assert_eq!(session.consecutive_rejections, 3);
        assert_eq!(session.last_error.as_deref(), Some("upstream 403"));
        assert_eq!(session.expires_at, before, "C1 铁律：不改 expires_at");
        assert_eq!(session.runtime_status(1_700_000_000), "needs_relogin");
        // 已经翻转后再被拒：不重复发声（否则 401 风暴 = 告警风暴）
        assert!(!session.note_credential_rejected("upstream 401"));
        assert_eq!(session.status, STATUS_NEEDS_RELOGIN);
    }

    #[test]
    fn two_rejections_stay_enabled_and_success_clears_them() {
        // 「两次不触发」：阈值之下绝不改配置态（假阳性 = 把好账号踢出调度）
        let mut session = AccountSession::new("ch-1", "loomy-1");
        session.provider = "loomy".to_string();
        assert!(!session.note_credential_rejected("upstream 401"));
        assert!(!session.note_credential_rejected("upstream 401"));
        assert_eq!(session.status, "enabled");
        assert_eq!(session.consecutive_rejections, 2);
        // 上游又认了 → 连续计数归零（与 consecutive_errors 同口径），
        // 抖动两场 401 的账号不会累计成「死了」
        session.reset_relogin_signal();
        assert_eq!(session.consecutive_rejections, 0);
        assert_eq!(session.status, "enabled");
        assert!(!session.note_credential_rejected("upstream 401"));
        assert!(!session.note_credential_rejected("upstream 401"));
        assert_eq!(session.status, "enabled");
    }

    #[test]
    fn relogin_state_is_reset_and_selection_returns() {
        // 「重登恢复 enabled」：换了凭据之后必须回到 enabled（否则新钥匙
        // 仍被选路排除，管理员只能看到「需要重登」却已经登过了）
        let mut session = AccountSession::new("ch-1", "loomy-1");
        session.provider = "loomy".to_string();
        for _ in 0..3 {
            session.note_credential_rejected("upstream 401");
        }
        assert!(session.needs_relogin());
        session.reset_relogin_signal();
        assert_eq!(session.status, "enabled");
        assert!(!session.needs_relogin());
        assert_eq!(session.consecutive_rejections, 0);
    }

    #[test]
    fn manual_disable_is_not_resurrected_by_rejections_or_reset() {
        // 人工停用 / 已判过期是**更强的既有事实**，C1 不覆盖（否则「谁关的号」
        // 这类问题从此没人答得上）
        let mut session = AccountSession::new("ch-1", "loomy-1");
        session.provider = "loomy".to_string();
        session.status = "disabled".to_string();
        for _ in 0..5 {
            assert!(!session.note_credential_rejected("upstream 401"));
        }
        assert_eq!(session.status, "disabled");
        session.reset_relogin_signal();
        assert_eq!(session.status, "disabled", "重置只回滚本模块写的状态");
        assert_eq!(session.consecutive_rejections, 0);
    }

    // ── #35 C2：固定寿命上游的到期前提醒 ────────────────────────────────

    const DAY: i64 = 24 * 3600;

    fn loomy_logged_in_days_ago(now: i64, days: i64) -> AccountSession {
        let mut session = AccountSession::new("ch-1", "loomy-1");
        session.provider = "loomy".to_string();
        session.logged_in_at = Some(now - days * DAY);
        session
    }

    #[test]
    fn relogin_reminder_fires_in_the_last_three_days() {
        let now = 1_700_000_000;
        // 已登 12 天（剩 2 天）→ 命中
        let hit = loomy_logged_in_days_ago(now, 12);
        assert_eq!(hit.relogin_due_at(), Some(now - 12 * DAY + 14 * DAY));
        assert!(hit.relogin_reminder_pending(now), "到期前 3 天内应提醒");
        // 正好提前 3 天的边界（含）→ 命中
        assert!(loomy_logged_in_days_ago(now, 11).relogin_reminder_pending(now));
        // 已登 10 天（剩 4 天）→ 不命中
        assert!(
            !loomy_logged_in_days_ago(now, 10).relogin_reminder_pending(now),
            "窗口外不该提醒"
        );
        // 已过期 → 不靠算术断定，交给 C1 的上游实证链
        assert!(!loomy_logged_in_days_ago(now, 15).relogin_reminder_pending(now));
    }

    #[test]
    fn relogin_reminder_is_notified_once_per_login() {
        // 「已确认不再发」：提醒发出后本轮登录态不再重复发
        let now = 1_700_000_000;
        let mut session = loomy_logged_in_days_ago(now, 12);
        assert!(session.relogin_reminder_pending(now));
        session.mark_relogin_notified(now);
        assert!(!session.relogin_reminder_pending(now), "已提醒过不该再发");
        // 再往后的窗口内也不发（去重位是持久化的，跨重启同样有效）
        assert!(!session.relogin_reminder_pending(now + DAY));
        // 重登：logged_in_at 刷新 + 去重位清空 → 下一轮到期重新计入
        session.logged_in_at = Some(now + DAY);
        session.relogin_notified_at = None;
        assert!(!session.relogin_reminder_pending(now + DAY), "刚重登不该催");
        let later = now + DAY + 12 * DAY;
        assert!(
            session.relogin_reminder_pending(later),
            "新一轮到期应重新提醒"
        );
    }

    #[test]
    fn relogin_reminder_requires_confirmed_ttl_only() {
        // 表外的家（含其它 session 型供应商）没有确证寿命 → 永不出到期提醒。
        // 这条是 lead 红线：估算值会让两周后集体假红。
        let now = 1_700_000_000;
        for provider in ["openai", "deepseek_web", "kimi", "codearts"] {
            let mut session = AccountSession::new("ch-1", provider);
            session.provider = provider.to_string();
            session.logged_in_at = Some(now - 13 * DAY);
            assert_eq!(
                session.relogin_due_at(),
                None,
                "{provider} 不在确证寿命表里"
            );
            assert!(
                !session.relogin_reminder_pending(now),
                "{provider} 不该提醒"
            );
        }
        assert_eq!(relogin_ttl_secs("loomy"), Some(14 * DAY));
        assert_eq!(relogin_ttl_secs("openai"), None);
    }

    /// 限制规则白名单：合法形态放行，类型/动作/阈值/周期越界各自挡下。
    #[test]
    fn limiter_rule_validation() {
        let rule = |kind: &str, action: &str, reset: Option<&str>, period: Option<u64>| {
            AccountLimiterRule {
                kind: kind.to_string(),
                action: action.to_string(),
                threshold: 10.0,
                reset: reset.map(str::to_string),
                period,
                enabled: true,
            }
        };
        // 合法：余额 / Token-fixed / Token-daily
        assert!(rule("balance", "skip", None, None).validate().is_ok());
        assert!(rule("token", "disable", Some("fixed"), Some(3600))
            .validate()
            .is_ok());
        assert!(rule("token", "skip", Some("daily"), None)
            .validate()
            .is_ok());
        // 类型 / 动作白名单
        assert!(rule("quota", "skip", None, None).validate().is_err());
        assert!(rule("balance", "pause", None, None).validate().is_err());
        // 阈值必须 > 0 且有限
        let zero = AccountLimiterRule {
            threshold: 0.0,
            ..rule("balance", "skip", None, None)
        };
        assert!(zero.validate().is_err());
        let nan = AccountLimiterRule {
            threshold: f64::NAN,
            ..rule("balance", "skip", None, None)
        };
        assert!(nan.validate().is_err());
        // Token-fixed 周期必须落在 30 分钟 ~ 24 小时
        assert!(rule("token", "skip", Some("fixed"), Some(60))
            .validate()
            .is_err());
        assert!(rule("token", "skip", Some("fixed"), Some(25 * 3600))
            .validate()
            .is_err());
        // Token 规则缺 reset / reset 乱填都拒绝
        assert!(rule("token", "skip", None, None).validate().is_err());
        assert!(rule("token", "skip", Some("weekly"), None)
            .validate()
            .is_err());
    }

    /// lowBalance 归一化（A2A `normalize_low_balance`）：off 档阈值归零、
    /// skip/disable 要求正阈值；非法 mode 拒绝（负向 + 正向对照）。
    #[test]
    fn low_balance_normalization() {
        let off = LowBalanceSetting {
            mode: "off".to_string(),
            threshold: 5.0,
        };
        assert_eq!(off.normalized().unwrap().threshold, 0.0);
        let skip = LowBalanceSetting {
            mode: "skip".to_string(),
            threshold: 2.5,
        };
        let normalized = skip.normalized().unwrap();
        assert_eq!(normalized.mode, "skip");
        assert_eq!(normalized.threshold, 2.5);
        for bad in [
            LowBalanceSetting {
                mode: "pause".to_string(),
                threshold: 1.0,
            },
            LowBalanceSetting {
                mode: "skip".to_string(),
                threshold: 0.0,
            },
            LowBalanceSetting {
                mode: "disable".to_string(),
                threshold: f64::NAN,
            },
        ] {
            assert!(bad.normalized().is_err(), "应拒绝 {bad:?}");
        }
    }

    /// 缺省档按 provider 区分：cline-free → off，其余 → skip/1。
    #[test]
    fn low_balance_defaults_follow_provider() {
        let cline = default_low_balance("cline-free");
        assert_eq!(cline.mode, "off");
        assert_eq!(cline.threshold, 0.0);
        let other = default_low_balance("qoder");
        assert_eq!(other.mode, "skip");
        assert_eq!(other.threshold, DEFAULT_LOW_BALANCE_THRESHOLD);
        // 有效档与公开视图同源
        let mut session = AccountSession::new("ch", "acct");
        session.provider = "cline-free".to_string();
        assert_eq!(
            session.low_balance_view(),
            json!({"mode": "off", "threshold": 0.0})
        );
        session.provider = "qoder".to_string();
        assert_eq!(
            session.low_balance_view(),
            json!({"mode": "skip", "threshold": 1.0})
        );
    }

    /// 余额拦截的推导顺序：扁平 balance 规则 > 有 limiters（无余额规则）不拦 >
    /// limiters 为空按 lowBalance/缺省；读数缺失一律放行。
    #[test]
    fn balance_skip_derives_from_low_balance_when_no_limiter_rules() {
        let mut session = AccountSession::new("ch", "acct");
        session.provider = "qoder".to_string();
        session.last_balance = Some(json!({ "available": 0.5, "unit": "USD" }));
        // 缺省 skip/1：0.5 < 1 → 跳过（A2A 缺省口径）
        assert!(session.should_skip_by_balance());
        // 显式 off → 不拦（正向对照：同一读数，只改配置）
        session.low_balance = Some(LowBalanceSetting {
            mode: "off".to_string(),
            threshold: 0.0,
        });
        assert!(!session.should_skip_by_balance());
        // 显式 skip 阈值 0.4：0.5 不低于阈值 → 不拦；阈值 0.6 → 拦
        session.low_balance = Some(LowBalanceSetting {
            mode: "skip".to_string(),
            threshold: 0.4,
        });
        assert!(!session.should_skip_by_balance());
        session.low_balance = Some(LowBalanceSetting {
            mode: "skip".to_string(),
            threshold: 0.6,
        });
        assert!(session.should_skip_by_balance());
        // 有扁平 token 规则（无余额规则）→ 不按 lowBalance 推导
        session.limiters = vec![AccountLimiterRule {
            kind: "token".to_string(),
            action: "skip".to_string(),
            threshold: 100.0,
            reset: Some("daily".to_string()),
            period: None,
            enabled: true,
        }];
        assert!(!session.should_skip_by_balance());
        // 有扁平 balance 规则时规则优先（阈值 0.1 → 0.5 不拦）
        session.limiters = vec![AccountLimiterRule {
            kind: "balance".to_string(),
            action: "skip".to_string(),
            threshold: 0.1,
            reset: None,
            period: None,
            enabled: true,
        }];
        assert!(!session.should_skip_by_balance());
        // 读数缺失 → 放行（保守方向）
        session.last_balance = None;
        session.limiters.clear();
        assert!(!session.should_skip_by_balance());
        // cline-free 缺省 off → 即使读数 0 也不拦（先清掉上面设过的显式 skip/0.6）
        session.low_balance = None;
        session.provider = "cline-free".to_string();
        session.last_balance = Some(json!({ "available": 0.0 }));
        assert!(!session.should_skip_by_balance());
    }
}
