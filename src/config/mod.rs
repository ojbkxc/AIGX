use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tokio::sync::RwLock;

use crate::notify::NotifyConfig;
use crate::oauth::github::GithubOauthConfig;
use crate::oauth::google::GoogleOauthConfig;
use crate::oauth::linuxdo::LinuxDoOauthConfig;
use crate::payment::stripe::StripeConfig;
use crate::payment::EpayConfig;

mod channel;
mod io;
mod runtime;
mod security;
mod server;
mod usage;
pub mod usage_schedule;

pub use self::channel::{
    AgentConfig, ChannelConfig, ChatConfig, GithubAccessMode, GithubMirror, ReportConfig,
    UpdateConfig, DEFAULT_GITHUB_MIRROR,
};
#[cfg(any(feature = "postgres", feature = "sea-orm"))]
pub use self::io::redact_url_credentials;
pub use self::io::{expand_path, storage_dirs};
pub use self::runtime::{
    assistant_tools_enabled, auto_continue_enabled, auto_continue_max_rounds, billing_flat_quota,
    body_timeout_secs, debug_traffic_enabled, default_model, extra_sensitive_headers,
    hub_fallback_enabled, is_extra_sensitive_header, is_retry_status, log_body_enabled,
    max_retries, models_dev_enabled, report_tz_offset, report_tz_offset_valid,
    route_replay_enabled, sanitize_fingerprints_enabled, security_captcha_enabled,
    security_captcha_provider, security_fail_threshold, security_lockout_enabled,
    security_rate_limit_per_minute, security_turnstile_site_key, set_assistant_tools,
    set_auto_continue_settings, set_billing_flat_quota, set_body_timeout_secs,
    set_cline_header_overrides, set_debug_traffic, set_default_model, set_extra_sensitive_headers,
    set_hub_fallback_enabled, set_log_body, set_max_retries, set_models_dev_enabled,
    set_queue_settings, set_report_tz_offset, set_retry_on_status_codes, set_route_replay,
    set_sanitize_fingerprints, set_security_captcha, set_security_captcha_provider,
    set_security_policy, set_strip_newline_keepalive, set_third_party_reasoning_collapse,
    set_trust_proxy_headers, set_web_tool_emulation, strip_newline_keepalive,
    third_party_reasoning_collapse_enabled, trust_proxy_headers, web_tool_emulation_enabled,
    REPORT_TZ_OFFSET_MAX, REPORT_TZ_OFFSET_MIN,
};
pub use self::security::{
    PluginTaskGrantsConfig, PluginsConfig, SecurityPolicyConfig, WebToolsConfig,
};
pub use self::server::{
    default_logo_url, default_panel_name, validate_brand_url, AdminConfig, DatabaseConfig,
    LegalSettings, ServerConfig,
};
/// 单测断言专用（生产路径已无消费者）：测试构建里保留 `crate::config` 路径，
/// 非测试构建不导出（避免 unused_imports）。
#[cfg(test)]
pub use self::usage::MAX_SWITCH_ATTEMPTS;
pub use self::usage::{UsageConfig, DEFAULT_RETRY_SWITCH_COUNT, RETRY_MAX_SWITCH_COUNT};

use self::io::{apply_env_overrides_from, default_config_path};
#[cfg(test)]
use self::server::default_port;
#[cfg(test)]
use self::usage::default_max_request_body_mb;

/// 默认 cf-ai-gw Worker 地址（AI Binding 方式调用 Cloudflare Workers AI）。
///
/// AIGX 不再直接调用 Cloudflare REST API（`api.cloudflare.com`），而是通过
/// cf-ai-gw Worker 桥接——Worker 内部使用 **AI Binding**（`env.AI.run()`）调用
/// Workers AI。本地址即 cf-ai-gw Worker 的部署地址。
pub const DEFAULT_CF_BINDING_URL: &str = "http://127.0.0.1:8787";

