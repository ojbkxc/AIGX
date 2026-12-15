use serde::{Deserialize, Serialize};

use super::REPORT_TZ_DEFAULT_OFFSET;

/// 渠道调度配置（`[channel]` 段）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ChannelConfig {
    /// 主动探活巡检周期（秒）。**默认 0 = 关闭**——部署后不对上游渠道
    /// 发任何探测请求，渠道健康完全依赖真实流量的被动熔断。
    ///
    /// 需要主动探活时显式配置（如 3600 = 每小时一轮，每轮对每个启用
    /// 渠道发一次 1-token 探测，会消耗上游请求）。
    #[serde(default)]
    pub probe_interval_secs: u64,
}

/// 服务器自动更新配置（`[update]` 段）。
///
/// 只支持 Linux 服务器 / 容器（原地替换二进制与 static 目录后 exec 自重启）；
/// 其它平台仍可手动检查版本，应用更新时返回明确的不支持提示。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateConfig {
    /// 是否启用更新模块（关闭后定时任务不再检查，手动检查/更新仍可用）。
    #[serde(default = "default_update_enabled")]
    pub enabled: bool,
    /// 旧契约镜像（是否自动检查）：检查计划以
    /// `scheduled_tasks.update_check` 为准，本字段仅在走
    /// `PUT /api/update/settings` 旧字段时同步写入，调度循环不读它。
    #[serde(default = "default_update_auto_check")]
    pub auto_check: bool,
    /// 发现新版本后是否自动应用（下载 → 校验 → 替换 → 重启），默认关闭。
    #[serde(default)]
    pub auto_apply: bool,
    /// 旧契约镜像（小时）：真正的间隔见 `scheduled_tasks.update_check.interval`
    /// （分钟）；本字段仅供旧读方与普通 PUT 的兼容换算。
    #[serde(default = "default_update_interval_hours")]
    pub interval_hours: u64,
    /// 更新来源仓库（`owner/repo`）。
    #[serde(default = "default_update_repo")]
    pub repo: String,
    /// 自建更新源根地址（与 GitHub API 同形）；空 = 官方 GitHub API。
    #[serde(default)]
    pub api_base: String,
    /// 是否把预发布版本也纳入更新候选。
    #[serde(default)]
    pub include_prerelease: bool,
    /// 访问更新源的代理（http/https/socks5），空 = 直连（仍读环境变量代理）。
    #[serde(default)]
    pub proxy: String,
    /// GitHub 令牌（可选，提升 API 限额；不填走匿名 60 次/小时）。
    #[serde(default)]
    pub token: String,
    /// 应用更新后是否自动重启服务（exec 自重启），默认开启。
    #[serde(default = "default_update_restart")]
    pub restart_after_apply: bool,
    /// GitHub 加速源选择模式（对齐 Agent2API `githubAccess.mode`）。
    ///
    /// - `auto`：先官方、失败或限流时按启用顺序回落加速源（默认）
    /// - `official`：只走官方地址，不碰加速源
    /// - `accelerated`：优先走 `mirror_url` 指定的加速源，再其余启用项，最后官方
    #[serde(default)]
    pub github_mode: GithubAccessMode,
    /// `accelerated` 模式下首选的那个加速源（必须也在 `github_mirrors` 里启用）。
    #[serde(default = "default_github_mirror")]
    pub github_mirror_url: String,
    /// GitHub 加速源列表（前缀式：`https://xxx/` + 原始 GitHub URL）。
    #[serde(default = "default_github_mirrors")]
    pub github_mirrors: Vec<GithubMirror>,
}

/// GitHub 加速源选择模式。
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GithubAccessMode {
    #[default]
    Auto,
    Official,
    Accelerated,
}

/// 一个 GitHub 加速源（前缀式）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct GithubMirror {
    /// 前缀地址（必须以 `/` 结尾，如 `https://gh-proxy.com/`）。
    pub url: String,
    /// 是否启用。
    pub enabled: bool,
    /// 是否支持 `api.github.com`（部分加速站只代理 releases/raw，不代理 API）。
    pub supports_api: bool,
}

impl Default for GithubMirror {
    fn default() -> Self {
        Self {
            url: String::new(),
            enabled: true,
            supports_api: true,
        }
    }
}

