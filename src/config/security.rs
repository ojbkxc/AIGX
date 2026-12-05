use serde::{Deserialize, Serialize};

/// 网页工具调用模拟（`[web_tools]` 段）。
///
/// 参考树的 `webToolEmulation` 是**布尔开关**：缺省开启（只启用插件明确声明的
/// 模拟契约，不扩大旧插件或原生通道能力）；关闭后不再对插件声明注入模拟契约。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebToolsConfig {
    /// 缺省 `true`：与参考树 `enabled_in` 的「缺省开启」一致。
    #[serde(default = "default_web_tool_emulation")]
    pub emulation: bool,
}

fn default_web_tool_emulation() -> bool {
    true
}

impl Default for WebToolsConfig {
    fn default() -> Self {
        Self {
            emulation: default_web_tool_emulation(),
        }
    }
}

/// 插件受控任务授权边界（`[plugin_task_grants]` 段）。
///
/// 键 = 受控任务标识（如 `plugin_install` / `plugin_capability:<name>`），值 =
/// 是否已授权。缺键 = 未授权（fail-closed，与参考树「执行批准保持关闭」一致）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PluginTaskGrantsConfig {
    #[serde(default)]
    pub grants: std::collections::BTreeMap<String, bool>,
}

impl PluginTaskGrantsConfig {
    /// 某受控任务是否已授权（缺键 = 未授权）。
    pub fn is_granted(&self, task: &str) -> bool {
        self.grants.get(task).copied().unwrap_or(false)
    }
}

/// 插件宿主（`[plugins]` 段）。
///
/// ── 没有「宿主开关」 ────────────────────────────────────────
/// 插件宿主**恒开**。运维对插件的控制体现在**包级 / provider 级**开关，
/// 不是这个总开关：
/// - 包级：`POST /api/plugins/enable` / `uninstall`（**装完默认停用**，
///   运维确认后再启用）；
/// - provider 级：`/api/plugins/provider/enabled`（数据面选号过滤，启停即时生效）。
///
/// 启动时恒恢复「已启用」的外置包。
///
/// ── 为什么是「运维配置源 URL」而不是内置源 ──────────────────
/// 上游插件是 AGPL-3.0，AIGX 是 Source Available / 非商业。二者不兼容，
/// 所以 AIGX **不打包分发插件**，只做宿主：由运维配置自己的插件发布目录，
/// 运行期按需拉取。未配 `source_url` 时目录页列出 AIGX **内置的上游
/// Agent2API 插件快照**（只记录元数据与上游下载地址，不携带二进制）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PluginsConfig {
    /// 插件发布目录 URL（指向一个返回包清单的 JSON）。空 = 用 AIGX 内置的
    /// 上游 Agent2API 插件快照（见 `api::admin::plugins::builtin_catalog`）。
    #[serde(default)]
    pub source_url: String,
    /// 插件安装目录。空 = `{data_dir}/plugins`。
    #[serde(default)]
    pub plugins_dir: String,
}

/// 安全策略（`[security]` 段）。
///
/// 现状的这三个门槛此前硬编码在 `api::admin::auth`（阈值 5 / 限流 10）与
/// `main.rs`（锁定 TTL 300s）。抽成配置后默认值与原硬编码一致，行为不变。
///
/// ── 生效时机 ────────────────────────────────────────────────
/// `fail_threshold` / `rate_limit_per_minute` / `lockout_enabled` 走进程级
/// 原子快照，**保存即生效**；`lock_minutes` 是失败计数缓存的 TTL（建缓存时
/// 固定），**改后需重启服务生效** —— 与网关监听地址/端口同口径。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityPolicyConfig {
    /// 是否启用「连续失败锁定」（默认开）。关闭后仅保留每分钟限流。
    #[serde(default = "default_lockout_enabled")]
    pub lockout_enabled: bool,
    /// 连续登录失败达到该次数即锁定来源 IP（默认 5，范围 1-100）。
    #[serde(default = "default_fail_threshold")]
    pub fail_threshold: u32,
    /// 锁定时长（分钟，默认 5，范围 1-1440）。缓存 TTL 在启动时确定，改后需重启。
    #[serde(default = "default_lock_minutes")]
    pub lock_minutes: u64,
    /// 同一来源 IP 每分钟允许的登录尝试次数（默认 10，范围 1-1000）。
    #[serde(default = "default_rate_limit_per_minute")]
    pub rate_limit_per_minute: u32,
    /// 是否启用机器人校验（ALTCHA proof-of-work，默认开）。
    ///
    /// 开启后，登录 / 注册这类**公开认证边界**必须先领题、由客户端算力解出
    /// answer 再随请求提交；脚本每试一个密码都要先花一次算力，暴破与抢注从
    /// 零成本变成逐请求成本。对真人无感——题目在页面加载时就算完了。
    /// 失败锁定拦的是「同源高频失败」（换 IP 就绕开），本项补的是另一维。
    #[serde(default = "default_captcha_enabled")]
    pub captcha_enabled: bool,
    /// 机器人校验提供方：`altcha`（默认，自托管 proof-of-work）/ `turnstile`
    /// （Cloudflare Turnstile，须另配 site/secret key）。
    #[serde(default = "default_captcha_provider")]
    pub captcha_provider: String,
    /// Cloudflare Turnstile site key（公开，随 challenge 下发给前端渲染组件）。
    #[serde(default)]
    pub turnstile_site_key: String,
}

fn default_captcha_provider() -> String {
    "altcha".to_string()
}

fn default_captcha_enabled() -> bool {
    true
}

fn default_lockout_enabled() -> bool {
    true
}

fn default_fail_threshold() -> u32 {
    5
}

fn default_lock_minutes() -> u64 {
    5
}

fn default_rate_limit_per_minute() -> u32 {
    10
}

impl Default for SecurityPolicyConfig {
    fn default() -> Self {
        Self {
            lockout_enabled: default_lockout_enabled(),
            fail_threshold: default_fail_threshold(),
            lock_minutes: default_lock_minutes(),
            rate_limit_per_minute: default_rate_limit_per_minute(),
            captcha_enabled: default_captcha_enabled(),
            captcha_provider: default_captcha_provider(),
            turnstile_site_key: String::new(),
        }
    }
}

impl SecurityPolicyConfig {
    /// 落盘与运行期都用归一化后的值（越界输入夹到合法区间）。
    pub fn normalized(&self) -> Self {
        let provider = self.captcha_provider.trim().to_ascii_lowercase();
        Self {
            lockout_enabled: self.lockout_enabled,
            fail_threshold: self.fail_threshold.clamp(1, 100),
            lock_minutes: self.lock_minutes.clamp(1, 1440),
            rate_limit_per_minute: self.rate_limit_per_minute.clamp(1, 1000),
            captcha_enabled: self.captcha_enabled,
            // 未知提供方一律回落 altcha（自托管，永不因配置手滑把登录打出站）
            captcha_provider: match provider.as_str() {
                "turnstile" => "turnstile".to_string(),
                _ => "altcha".to_string(),
            },
            turnstile_site_key: self.turnstile_site_key.trim().to_string(),
        }
    }
}