/// 报表日/时口径缺省偏移（小时）= 北京。
///
/// 三处同源共用这一个常量：`[report]` 段的 serde 缺省、进程级快照初值、
/// `AppConfig::default()`。与用户签到族缺省同为 8，避免同一面板出现两种「今天」。
const REPORT_TZ_DEFAULT_OFFSET: i32 = 8;

fn default_cf_binding_url() -> String {
    DEFAULT_CF_BINDING_URL.to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default)]
    pub server: ServerConfig,
    #[serde(default)]
    pub admin: AdminConfig,
    /// 公共使用条款和隐私政策（仅站点展示内容，不用于地理访问控制）。
    #[serde(default)]
    pub legal: LegalSettings,
    #[serde(default)]
    pub usage: UsageConfig,
    /// 易支付配置
    #[serde(default)]
    pub epay: EpayConfig,
    /// Stripe 支付配置
    #[serde(default)]
    pub stripe: StripeConfig,
    /// GitHub OAuth configuration
    #[serde(default)]
    pub github_oauth: GithubOauthConfig,
    /// Google OAuth configuration
    #[serde(default)]
    pub google_oauth: GoogleOauthConfig,
    /// LinuxDO OAuth configuration
    #[serde(default)]
    pub linuxdo_oauth: LinuxDoOauthConfig,
    /// 站点对外访问地址，用于构造回调 URL
    #[serde(default)]
    pub server_address: String,
    /// 通知系统配置（Telegram + SMTP）
    #[serde(default)]
    pub notify: NotifyConfig,
    /// cf-ai-gw Worker 部署地址（AI Binding 桥接）。
    ///
    /// AIGX 通过该地址调用 cf-ai-gw Worker，Worker 内部使用 **AI Binding**
    /// （`env.AI.run()`）调用 Cloudflare Workers AI，而非 REST API。
    /// 默认 `http://127.0.0.1:8787`（wrangler dev 本地调试）。
    #[serde(default = "default_cf_binding_url")]
    pub cf_binding_url: String,
    /// 兜底 cf-ai-gw Worker 的调用凭证（可选）。
    ///
    /// 空（默认）= 没有可用的兜底凭证；空 key 的匿名调用已在生产把
    /// Hub 401 掩盖成「客户端 key 错误」，故默认**不追加** Hub 兜底候选
    /// （见 `api::openai::resolve` 的 hub 可用性门禁），除非账号池非空或
    /// 显式开启 [`Self::cf_binding_allow_anonymous`]。
    #[serde(default)]
    pub cf_binding_key: String,
    /// 允许**全局匿名**调用 cf-ai-gw Worker（兜底 Worker 与账号池空 token 共用）。
    ///
    /// P2-11 语义澄清：这不是「只管兜底」的开关 —— `CfApiClient::ensure_worker_credential`
    /// 对**所有** Worker 出口生效，包括账号池里 `api_token` 为空的账号
    /// （此前被当作合法匿名账号）。默认 `false` 时空凭证一律拒绝（不发网络
    /// 请求、不静默匿名）；仅当 Worker 本身不校验鉴权（wrangler dev / 内网
    /// 网关）且确认所有匿名出口都可信时才应打开。
    #[serde(default)]
    pub cf_binding_allow_anonymous: bool,
    /// 数据库配置（多数据库后端支持）
    ///
    /// 留空则使用默认 FileStore（rusqlite），填 URL 则启用 SeaORM。
    #[serde(default)]
    pub database: DatabaseConfig,
    /// CORS 允许的来源列表（对外暴露时务必显式配置）。
    ///
    /// 生产环境应显式配置允许的前端来源（如 `["https://admin.example.com"]`）。
    /// 留空时优先使用 `server_address` 作为唯一允许来源；两者皆空则不发 CORS 头
    /// （跨源请求被浏览器拦截，同源不受影响），见 main.rs build_cors_layer。
    #[serde(default)]
    pub cors_origins: Vec<String>,
    /// 是否信任反向代理的 `X-Forwarded-For` / `X-Real-IP` 头。
    ///
    /// - `false`（默认）：忽略这两个头，来源 IP 读不到就是**空**（不写占位词；
    ///   直连部署无代理，客户端可伪造 XFF 头绕过 IP 白名单/黑名单或伪造日志归属）。
    /// - `true`：仅在确认部署于可信反代（Nginx/CF 等）之后开启，此时
    ///   由代理负责剥离外部传入的 XFF 并追加真实 IP。
    #[serde(default)]
    pub trust_proxy_headers: bool,
    /// AI 运维 Agent 配置（`[agent]` 段，自举式运维工作台）。
    #[serde(default)]
    pub agent: AgentConfig,
    /// 聊天功能配置（`[chat]` 段：LLM 自动标题等增值能力）。
    #[serde(default)]
    pub chat: ChatConfig,
    /// 报表口径配置（`[report]` 段：日/时聚合的时区偏移，P3-14）。
    #[serde(default)]
    pub report: ReportConfig,
    /// 渠道调度配置（`[channel]` 段）。
    #[serde(default)]
    pub channel: ChannelConfig,
    /// 服务器自动更新配置（`[update]` 段）。
    #[serde(default)]
    pub update: UpdateConfig,
    /// 间隔型定时任务配置（模型刷新 / 版本检查 + 三页自动刷新）
    #[serde(default)]
    pub scheduled_tasks: crate::scheduled_tasks::types::ScheduledSettings,
    /// 安全策略配置（`[security]` 段）：登录失败锁定与登录限流的可配参数。
    #[serde(default)]
    pub security: SecurityPolicyConfig,
    /// 插件宿主配置（`[plugins]` 段）：运维的插件发布源与安装目录（宿主恒开，无总开关）。
    #[serde(default)]
    pub plugins: PluginsConfig,
    /// 会话图片压缩与图片兼容（`[image_compat]` 段：压缩开关/长边/质量/阈值 +
    /// 视觉兼容 describe/switch 与备选链；压缩默认开、视觉兼容默认关）。
    #[serde(default)]
    pub image_compat: crate::image_compat::ImageCompatConfig,
    /// 统一错误处理策略（对齐 Agent2API v3.5.0-beta.2 `routingErrorPolicy`）。
    ///
    /// 缺省（`None`）= 未显式配置：错误决策沿用既有重试字段并按 legacy 投影；
    /// 存在且校验通过时，数据面自重试/换号按本段规则执行。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_policy: Option<crate::error_policy::ErrorPolicyConfig>,
    /// 路由并发请求策略（对齐 Agent2API v3.7.4 `routingParallelPolicy`）。
    /// 缺省（`None`）= 未配置；配置可保存/校验（GET/PUT /api/routing/parallel），
    /// 数据面执行（并发多路发车）尚未接入。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel_policy: Option<crate::parallel_policy::ParallelSettings>,
    /// 运行容量管理（对齐 Agent2API v3.5.0-beta.2 `runtimeCapacity`）。
    #[serde(default)]
    pub runtime_capacity: crate::runtime_capacity::CapacitySettings,
    /// 网页工具调用模拟开关（对齐 Agent2API v3.5.0-beta.2 `webToolEmulation`）。
    #[serde(default)]
    pub web_tools: WebToolsConfig,
    /// 插件受控任务授权边界（对齐 Agent2API v3.5.0-beta.2 `pluginManagedTaskGrants`）。
    #[serde(default)]
    pub plugin_task_grants: PluginTaskGrantsConfig,
    /// 余额自动查询调度策略（对齐 Agent2API beta 0d0f00c1 `usageQuerySchedule`）。
    ///
    /// 扁平 11 字段（camelCase 键与云端一致）：调用后快速补查、空闲降频、
    /// 已禁用账号策略、同出口错峰；进程内快照由
    /// [`usage_schedule::install_usage_schedule`] 刷新。
    #[serde(default)]
    pub usage_schedule: usage_schedule::UsageScheduleSettings,
    /// 模型广场排序设置（`[model_square]` 段，对照 new-api `model_square_setting`）。
    ///
    /// `manual` / `usage` / `mixed` 三种排序 + `requests` / `tokens` 指标 +
    /// 1/7/30 天周期 + 手工/置顶名单；校验与排序实现见 [`crate::pricing::square`]。
    #[serde(default)]
    pub model_square: crate::pricing::square::ModelSquareSetting,
}