/// 默认加速源（与 Agent2API 同三个；`ghproxy.net` 不代理 API）。
fn default_github_mirrors() -> Vec<GithubMirror> {
    [
        (DEFAULT_GITHUB_MIRROR, true),
        ("https://cdn.gh-proxy.org/", true),
        ("https://ghproxy.net/", false),
    ]
    .into_iter()
    .map(|(url, supports_api)| GithubMirror {
        url: url.to_string(),
        enabled: true,
        supports_api,
    })
    .collect()
}

fn default_github_mirror() -> String {
    DEFAULT_GITHUB_MIRROR.to_string()
}

/// 默认 GitHub 加速源前缀（与 Agent2API `DEFAULT_GITHUB_MIRROR` 同值）。
pub const DEFAULT_GITHUB_MIRROR: &str = "https://gh-proxy.com/";

fn default_update_enabled() -> bool {
    true
}

fn default_update_auto_check() -> bool {
    true
}

fn default_update_interval_hours() -> u64 {
    24
}

fn default_update_repo() -> String {
    "ojbkxc/AIGX".to_string()
}

fn default_update_restart() -> bool {
    true
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            enabled: default_update_enabled(),
            auto_check: default_update_auto_check(),
            auto_apply: false,
            interval_hours: default_update_interval_hours(),
            repo: default_update_repo(),
            api_base: String::new(),
            include_prerelease: false,
            proxy: String::new(),
            token: String::new(),
            restart_after_apply: default_update_restart(),
            github_mode: GithubAccessMode::default(),
            github_mirror_url: default_github_mirror(),
            github_mirrors: default_github_mirrors(),
        }
    }
}

/// AI 运维 Agent 配置（`[agent]` 段）——自举式运维工作台。
///
/// Agent 的"大脑"走 AIGX 自己的渠道（进程内直调 bridge，复用渠道调度/
/// 熔断/亲和，但不经 HTTP 端口与计费），模型与渠道均可配置。
/// 聊天功能配置（`[chat]` 段）：对话增值能力（目前只有 LLM 自动标题）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatConfig {
    /// 会话 LLM 自动标题开关（默认关，与 `[agent].enabled` 同口径——避免
    /// 未配置模型/渠道时每个新会话都白打一次失败请求）。
    /// 开启后：会话首条用户消息落库时，异步走进程内自环（渠道调度 +
    /// failover，与 agent 同链）生成标题；失败静默保持截断标题。
    #[serde(default)]
    pub auto_title: bool,
    /// 标题生成模型（空 = 自动发现启用+已定价模型，与 `[agent].model` 同口径）。
    #[serde(default)]
    pub title_model: String,
    /// 标题生成锁定渠道 ID（空 = 走全局调度）。
    #[serde(default)]
    pub title_channel: String,
    /// 发给 LLM 的首条用户消息最大字符数（默认 500，超出截断）。
    #[serde(default = "default_title_prompt_chars")]
    pub title_prompt_chars: usize,
}

fn default_title_prompt_chars() -> usize {
    500
}

impl Default for ChatConfig {
    fn default() -> Self {
        Self {
            auto_title: false,
            title_model: String::new(),
            title_channel: String::new(),
            title_prompt_chars: default_title_prompt_chars(),
        }
    }
}

/// 报表口径配置（`[report]` 段）：日聚合/明细现算/小时桶统一的时区偏移。
///
/// 背景（生产体检 P3-14）：日聚合键自上线起按 **UTC** 落盘
/// （`log::daily_agg::date_key`），同页 24h 小时桶按 **服务器本地**
/// （`api::admin::dashboard::local_hour_key`）——两套日边界并存。生产机是 GMT+0
/// 时两者重合掩盖了分歧；换到 UTC+8 机器就表现为「今日报表少算 8 小时 / 跨零点
/// 的数据归错天」。本段把两侧统一到同一个可配偏移。
///
/// ── 生效时机 ────────────────────────────────────────────────
/// 走进程级原子快照（[`set_report_tz_offset`]），**保存即生效**：切换之后到达的
/// 日志即刻按新口径归日。
///
/// ⚠️ **历史数据不自动重算**（生产机不做隐式重写库）：存量日键仍是旧口径，需要
/// 管理员显式调 `POST /api/logs/agg/tz-migrate`（先删窗口内旧键、再按新口径回填）。
/// 升级后到调用迁移端点之间的窗口内，报表会出现「新旧两套口径分裂」；切换当日的
/// 「今天」只累计切换之后到达的日志（回填范围不含今天），**次日自愈**。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportConfig {
    /// 报表时区偏移（小时）。缺省 **8 = 北京日界**（发布即变更语义，见上）。
    ///
    /// `0` = 跟随系统本地时区，语义与签到中心一致，但**它不是通用安全值**，两点代价：
    /// ①口径随部署环境漂（换机、改 `/etc/localtime`、容器 `TZ` 都会悄悄改报表日界，
    /// 运维不可预期）；②本地时区含夏令时时日长非 86400 秒，「日尾 = 日首 + 86400 − 1」
    /// 那类算法会偏一小时。**生产建议显式配数值偏移**（中国业务填 `8`）而非留 0。
    #[serde(default = "default_report_timezone_offset")]
    pub timezone_offset: i32,
}