/// [`ConfigManager::try_update`] 的错误。
///
/// - `Rejected`：闭包（字段校验）拒绝，配置**未动、未落盘**；
/// - `Persist`：落盘失败，**内存配置保持不变**（回滚，避免「保存失败但
///   运行期已按新值跑过一轮」的静默漂移）。
pub enum ConfigUpdateError<E> {
    Rejected(E),
    Persist(anyhow::Error),
}

impl<E> std::fmt::Display for ConfigUpdateError<E>
where
    E: std::fmt::Display,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected(e) => write!(f, "rejected: {e}"),
            Self::Persist(e) => write!(f, "persist failed: {e}"),
        }
    }
}

impl<E> std::fmt::Debug for ConfigUpdateError<E>
where
    E: std::fmt::Debug,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected(e) => f.debug_tuple("Rejected").field(e).finish(),
            Self::Persist(e) => f.debug_tuple("Persist").field(e).finish(),
        }
    }
}

pub struct ConfigManager {
    config: RwLock<AppConfig>,
    path: PathBuf,
    /// 写入串行锁：`try_update` 的「读-改-写」必须原子。
    ///
    /// 此前 `update(AppConfig)` 只是整包覆盖：两个管理员同时保存不同 tab
    /// （`/api/gateway/settings` 与 `/api/vision-compatibility`）时，后写者
    /// 用自己那份旧快照把前者的改动盖掉，**没有日志、无法自诊断**。
    write_lock: tokio::sync::Mutex<()>,
    /// 启动时配置文件**已存在但读不出/解析失败** → 置位。
    ///
    /// P1 根因修复：旧行为是回落默认配置后照常运行，随后任一保存
    /// （`ensure_session_secret` 首次生成 secret、管理面改设置）会把内存里的
    /// 默认值整份写回磁盘，**原文件不可恢复**——表现就是「部署新二进制后
    /// `config.toml` 被重置回 `127.0.0.1:8080`」。置位后 `save/save_with`
    /// 拒绝覆盖原文件，并在加载时先把原文件备份到 `config.toml.broken-<ts>`。
    protect_from_overwrite: std::sync::atomic::AtomicBool,
    /// 损坏配置的备份路径（诊断 / 报错信息用）。
    corrupt_backup: RwLock<Option<PathBuf>>,
}