fn default_report_timezone_offset() -> i32 {
    REPORT_TZ_DEFAULT_OFFSET
}

impl Default for ReportConfig {
    fn default() -> Self {
        Self {
            timezone_offset: default_report_timezone_offset(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConfig {
    /// 是否启用 AI 运维 Agent（默认关闭，避免未配置模型时误启）。
    #[serde(default)]
    pub enabled: bool,
    /// Independent kill switch. Existing installations still require the
    /// master agent switch and an explicit model before any ticket is sent.
    #[serde(default = "default_ticket_auto_reply")]
    pub ticket_auto_reply: bool,
    /// Agent 推理模型名（走 AIGX 渠道，缺省用全局映射解析）。
    #[serde(default)]
    pub model: String,
    /// 锁定渠道 ID：非空时只走该渠道（排障用）；空 = 走全局调度。
    #[serde(default)]
    pub channel: String,
    /// 单次任务最大推理轮数（防死循环）。
    #[serde(default = "default_max_turns")]
    pub max_turns: usize,
    /// 高危工具审批超时（秒），超时未响应视为拒绝。
    #[serde(default = "default_approval_timeout")]
    pub approval_timeout_secs: u64,
    /// 对话历史最大保留条数（上下文压缩：超出时只保留最近 N 条）。
    #[serde(default = "default_max_history")]
    pub max_history: usize,
    /// 思考强度（off/low/medium/high，空或 off = 不向模型发送思考参数）。
    /// 前端每次请求可覆盖，便于按任务复杂度选择"更快"或"更准"。
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// 自定义系统提示词（空 = 使用内置默认提示词）。
    #[serde(default)]
    pub system_prompt: String,
    /// 禁用的工具名列表（不下发给模型，也不会被执行）。
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    /// 暂时性失败的**整轮重试次数**（含首次，默认 3）。
    ///
    /// 运维自环的上游抖动（超时/传输中断/限流/5xx/账号冷却）往往几秒到几十秒
    /// 自愈，单轮候选遍历用尽即报错会让用户误以为配置坏了。>1 时在整轮失败后
    /// 等待并重新解析候选（冷却到期的渠道会重新入选）再试。上限 5 轮。
    /// 确定性失败（模型不存在/参数错误）不受本项影响，立即返回。
    #[serde(default = "default_transient_retry_rounds")]
    pub transient_retry_rounds: u32,
    /// 重试退避基数（毫秒）：第 N 轮失败后等待 `retry_interval_ms × N`，上限 15s。
    /// 0 = 用兜底值 1000ms（不设 0 等待，避免把上游打爆）。
    #[serde(default)]
    pub retry_interval_ms: u64,
}

fn default_max_turns() -> usize {
    12
}

fn default_approval_timeout() -> u64 {
    300
}

fn default_max_history() -> usize {
    20
}

fn default_transient_retry_rounds() -> u32 {
    3
}

fn default_ticket_auto_reply() -> bool {
    true
}

impl Default for AgentConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            ticket_auto_reply: default_ticket_auto_reply(),
            model: String::new(),
            channel: String::new(),
            max_turns: default_max_turns(),
            approval_timeout_secs: default_approval_timeout(),
            max_history: default_max_history(),
            reasoning_effort: None,
            system_prompt: String::new(),
            disabled_tools: Vec::new(),
            transient_retry_rounds: default_transient_retry_rounds(),
            retry_interval_ms: 0,
        }
    }
}