impl ConfigManager {
    /// 创建 ConfigManager。如果未指定路径，默认使用 ~/.aigx/config.toml。
    ///
    /// 两条分支都会应用 `AIGX_<SECTION>__<FIELD>` 环境变量覆盖（#41 修的就是
    /// 「文件不存在」那条）：文件已存在时文件值打底、env 覆盖；首次启动时缺省值
    /// 打底、env 覆盖，再把**覆盖后的结果**落盘。
    pub async fn new(path: Option<PathBuf>) -> Self {
        Self::new_with(path, |key| std::env::var(key).ok()).await
    }

    /// [`new`](Self::new) 的可注入变体：`var` 决定某个环境变量读到什么（`None`＝没设）。
    ///
    /// 存在的理由是单测不能碰 `std::env::set_var`——那是全进程共享的状态，并行用例
    /// 互相污染必出顺序依赖假红（与本仓 `daily_agg::date_key_at` 这类「纯变体只喂测试、
    /// 生产不吃全局」的写法同构）。生产只走 [`new`](Self::new) 这一扇门。
    ///
    /// 参数取函数指针（而非泛型 `impl Fn`）：两扇门的真实入口传的是无捕获闭包，
    /// 自动退化成指针；测试同样用 `match` 常量表，不需要捕获任何东西。
    async fn new_with(path: Option<PathBuf>, var: fn(&str) -> Option<String>) -> Self {
        let path = path.unwrap_or_else(default_config_path);
        // 确保父目录存在
        if let Some(parent) = path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }

        let config = RwLock::new(AppConfig::default());
        let manager = Self {
            config,
            path,
            write_lock: tokio::sync::Mutex::new(()),
            protect_from_overwrite: std::sync::atomic::AtomicBool::new(false),
            corrupt_backup: RwLock::new(None),
        };

        // 如果配置文件已存在则加载，否则创建默认配置
        if manager.path.exists() {
            let _ = manager.load_with(var).await;
        } else {
            // #41：这一支原先直接存 `AppConfig::default()`，整套 env 覆盖失效
            // ⇒ 容器首次启动 / e2e 子进程带 `AIGX_SERVER__PORT` 起来照样监听 8080，
            // 要到第二次启动（文件已存在，走 load）才生效。
            let initial = apply_env_overrides_from(AppConfig::default(), var);
            *manager.config.write().await = initial;
            let _ = manager.save().await;
        }
        // 余额自动查询调度策略快照（usage_query::sweep 同步读取；启动加载后安装，
        // 之后每次配置落盘由 `save_with` 刷新 —— 管理面 PUT 热生效）。
        {
            let config = manager.config.read().await;
            usage_schedule::install_usage_schedule(config.usage_schedule);
        }

        manager
    }

    /// 从磁盘加载配置
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub async fn load(&self) -> AppConfig {
        self.load_with(|key| std::env::var(key).ok()).await
    }

    /// [`load`](Self::load) 的可注入变体（同 [`new_with`](Self::new_with)，为单测而设）。
    async fn load_with(&self, var: fn(&str) -> Option<String>) -> AppConfig {
        // 权限体检（只告警不阻断）：配置文件含 session_secret、SMTP/
        // Telegram 令牌、支付密钥等敏感数据，若被设成组/全可读（0644 等），
        // 同机其他账户即可读到。不 fail 是兼容考量——存量部署的 0644
        // 配置文件必须继续可用（save 已改为 0600 落盘，新写入的文件不会再出问题）。
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            if let Ok(meta) = std::fs::metadata(&self.path) {
                let mode = meta.permissions().mode() & 0o077;
                if mode != 0 {
                    tracing::warn!(
                        "config file {} is group/world readable (mode {:o}); \
                         it contains secrets (session_secret etc.) — chmod 0600",
                        self.path.display(),
                        meta.permissions().mode() & 0o777
                    );
                }
            }
        }
        // 读不到（首启）/ 读坏了（权限、编码）/ 解析不了（TOML 语法或类型错）
        // 三条路都回落默认配置，但**不能都静默**：后两条是「用户写的配置被
        // 整份丢弃」—— 渠道、密钥、管理员账号全在文件里，而进程照常起来、
        // 页面看起来只是「配置没了」。更糟的是下一次 `save()` 会把内存里的
        // 默认值写回磁盘，原文件不可恢复。现在的处理：读不出/解析不了时置
        // `protect_from_overwrite`（解析失败还会先备份原文件），此后所有
        // `save/save_with` 一律拒绝覆盖，运营修复或还原后重启即可。
        let content = match tokio::fs::read_to_string(&self.path).await {
            Ok(content) => content,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => {
                // 读不出（权限/编码）：无法备份，但**也不能让后续 save 覆盖**
                // 一个我们没读懂的文件。
                self.protect_from_overwrite
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                tracing::error!(
                    path = %self.path.display(),
                    %error,
                    "config file unreadable; falling back to default configuration in memory \
                     and refusing to overwrite it (fix permissions/encoding and restart)"
                );
                String::new()
            }
        };
        let config: AppConfig = match toml::from_str(&content) {
            Ok(config) => config,
            Err(error) => {
                // 空内容（首启）解析不会失败（每个字段都有 `#[serde(default)]`），
                // 走到这里说明文件真的坏了/旧格式不兼容。
                // 关键：先把原文件备份，再回落默认，并禁止后续 save 覆盖它——
                // 否则 `ensure_session_secret`（首次生成 secret）或任意管理面保存
                // 会把默认值写回磁盘，原配置不可恢复（「部署新二进制后配置被重置」）。
                let backup = self.backup_corrupt_config().await;
                *self.corrupt_backup.write().await = backup.clone();
                self.protect_from_overwrite
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                tracing::error!(
                    path = %self.path.display(),
                    %error,
                    backup = ?backup,
                    "config file is not valid TOML for AppConfig; falling back to default \
                     configuration in memory. The original has been backed up (if possible) and \
                     will NOT be overwritten. Fix or restore it, then restart."
                );
                AppConfig::default()
            }
        };
        let config = apply_env_overrides_from(config, var);
        let cfg = config.clone();
        *self.config.write().await = config;
        cfg
    }

    /// 保存配置到磁盘（tmp+rename 原子写，避免断电/崩溃留下半截 TOML）。
    ///
    /// 配置文件含 session_secret、SMTP/Telegram 令牌、支付密钥等敏感
    /// 数据 ⇒ tmp 文件先以 0600 落盘再 rename（rename 保留权限位）。
    /// Windows 无 POSIX 权限位，忽略。
    pub async fn save(&self) -> anyhow::Result<()> {
        // 持读锁序列化，再交给 `save_with` 落盘（两条落盘路径共用一份实现，
        // 避免「0600 + tmp+rename」的细节在两处漂移）。
        let content = {
            let config = self.config.read().await;
            toml::to_string_pretty(&*config)?
        };
        let tmp = self.path.with_extension("toml.tmp");
        // `save_with` 从 `AppConfig` 序列化；这里已有一份字符串，直接复用
        // 写盘段（见下方 `write_tmp_and_rename`）。
        self.write_tmp_and_rename(&tmp, &content).await?;
        let rate = self.config.read().await.epay.quota_per_yuan();
        crate::pricing::set_quota_per_yuan(rate);
        Ok(())
    }

    /// 把损坏/不兼容的配置文件原样复制一份到 `config.toml.broken-<ts>`。
    ///
    /// 失败只记日志（不阻断启动），返回值仅供诊断/报错信息使用。
    async fn backup_corrupt_config(&self) -> Option<PathBuf> {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let name = self
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "config.toml".to_string());
        let backup = self.path.with_file_name(format!("{name}.broken-{ts}"));
        match tokio::fs::copy(&self.path, &backup).await {
            Ok(_) => Some(backup),
            Err(e) => {
                tracing::error!(
                    path = %self.path.display(),
                    backup = %backup.display(),
                    %e,
                    "failed to back up unparseable config file"
                );
                None
            }
        }
    }

    /// 把已序列化的 TOML 内容原子落盘（tmp + rename，0600）。
    async fn write_tmp_and_rename(
        &self,
        tmp: &std::path::Path,
        content: &str,
    ) -> anyhow::Result<()> {
        // P1 根因闸：启动时原文件已存在却读不出/解析失败 → 一律拒绝覆盖。
        // 否则默认值会被写回磁盘，把用户原来的渠道/密钥/监听地址整份抹掉
        // （「部署新二进制后 config.toml 被重置成 127.0.0.1:8080」）。
        if self
            .protect_from_overwrite
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            let backup = self.corrupt_backup.read().await.clone();
            anyhow::bail!(
                "refusing to overwrite config file {}: it existed at startup but could not be \
                 read/parsed, so the original is left untouched{}; fix or restore it and restart",
                self.path.display(),
                backup
                    .map(|p| format!(" (backup: {})", p.display()))
                    .unwrap_or_default()
            );
        }
        #[cfg(unix)]
        {
            use tokio::io::AsyncWriteExt as _;
            let mut f = tokio::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(tmp)
                .await?;
            f.write_all(content.as_bytes()).await?;
            f.flush().await?;
        }
        #[cfg(not(unix))]
        {
            tokio::fs::write(tmp, content).await?;
        }
        tokio::fs::rename(tmp, &self.path).await?;
        Ok(())
    }

    /// 更新配置并持久化（整包覆盖）。
    ///
    /// ⚠️ 只适用于「调用方刚刚 `get()` 完整一份、且没有并发写者」的场景。
    /// 管理面 handler 请改用 [`try_update`](Self::try_update)：整包覆盖会让
    /// 两个管理员同时保存不同 tab 时互相丢更新。
    pub async fn update(&self, config: AppConfig) -> anyhow::Result<()> {
        let _guard = self.write_lock.lock().await;
        *self.config.write().await = config.clone();
        self.save().await?;
        // `save()` 不走 `save_with`，这里补一次全局倍率同步
        crate::pricing::set_quota_per_yuan(config.epay.quota_per_yuan());
        Ok(())
    }

    /// 字段级读-改-写：在同一把写锁内取当前快照、应用闭包、落盘、发布。
    ///
    /// `f` 拿到的是**当前**配置的 owned 副本（不是调用方几十毫秒前 `get()`
    /// 的旧快照），因此两个并发保存各自只改自己那段字段，互不覆盖。
    ///
    /// `f` 返回 `Err` 时不动配置、不落盘（校验失败即无副作用）。
    /// 闭包内不做 IO / 不 await —— 它持着写锁。
    pub async fn try_update<T, E>(
        &self,
        f: impl FnOnce(&mut AppConfig) -> Result<T, E>,
    ) -> Result<T, ConfigUpdateError<E>> {
        let _guard = self.write_lock.lock().await;
        let mut next = self.config.read().await.clone();
        let value = f(&mut next).map_err(ConfigUpdateError::Rejected)?;
        // 落盘失败要回滚内存：否则「保存失败但热配置已变」，重启后配置回退
        // 而运行期行为已按新值跑过一轮（无法复现的漂移）。
        self.save_with(&next)
            .await
            .map_err(ConfigUpdateError::Persist)?;
        *self.config.write().await = next;
        Ok(value)
    }

    /// 写入给定快照（`try_update` 在发布前落盘用；`save` 是它的读锁版本）。
    async fn save_with(&self, config: &AppConfig) -> anyhow::Result<()> {
        let content = toml::to_string_pretty(config)?;
        let tmp = self.path.with_extension("toml.tmp");
        self.write_tmp_and_rename(&tmp, &content).await?;
        // 兑换倍率（1 元 = ? 额度）是计费/充值/展示的全局口径：
        // 任何配置保存路径都同步一次，热生效（默认 200）。
        crate::pricing::set_quota_per_yuan(config.epay.quota_per_yuan());
        // 余额自动查询调度策略快照（管理面 PUT 经 try_update → save_with 热生效）。
        usage_schedule::install_usage_schedule(config.usage_schedule);
        Ok(())
    }

    /// Hold the published wallet conversion settings fixed through a renewal debit.
    pub(crate) async fn renewal_read(&self) -> tokio::sync::RwLockReadGuard<'_, AppConfig> {
        self.config.read().await
    }

    /// 获取当前配置的只读副本
    pub async fn get(&self) -> AppConfig {
        self.config.read().await.clone()
    }

    /// 同步读取请求体大小上限（MB）。数据面 `map_request` 中间件与
    /// audio multipart 接口是同步路径，无法 await，故用 try_read 快照。
    /// 拿不到锁时回退默认 25，避免阻塞数据面。
    pub fn max_request_body_mb(&self) -> usize {
        let mb = self.config.try_read().map(|c| c.usage.max_request_body_mb);
        mb.unwrap_or(25)
    }

    pub(crate) fn max_request_body_bytes(&self) -> usize {
        self.max_request_body_mb()
            .max(1)
            .saturating_mul(1024 * 1024)
    }

    /// 获取配置路径
    #[allow(dead_code)]
    pub fn path(&self) -> &PathBuf {
        &self.path
    }
}

#[cfg(test)]
mod tests;
