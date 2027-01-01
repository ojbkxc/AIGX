//! 通知系统：Telegram Bot + SMTP 邮件 + Slack + 通用 Webhook + Bark
//!
//! 参照 VFaka 的 aff-notify crate（Telegram + SMTP）与 burncloud 的
//! alert 通道（slack.rs/webhook.rs）实现统一通知服务。
//! - Telegram：通过 reqwest 调用 Bot API（不引入新依赖）
//! - SMTP：原生 TCP 实现（AUTH LOGIN），支持 STARTTLS（587 端口），
//!   明文回退（25 端口本地中继）。不引入 lettre。
//! - Slack：Incoming Webhook（attachments 格式，颜色按级别）
//! - Webhook：通用 JSON POST（结构化告警载荷）
//! - Bark：iOS 推送（`{server_url}/push`，POST JSON 含 device_key/title/body/group/sound）
//!   参照 Agent2API `notifications/channels.rs::send_bark`。
//!
//! 事件类型：充值成功 / 额度不足 / 渠道故障 / 提现请求 / 告警触发 / 登录成功 / 登录失败 / 自动签到失败。
//!
//! ── 配置持久化：FileStore 优先，config.toml 仅作首次默认 ────────────
//! `NotifyConfig` 存在**两处**存储：
//! 1. TOML（`AppConfig.notify`）：启动时作为默认值注入；
//! 2. FileStore（键 `notify_config`）：管理界面保存后落盘。
//!
//! 启动时 `restore_config` **用 FileStore 覆盖 TOML**——一旦界面保存过，
//! 改 config.toml 不再生效（界面保存的值为准）。这是有意设计：界面配置
//! 是运行期事实源，TOML 只是无界面历史时的兜底默认。运维须知：改通知
//! 配置请走「设置 → 通知」界面，不要直接编辑 config.toml（改了也会被
//! FileStore 里的旧值覆盖）。

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::RwLock;
use tracing::{info, warn};

pub mod alert;
pub mod alert_patrol;

// ── 配置 ─────────────────────────────────────────────────────────────

/// 持久化 key：FileStore 中的通知配置 JSON（管理界面保存后落盘，重启保留）
const NOTIFY_CONFIG_STORE_KEY: &str = "notify_config";

/// 通知配置（可序列化到 TOML，#[serde(default)] 兼容旧配置）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct NotifyConfig {
    /// 总开关
    #[serde(default)]
    pub enabled: bool,
    // 事件开关（对照 Agent2API notifications.EventSwitches：登录成功/登录失败/自动签到失败）
    /// 登录成功通知（真实接线：`api/admin/auth.rs` 登录成功路径触发）
    #[serde(default)]
    pub login_success: bool,
    /// 登录失败/锁定告警通知（真实接线：`api/admin/auth.rs` 认证失败累计处触发）
    #[serde(default)]
    pub login_failure: bool,
    /// 自动签到失败通知（真实接线：`plugin_package::checkin` 定时签到 worker 失败轮次触发；
    /// 手动签到不触发，默认关闭）
    #[serde(default)]
    pub checkin_failure: bool,
    // Telegram
    #[serde(default)]
    pub telegram_bot_token: String,
    #[serde(default)]
    pub telegram_chat_id: String,
    // SMTP
    #[serde(default)]
    pub smtp_host: String,
    #[serde(default)]
    pub smtp_port: u16,
    #[serde(default)]
    pub smtp_username: String,
    #[serde(default)]
    pub smtp_password: String,
    #[serde(default)]
    pub smtp_from: String,
    /// SMTP STARTTLS（端口 587 常见）；false=明文（25 本地中继）
    #[serde(default)]
    pub smtp_starttls: bool,
    /// SMTP SSL 直连（端口 465：TCP 建立后立即 TLS 握手）。
    /// 生产实证部分海外服务器连 smtp.163.com 仅 465 SSL 可达。
    /// 与 smtp_starttls 同开时 SSL 优先（465 服务器不做明文 EHLO，无法先 STARTTLS）。
    #[serde(default)]
    pub smtp_ssl: bool,
    // Slack / Webhook（参照 burncloud AlertConfig）
    #[serde(default)]
    pub slack_webhook_url: String,
    #[serde(default)]
    pub webhook_url: String,
    /// 通用 Webhook 附带的验证密钥（X-AIGX-Signature: sha256=hmac(body)）
    #[serde(default)]
    pub webhook_secret: String,
    // Bark（iOS 推送，参照 Agent2API BarkChannelConfig）
    /// Bark 服务基址（如 https://api.day.app；自建服务器亦可）
    #[serde(default)]
    pub bark_server_url: String,
    /// Bark 设备密钥（device_key）
    #[serde(default)]
    pub bark_device_key: String,
    /// 通知分组（留空时默认 "AIGX"）
    #[serde(default)]
    pub bark_group: String,
    /// 提示音（留空则不指定，由 Bark 用默认铃声）
    #[serde(default)]
    pub bark_sound: String,
}

impl NotifyConfig {
    /// Telegram 是否已配置
    pub fn telegram_ready(&self) -> bool {
        !self.telegram_bot_token.is_empty() && !self.telegram_chat_id.is_empty()
    }

    /// SMTP 是否已配置
    pub fn smtp_ready(&self) -> bool {
        !self.smtp_host.is_empty() && self.smtp_port > 0
    }

    /// Slack 是否已配置
    pub fn slack_ready(&self) -> bool {
        !self.slack_webhook_url.is_empty()
    }

    /// 通用 Webhook 是否已配置
    pub fn webhook_ready(&self) -> bool {
        !self.webhook_url.is_empty()
    }

    /// Bark 是否已配置（服务地址 + 设备密钥）
    pub fn bark_ready(&self) -> bool {
        !self.bark_server_url.trim().is_empty() && !self.bark_device_key.trim().is_empty()
    }
}

// ── 事件 ─────────────────────────────────────────────────────────────

/// 通知事件枚举
#[derive(Debug, Clone)]
pub enum NotifyEvent {
    /// 充值成功
    PaymentSuccess {
        user_email: String,
        amount: f64,
        quota: i64,
    },
    /// 额度不足
    QuotaLow { user_email: String, remaining: i64 },
    /// 渠道故障
    ChannelFailure { channel_name: String, error: String },
    /// 登录成功（对照 Agent2API notify_login_success；email 为脱敏展示，不泄露密码）
    LoginSuccess { email: String },
    /// 登录失败 / 锁定告警（对照 Agent2API notify_login_failure；email/ip 脱敏展示）
    LoginFailure { email: String, ip: String },
    /// 自动签到失败（对照 Agent2API notify_checkin_failure：仅 schedule/makeup/startup
    /// 等非手动轮次且 failures 非空时触发；failures 为「账号（原因）」短串，不含凭证）
    CheckinFailure {
        source: String,
        reason: String,
        failures: Vec<String>,
    },
    /// 提现请求
    #[allow(dead_code)]
    WithdrawRequest { user_email: String, amount: f64 },
    /// 告警规则触发（alert.rs 评估器输出）
    AlertTriggered { level: String, message: String },
}

// ── 服务 ─────────────────────────────────────────────────────────────

/// 通知服务：持有 NotifyConfig（运行时可更新）+ reqwest Client
pub struct NotifyService {
    config: RwLock<NotifyConfig>,
    client: reqwest::Client,
}

impl NotifyService {
    pub fn new(config: NotifyConfig) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config: RwLock::new(config),
            client,
        }
    }

    /// 获取当前配置快照
    pub async fn get_config(&self) -> NotifyConfig {
        self.config.read().await.clone()
    }

    /// 更新配置
    pub async fn update_config(&self, config: NotifyConfig) {
        *self.config.write().await = config;
    }

    /// 持久化当前配置到 FileStore（重启保留）。
    ///
    /// 原先 update_config 只改内存，服务重启后 SMTP/Telegram 等配置
    /// 全部丢失回 config.toml 默认值——管理界面保存的配置必须落盘。
    pub async fn persist_config(&self, store: &crate::storage::FileStore) -> Result<(), String> {
        let mut cfg = self.config.read().await.clone();
        // #17-⑤（生产实证 P3-9）：SMTP 密码不再明文落盘——持久化副本走
        // `enc1:` AES-256-GCM 信封（密钥在数据目录，见 crypto::secret）。
        // 内存快照保持明文（发信时用），只加密磁盘形态；已是 enc1: 的幂等。
        cfg.smtp_password = crate::crypto::secret::seal_or_keep(
            &cfg.smtp_password,
            &crate::crypto::secret::data_dir(),
        );
        store
            .put::<NotifyConfig>(NOTIFY_CONFIG_STORE_KEY, &cfg)
            .map_err(|e| format!("persist notify config: {e}"))
    }

    /// 从 FileStore 恢复持久化配置（无记录时不覆盖 config.toml 值）。
    pub async fn restore_config(&self, store: &crate::storage::FileStore) {
        match store.get::<NotifyConfig>(NOTIFY_CONFIG_STORE_KEY) {
            Ok(Some(cfg)) => {
                *self.config.write().await = cfg;
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("恢复通知配置失败，沿用 config.toml 值: {e}"),
        }
    }

    // ── Telegram ─────────────────────────────────────────────────────

    /// 发送 Telegram 消息（HTML parse_mode）
    pub async fn send_telegram(&self, message: &str) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        self.send_telegram_with(&cfg, message).await
    }

    async fn send_telegram_with(&self, cfg: &NotifyConfig, message: &str) -> Result<(), String> {
        if !cfg.telegram_ready() {
            return Err("Telegram bot_token or chat_id not configured".into());
        }
        let url = format!(
            "https://api.telegram.org/bot{}/sendMessage",
            cfg.telegram_bot_token
        );
        let payload = serde_json::json!({
            "chat_id": cfg.telegram_chat_id,
            "text": message,
            "parse_mode": "HTML",
            "disable_web_page_preview": true,
        });
        let resp = self
            .client
            .post(&url)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Telegram request failed: {}", e.without_url()))?;
        if !resp.status().is_success() {
            let body = crate::net_guard::read_text_truncated(resp, 64 * 1024).await;
            return Err(format!("Telegram API error: {}", body));
        }
        Ok(())
    }

    // ── SMTP ─────────────────────────────────────────────────────────

    /// 发送邮件（原生 TCP SMTP + AUTH LOGIN，支持 STARTTLS）
    pub async fn send_email(&self, to: &str, subject: &str, body: &str) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        send_smtp_raw(&cfg, to, subject, body).await
    }

    // ── Slack / Webhook（参照 burncloud alert channels） ─────────────

    /// 发送 Slack 通知（Incoming Webhook，attachments 颜色按级别）
    pub async fn send_slack(&self, level: &str, message: &str) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        self.send_slack_with(&cfg, level, message).await
    }

    async fn send_slack_with(
        &self,
        cfg: &NotifyConfig,
        level: &str,
        message: &str,
    ) -> Result<(), String> {
        if !cfg.slack_ready() {
            return Err("Slack webhook URL not configured".into());
        }
        let color = match level {
            "info" => "#36a64f",
            "warning" => "#ffcc00",
            "critical" => "#ff0000",
            _ => "#808080",
        };
        let payload = serde_json::json!({
            "attachments": [{
                "color": color,
                "title": format!("AIGX {} Alert", level),
                "text": message,
                "footer": "AIGX Alert System",
                "ts": chrono::Utc::now().timestamp(),
            }]
        });
        let resp = self
            .client
            .post(&cfg.slack_webhook_url)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Slack request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Slack webhook returned status: {}", resp.status()));
        }
        Ok(())
    }

    /// 发送通用 Webhook 通知（结构化 JSON + 可选 HMAC-SHA256 签名头）
    pub async fn send_webhook(&self, payload: &serde_json::Value) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        self.send_webhook_with(&cfg, payload).await
    }

    async fn send_webhook_with(
        &self,
        cfg: &NotifyConfig,
        payload: &serde_json::Value,
    ) -> Result<(), String> {
        if !cfg.webhook_ready() {
            return Err("Webhook URL not configured".into());
        }
        let body =
            serde_json::to_string(payload).map_err(|e| format!("Webhook serialize failed: {e}"))?;
        let resp = self
            .client
            .post(&cfg.webhook_url)
            .header(
                "X-AIGX-Signature",
                format!("sha256={}", webhook_hmac(&cfg.webhook_secret, &body)),
            )
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|e| format!("Webhook request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Webhook returned status: {}", resp.status()));
        }
        Ok(())
    }

    // ── Bark（iOS 推送，参照 Agent2API send_bark） ────────────────────

    /// 发送 Bark 推送（默认标题 "AIGX 通知"）。
    pub async fn send_bark(&self, title: &str, body: &str) -> Result<(), String> {
        let cfg = self.config.read().await.clone();
        self.send_bark_with(&cfg, title, body).await
    }

    async fn send_bark_with(
        &self,
        cfg: &NotifyConfig,
        title: &str,
        body: &str,
    ) -> Result<(), String> {
        bark_check_ready(cfg)?;
        let endpoint = bark_endpoint(&cfg.bark_server_url);
        let payload = bark_payload(cfg, title, body);
        let resp = self
            .client
            .post(&endpoint)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Bark request failed: {e}"))?;
        let status = resp.status();
        let text = crate::net_guard::read_text_truncated(resp, 64 * 1024).await;
        let parsed: Option<serde_json::Value> = serde_json::from_str(&text).ok();
        // Bark 约定：HTTP 200 但业务 code != 200 也算失败（如无效 device_key）
        let code_err = matches!(
            parsed
                .as_ref()
                .and_then(|v| v.get("code"))
                .and_then(|c| c.as_i64()),
            Some(code) if code != 200
        );
        if !status.is_success() || code_err {
            let msg = parsed
                .as_ref()
                .and_then(|v| v.get("message"))
                .and_then(|m| m.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| text.trim().chars().take(160).collect());
            return Err(if msg.is_empty() {
                format!("Bark returned HTTP {status}")
            } else {
                format!("Bark error: {msg}")
            });
        }
        Ok(())
    }

    // ── 统一事件分发 ─────────────────────────────────────────────────

    /// 根据事件类型发送通知（同步等待）。通常用 `notify_spawn` 异步触发。
    pub async fn notify(&self, event: &NotifyEvent) {
        let cfg = self.config.read().await.clone();
        if !cfg.enabled {
            return;
        }

        // 事件级开关（对照 Agent2API EventSwitches）：总开关开不代表每个事件都发，
        // 逐事件过滤，未开启的事件静默跳过（不伪造触发）。
        if !event_enabled(&cfg, event) {
            return;
        }

        let (tg_text, email_to, email_subject, email_body) = render_event(event);

        // Bark 用纯文本（Telegram 文本是 HTML，Bark 不解析标签）
        let bark_text = tg_text.as_deref().map(strip_html_tags);

        // Telegram
        if let Some(text) = tg_text {
            if cfg.telegram_ready() {
                if let Err(e) = self.send_telegram_with(&cfg, &text).await {
                    warn!("Notify telegram failed: {}", e);
                } else {
                    info!("Notify telegram sent for event");
                }
            }
        }

        // Email
        if let Some(to) = email_to {
            if !to.is_empty() && cfg.smtp_ready() {
                if let Err(e) = send_smtp_raw(&cfg, &to, &email_subject, &email_body).await {
                    warn!("Notify email failed: {}", e);
                } else {
                    info!("Notify email sent to {}", to);
                }
            }
        }

        // Bark（iOS 推送，纯文本）
        if let Some(text) = bark_text {
            if cfg.bark_ready() {
                if let Err(e) = self.send_bark_with(&cfg, "AIGX 通知", &text).await {
                    warn!("Notify bark failed: {}", e);
                } else {
                    info!("Notify bark sent for event");
                }
            }
        }
    }

    /// 任务插件 `ctx.notify.send(title, body)` 的真实投递：把一条任务通知发到
    /// 通知中心里已就绪的渠道（Telegram / Slack / Webhook / Bark），返回实际
    /// 接受的渠道列表。总开关关闭或没有就绪渠道时返回空列表，调用方据此如实
    /// 报告 `sent=false`，不伪造已发送。
    pub async fn deliver_task_notification(&self, title: &str, body: &str) -> Vec<&'static str> {
        let cfg = self.config.read().await.clone();
        if !cfg.enabled {
            return Vec::new();
        }
        let text = match (title.is_empty(), body.is_empty()) {
            (true, _) => body.to_string(),
            (false, true) => title.to_string(),
            (false, false) => format!("{title}\n{body}"),
        };
        let mut delivered = Vec::new();
        if cfg.telegram_ready() {
            let escaped = text
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            match self.send_telegram_with(&cfg, &escaped).await {
                Ok(()) => delivered.push("telegram"),
                Err(error) => warn!("Task notify telegram failed: {error}"),
            }
        }
        if cfg.slack_ready() {
            match self.send_slack_with(&cfg, "info", &text).await {
                Ok(()) => delivered.push("slack"),
                Err(error) => warn!("Task notify slack failed: {error}"),
            }
        }
        if cfg.webhook_ready() {
            let payload = serde_json::json!({
                "source": "task-plugin",
                "title": title,
                "message": body,
            });
            match self.send_webhook_with(&cfg, &payload).await {
                Ok(()) => delivered.push("webhook"),
                Err(error) => warn!("Task notify webhook failed: {error}"),
            }
        }
        if cfg.bark_ready() {
            let bark_title = if title.is_empty() {
                "AIGX 任务通知"
            } else {
                title
            };
            match self.send_bark_with(&cfg, bark_title, body).await {
                Ok(()) => delivered.push("bark"),
                Err(error) => warn!("Task notify bark failed: {error}"),
            }
        }
        delivered
    }

    /// 异步触发通知（spawn，不阻塞调用方；信号量限流防并发通知风暴）
    pub fn notify_spawn(self: &Arc<Self>, event: NotifyEvent) {
        static NOTIFY_LIMIT: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
            std::sync::OnceLock::new();
        let sem = NOTIFY_LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(16)));
        let Ok(permit) = Arc::clone(sem).try_acquire_owned() else {
            warn!("Notify concurrency limit reached (16); dropping event");
            return;
        };
        let svc = self.clone();
        tokio::spawn(async move {
            let _permit = permit;
            svc.notify(&event).await;
        });
    }
}

// ── 事件渲染 ─────────────────────────────────────────────────────────

/// 事件级分发过滤（纯函数，便于单测验证「默认关闭」「手动签到不触发」语义）。
fn event_enabled(cfg: &NotifyConfig, event: &NotifyEvent) -> bool {
    match event {
        NotifyEvent::LoginSuccess { .. } => cfg.login_success,
        NotifyEvent::LoginFailure { .. } => cfg.login_failure,
        NotifyEvent::CheckinFailure {
            source, failures, ..
        } => {
            cfg.checkin_failure
                && matches!(source.as_str(), "schedule" | "makeup" | "startup")
                && !failures.is_empty()
        }
        _ => true,
    }
}

/// Telegram HTML 文本插值转义（内部错误码 / 账号标签进入 `<b>` 消息前去掉标记注入面）。
fn escape_html(raw: &str) -> String {
    raw.chars()
        .map(|ch| match ch {
            '<' => "＜".to_string(),
            '>' => "＞".to_string(),
            '&' => "＆".to_string(),
            other => other.to_string(),
        })
        .collect()
}

fn checkin_failure_lines(reason: &str, failures: &[String]) -> (String, String) {
    let preview: Vec<String> = failures
        .iter()
        .take(10)
        .map(|item| {
            format!(
                "• {}",
                escape_html(&item.trim().chars().take(120).collect::<String>())
            )
        })
        .collect();
    let mut lines = preview.join("\n");
    if failures.len() > preview.len() {
        lines.push_str(&format!("\n…等共 {} 个账号", failures.len()));
    }
    let reason_label = escape_html(&reason.trim().chars().take(80).collect::<String>());
    (reason_label, lines)
}

/// 当前北京时间标签（UTC+8，纯展示，不依赖系统本地时区）。
fn now_beijing_label() -> String {
    let beijing = chrono::Utc::now() + chrono::Duration::hours(8);
    format!("{} (UTC+8)", beijing.format("%Y-%m-%d %H:%M:%S"))
}

/// IP 末段脱敏：`1.2.3.4` → `1.2.3.x`，保留网段便于定位、隐藏主机位。
/// 非 IPv4 形态（含 IPv6 / 空 / 异常）原样返回，不猜。
fn mask_ip_tail(ip: &str) -> String {
    let t = ip.trim();
    let parts: Vec<&str> = t.split('.').collect();
    if parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
    {
        format!("{}.{}.{}.x", parts[0], parts[1], parts[2])
    } else {
        t.to_string()
    }
}

/// 将事件渲染为 (Telegram 文本, 收件邮箱, 邮件主题, 邮件正文)
fn render_event(event: &NotifyEvent) -> (Option<String>, Option<String>, String, String) {
    match event {
        NotifyEvent::PaymentSuccess {
            user_email,
            amount,
            quota,
        } => {
            let tg = format!(
                "<b>✅ 充值成功</b>\n\n用户: {}\n金额: {:.2}\n配额: +{}",
                user_email, amount, quota
            );
            let subject = format!("AIGX 充值成功 - {:.2}", amount);
            let body = format!(
                "您的充值已成功到账。\n\n用户: {}\n金额: {:.2}\n配额: +{}\n\n感谢您的支持。",
                user_email, amount, quota
            );
            (Some(tg), Some(user_email.clone()), subject, body)
        }
        NotifyEvent::QuotaLow {
            user_email,
            remaining,
        } => {
            let tg = format!(
                "<b>⚠️ 额度不足</b>\n\n用户: {}\n剩余配额: {}",
                user_email, remaining
            );
            let subject = "AIGX 额度不足提醒".to_string();
            let body = format!(
                "您的账户额度即将耗尽。\n\n用户: {}\n剩余配额: {}\n\n请及时充值。",
                user_email, remaining
            );
            (Some(tg), Some(user_email.clone()), subject, body)
        }
        NotifyEvent::ChannelFailure {
            channel_name,
            error,
        } => {
            let tg = format!(
                "<b>❌ 渠道故障</b>\n\n渠道: {}\n错误: {}",
                channel_name, error
            );
            (Some(tg), None, String::new(), String::new())
        }
        NotifyEvent::LoginSuccess { email } => {
            let tg = format!("<b>✅ 登录成功</b>\n\n账号: {}", email);
            let subject = "AIGX 登录成功".to_string();
            let body = format!(
                "管理员账号 {} 已成功登录管理面板。\n\n如非本人操作，请及时检查账号安全。",
                email
            );
            (Some(tg), Some(email.clone()), subject, body)
        }
        NotifyEvent::LoginFailure { email, ip } => {
            // IP 末段脱敏：保留网段便于定位，隐藏主机位，避免完整凭据式信息外发。
            let masked_ip = mask_ip_tail(ip);
            let tg = format!("<b>⚠️ 登录失败</b>\n\n账号: {}\n来源: {}", email, masked_ip);
            let subject = "AIGX 登录失败告警".to_string();
            let body = format!(
                "账号 {} 登录失败（来源：{}）。连续失败达阈值将触发锁定，请留意异常登录尝试。",
                email, masked_ip
            );
            (Some(tg), Some(email.clone()), subject, body)
        }
        NotifyEvent::CheckinFailure {
            reason, failures, ..
        } => {
            // 与 A2A notify_checkin_failure 文案结构一致：轮次原因、失败账号数、
            // 前 10 条明细（超出写「…等共 N 个账号」）、北京时间；发送给已配置的通知渠道。
            let count = failures.len();
            let (reason_label, lines) = checkin_failure_lines(reason, failures);
            let time_label = now_beijing_label();
            let tg = format!(
                "<b>⚠️ 自动签到失败提醒</b>\n\n触发轮次：{reason_label}\n失败数量：{count} 个账号\n失败明细：\n{lines}\n时间：{time_label}"
            );
            let subject = format!("AIGX 自动签到失败提醒（{count} 个账号）");
            let body = format!(
                "自动签到失败提醒\n\n触发轮次：{reason}\n失败数量：{count} 个账号\n失败明细：\n{lines}\n时间：{time_label}"
            );
            (Some(tg), None, subject, body)
        }
        NotifyEvent::WithdrawRequest { user_email, amount } => {
            let tg = format!(
                "<b>💰 提现请求</b>\n\n用户: {}\n金额: {:.2}",
                user_email, amount
            );
            (Some(tg), None, String::new(), String::new())
        }
        NotifyEvent::AlertTriggered { level, message } => {
            let icon = match level.as_str() {
                "critical" => "🚨",
                "warning" => "⚠️",
                _ => "ℹ️",
            };
            let tg = format!("<b>{icon} AIGX 告警</b>\n\n{message}");
            (Some(tg), None, String::new(), String::new())
        }
    }
}

// ── Bark 载荷构造（纯函数，便于测试） ────────────────────────────────

/// Bark 推送端点：`{server_url}/push`（去除基址尾部斜杠）。
fn bark_endpoint(server_url: &str) -> String {
    format!("{}/push", server_url.trim().trim_end_matches('/'))
}

/// 构造 Bark POST 载荷。group 留空时用默认分组 "AIGX"；
/// sound 留空时不带该字段（Bark 用默认铃声）。
fn bark_payload(cfg: &NotifyConfig, title: &str, body: &str) -> serde_json::Value {
    let group = {
        let g = cfg.bark_group.trim();
        if g.is_empty() {
            "AIGX"
        } else {
            g
        }
    };
    let mut payload = serde_json::json!({
        "device_key": cfg.bark_device_key.trim(),
        "title": title,
        "body": body,
        "group": group,
    });
    let sound = cfg.bark_sound.trim();
    if !sound.is_empty() {
        payload["sound"] = serde_json::Value::String(sound.to_string());
    }
    payload
}

/// Bark 配置就绪校验（发送前置检查，未配置直接报错不发起请求）。
fn bark_check_ready(cfg: &NotifyConfig) -> Result<(), String> {
    if !cfg.bark_ready() {
        return Err("Bark server_url or device_key not configured".into());
    }
    Ok(())
}

/// 去除简单 HTML 标签（Telegram 文本用 `<b>`/`<i>` 标记，Bark 不解析）。
/// 事件文本仅含自产的成对标签，线性扫描即可，不做完整 HTML 解析。
fn strip_html_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out
}

// ── 原生 SMTP 实现 ───────────────────────────────────────────────────

/// SMTP 会话流：抽象明文 TcpStream 与 STARTTLS 升级后的 TlsStream，
/// 使 EHLO/AUTH/MAIL/DATA 阶段代码在两种传输下复用。
///
/// TLS 变体比明文大很多（~1KB vs 40B），用 `Box` 压缩枚举体积——否则
/// clippy::large-enum-variant 报错。状态机热路径不敏感（每封邮件仅构造一次）。
enum SmtpTransport {
    Plain(TcpStream),
    Tls(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

impl SmtpTransport {
    async fn write_line(&mut self, data: &str) -> Result<(), String> {
        use tokio::io::AsyncWriteExt;
        match self {
            Self::Plain(s) => s
                .write_all(data.as_bytes())
                .await
                .map_err(|e| format!("SMTP write failed: {e}")),
            Self::Tls(s) => s
                .write_all(data.as_bytes())
                .await
                .map_err(|e| format!("SMTP write failed: {e}")),
        }
    }

    async fn read_line(&mut self) -> Result<String, String> {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            let n = match self {
                Self::Plain(s) => s.read(&mut byte).await,
                Self::Tls(s) => s.read(&mut byte).await,
            }
            .map_err(|e| format!("SMTP read failed: {e}"))?;
            if n == 0 {
                return Err("SMTP connection closed".into());
            }
            buf.push(byte[0]);
            if buf.ends_with(b"\r\n") {
                break;
            }
            if buf.len() > 8192 {
                return Err("SMTP line too long".into());
            }
        }
        String::from_utf8(buf)
            .map(|s| s.trim_end_matches(['\r', '\n']).to_string())
            .map_err(|e| format!("SMTP non-utf8: {e}"))
    }

    /// 读取多行 SMTP 响应（直到最后一行以 "code " 而非 "code-" 结束，最多 64 行）
    async fn read_multiline(&mut self) -> Result<String, String> {
        const MAX_SMTP_MULTILINE: usize = 64;
        let mut last: String;
        let mut lines = 0usize;
        loop {
            let line = self.read_line().await?;
            lines += 1;
            let is_last = line.len() >= 4 && line.as_bytes()[3] == b' ';
            last = line;
            if is_last {
                break;
            }
            if lines >= MAX_SMTP_MULTILINE {
                return Err("SMTP multiline response exceeded 64 lines".into());
            }
        }
        Ok(last)
    }
}

fn validate_smtp_envelope(from: &str, to: &str, subject: &str) -> Result<(), String> {
    if to.is_empty() {
        return Err("Recipient is empty".into());
    }
    let has_ctrl = |s: &str| s.chars().any(|c| matches!(c, '\r' | '\n' | '\0'));
    let bad_addr =
        |s: &str| has_ctrl(s) || s.chars().any(|c| c == '<' || c == '>' || c.is_whitespace());
    if bad_addr(from) {
        return Err("SMTP sender address contains invalid characters".into());
    }
    if bad_addr(to) {
        return Err("SMTP recipient address contains invalid characters".into());
    }
    if has_ctrl(subject) {
        return Err("SMTP subject contains invalid control characters".into());
    }
    Ok(())
}

/// 原生 TCP SMTP 发送（AUTH LOGIN，可选 STARTTLS / 465 SSL 直连）
///
/// 流程：connect → [ssl 直连：立即 TLS] / [明文 EHLO → STARTTLS + TLS handshake + EHLO]
///       → AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT
///
/// STARTTLS（批次7c）：smtp_starttls=true 且 smtp_ssl=false 时用 tokio-rustls
/// 做真正的 TLS 升级——EHLO 检测到服务器宣告 STARTTLS 能力才发送 STARTTLS，
/// 握手后重新 EHLO 再 AUTH。服务器不支持或握手失败则报错（不静默
/// 降级明文——明文降级会把凭据暴露给中间人）。
/// smtp_ssl=true（465）：TCP 建立后立即 TLS 握手，欢迎信息起全程走 TLS 层；
/// 与 smtp_starttls 同开时 SSL 优先（传输已是 TLS，无法再 STARTTLS）。
/// 两者都为 false（默认）保持明文行为（25 端口本地中继）。
async fn send_smtp_raw(
    cfg: &NotifyConfig,
    to: &str,
    subject: &str,
    body: &str,
) -> Result<(), String> {
    if !cfg.smtp_ready() {
        return Err("SMTP host/port not configured".into());
    }
    validate_smtp_envelope(&cfg.smtp_from, to, subject)?;
    tokio::time::timeout(
        Duration::from_secs(30),
        send_smtp_session(cfg, to, subject, body),
    )
    .await
    .map_err(|_| "SMTP session timed out after 30s".to_string())?
}

async fn send_smtp_session(
    cfg: &NotifyConfig,
    to: &str,
    subject: &str,
    body: &str,
) -> Result<(), String> {
    let addr = format!("{}:{}", cfg.smtp_host, cfg.smtp_port);
    let stream = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addr))
        .await
        .map_err(|_| "SMTP connect timed out after 10s".to_string())?
        .map_err(|e| format!("SMTP connect failed: {}", e))?;
    // 禁用 Nagle（整体会话超时由外层 send_smtp_raw 兜底）
    let _ = stream.set_nodelay(true);
    // 465 SSL 直连：TCP 连接建立后立即 TLS（域名验证用 smtp_host）
    let mut transport = if cfg.smtp_ssl {
        let tls = smtp_tls_handshake(stream, &cfg.smtp_host).await?;
        SmtpTransport::Tls(Box::new(tls))
    } else {
        SmtpTransport::Plain(stream)
    };

    // 读取欢迎信息（220）
    let greet = transport.read_line().await?;
    if !greet.starts_with("220") {
        return Err(format!("SMTP unexpected greeting: {}", greet));
    }

    // EHLO（明文或 SSL 直连后的首个 EHLO）
    transport.write_line("EHLO aigx.local\r\n").await?;
    let ehlo_caps = transport.read_multiline().await?;

    // STARTTLS 升级（可选；smtp_ssl=true 时传输已是 TLS，跳过）
    if cfg.smtp_starttls && !cfg.smtp_ssl {
        transport = smtp_starttls_upgrade(transport, &addr, &ehlo_caps).await?;
        // TLS 会话需重新 EHLO（RFC 3207 §4.2：握手后服务器遗忘先前状态）
        transport.write_line("EHLO aigx.local\r\n").await?;
        transport.read_multiline().await?;
    }

    // AUTH LOGIN
    if !cfg.smtp_username.is_empty() {
        transport.write_line("AUTH LOGIN\r\n").await?;
        let r = transport.read_line().await?;
        if !r.starts_with("334") {
            return Err(format!("SMTP AUTH LOGIN rejected: {}", r));
        }
        transport
            .write_line(&format!(
                "{}\r\n",
                STANDARD.encode(cfg.smtp_username.as_bytes())
            ))
            .await?;
        let r = transport.read_line().await?;
        if !r.starts_with("334") {
            return Err(format!("SMTP username rejected: {}", r));
        }
        // #17-⑤（P3-9）：smtp_password 的磁盘形态是 enc1: 信封（见
        // persist_config）；发信时解开。旧明文存量原样通过（下次保存自动升级）。
        let smtp_password = crate::crypto::secret::open_secret(
            &cfg.smtp_password,
            &crate::crypto::secret::data_dir(),
        );
        transport
            .write_line(&format!(
                "{}\r\n",
                STANDARD.encode(smtp_password.as_bytes())
            ))
            .await?;
        let r = transport.read_line().await?;
        if !r.starts_with("235") {
            return Err(format!("SMTP auth failed: {}", r));
        }
    }

    // MAIL FROM
    transport
        .write_line(&format!("MAIL FROM:<{}>\r\n", cfg.smtp_from))
        .await?;
    let r = transport.read_line().await?;
    if !r.starts_with("250") {
        return Err(format!("SMTP MAIL FROM rejected: {}", r));
    }

    // RCPT TO
    transport
        .write_line(&format!("RCPT TO:<{}>\r\n", to))
        .await?;
    let r = transport.read_line().await?;
    if !r.starts_with("250") {
        return Err(format!("SMTP RCPT TO rejected: {}", r));
    }

    // DATA
    transport.write_line("DATA\r\n").await?;
    let r = transport.read_line().await?;
    if !r.starts_with("354") {
        return Err(format!("SMTP DATA rejected: {}", r));
    }

    // 邮件内容（点号结束）
    // B12：SMTP dot-stuffing——正文行以 '.' 开头时需再加一个 '.' 前缀，
    // 否则会被服务器误认为 DATA 结束标记导致邮件被截断（RFC 5321 §4.5.2）
    let stuffed_body = body
        .lines()
        .map(|line| {
            if line.starts_with('.') {
                format!(".{line}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\r\n");
    let msg = format!(
        "From: {}\r\nTo: {}\r\nSubject: {}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n{}\r\n.\r\n",
        cfg.smtp_from, to, subject, stuffed_body
    );
    transport.write_line(&msg).await?;
    let r = transport.read_line().await?;
    if !r.starts_with("250") {
        return Err(format!("SMTP data send failed: {}", r));
    }

    // QUIT
    transport.write_line("QUIT\r\n").await?;
    Ok(())
}

/// STARTTLS 升级：明文流 → TLS 流。
///
/// `ehlo_caps` 为明文阶段 EHLO 的多行响应原文，用于检测服务器是否
/// 宣告 STARTTLS 能力（RFC 3207）。未宣告时返回错误（调用方要求
/// STARTTLS 却不可用，视为配置问题，不静默降级）。
async fn smtp_starttls_upgrade(
    mut transport: SmtpTransport,
    addr: &str,
    ehlo_caps: &str,
) -> Result<SmtpTransport, String> {
    if !ehlo_caps.to_uppercase().contains("STARTTLS") {
        return Err(format!(
            "SMTP server does not advertise STARTTLS (EHLO caps: {})",
            ehlo_caps.trim()
        ));
    }
    transport.write_line("STARTTLS\r\n").await?;
    let r = transport.read_line().await?;
    if !r.starts_with("220") {
        return Err(format!("SMTP STARTTLS rejected: {}", r));
    }

    // TLS 握手（rustls，ring 后端）
    let plain = match transport {
        SmtpTransport::Plain(s) => s,
        SmtpTransport::Tls(_) => return Err("SMTP already TLS".into()),
    };
    let tls = smtp_tls_handshake(plain, cfg_host(addr)).await?;
    Ok(SmtpTransport::Tls(Box::new(tls)))
}

/// TLS 握手（rustls，ring 后端）：STARTTLS 升级与 465 SSL 直连共用。
///
/// 系统信任库（Linux 常见路径；不可读时为空信任库——握手将失败，
/// 错误信息足以定位）。SNI 用主机名（非 IP 字面量——rustls 拒绝 IP SNI）。
async fn smtp_tls_handshake(
    stream: TcpStream,
    host: &str,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>, String> {
    let mut roots = tokio_rustls::rustls::RootCertStore::empty();
    if let Ok(iter) =
        rustls_pki_types::pem::PemObject::pem_file_iter("/etc/ssl/certs/ca-certificates.crt")
    {
        for cert in iter.flatten() {
            roots.add_parsable_certificates([cert]);
        }
    } else if let Ok(iter) =
        rustls_pki_types::pem::PemObject::pem_file_iter("/etc/pki/tls/certs/ca-bundle.crt")
    {
        for cert in iter.flatten() {
            roots.add_parsable_certificates([cert]);
        }
    }
    let config = tokio_rustls::rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let connector = tokio_rustls::TlsConnector::from(std::sync::Arc::new(config));

    let server_name = rustls_pki_types::ServerName::try_from(host.to_string())
        .map_err(|e| format!("SMTP SNI invalid: {e}"))?;
    connector
        .connect(server_name, stream)
        .await
        .map_err(|e| format!("SMTP TLS handshake failed: {e}"))
}

/// 从 "host:port" 提取 host。
fn cfg_host(addr: &str) -> &str {
    addr.rsplit_once(':').map(|(h, _)| h).unwrap_or(addr)
}

/// Webhook HMAC-SHA256 签名（GitHub Webhook 同款约定）。
/// secret 为空时返回空串（接收方可据此区分是否启用签名）。
fn webhook_hmac(secret: &str, body: &str) -> String {
    if secret.is_empty() {
        return String::new();
    }
    use hmac::Mac;
    use std::fmt::Write;
    let mut mac = <hmac::Hmac<sha2::Sha256> as Mac>::new_from_slice(secret.as_bytes())
        .expect("HMAC can take key of any size");
    mac.update(body.as_bytes());
    let digest = mac.finalize().into_bytes();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

// ── 测试 ─────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_payment_success() {
        let ev = NotifyEvent::PaymentSuccess {
            user_email: "u@x.com".into(),
            amount: 9.9,
            quota: 1000,
        };
        let (tg, to, subj, _body) = render_event(&ev);
        assert!(tg.unwrap().contains("充值成功"));
        assert_eq!(to.unwrap(), "u@x.com");
        assert!(subj.contains("9.90"));
    }

    #[test]
    fn render_channel_failure_no_email() {
        let ev = NotifyEvent::ChannelFailure {
            channel_name: "cf".into(),
            error: "boom".into(),
        };
        let (tg, to, _, _) = render_event(&ev);
        assert!(tg.unwrap().contains("渠道故障"));
        assert!(to.is_none());
    }

    #[test]
    fn notify_config_default() {
        let c = NotifyConfig::default();
        assert!(!c.enabled);
        assert!(!c.telegram_ready());
        assert!(!c.smtp_ready());
        assert!(!c.smtp_starttls);
        assert!(!c.smtp_ssl);
        assert!(!c.bark_ready());
    }

    #[test]
    fn bark_ready_judgment() {
        let mut c = NotifyConfig::default();
        assert!(!c.bark_ready(), "默认未配置");
        c.bark_server_url = "https://api.day.app".into();
        assert!(!c.bark_ready(), "仅服务地址不足以就绪");
        c.bark_device_key = "devkey".into();
        assert!(c.bark_ready(), "地址 + 密钥即就绪");
        // 纯空白不算配置
        c.bark_device_key = "   ".into();
        assert!(!c.bark_ready());
    }

    #[test]
    fn bark_endpoint_joins_push() {
        assert_eq!(
            bark_endpoint("https://api.day.app"),
            "https://api.day.app/push"
        );
        assert_eq!(
            bark_endpoint("https://api.day.app/"),
            "https://api.day.app/push"
        );
        assert_eq!(
            bark_endpoint("  https://bark.example.com/  "),
            "https://bark.example.com/push"
        );
    }

    #[test]
    fn bark_payload_fields_and_optional_sound() {
        let mut c = NotifyConfig {
            bark_server_url: "https://api.day.app".into(),
            bark_device_key: "devkey".into(),
            ..Default::default()
        };
        // 空 group → 默认 "AIGX"；空 sound → 不带该字段
        let p = bark_payload(&c, "标题", "正文");
        assert_eq!(p["device_key"], "devkey");
        assert_eq!(p["title"], "标题");
        assert_eq!(p["body"], "正文");
        assert_eq!(p["group"], "AIGX");
        assert!(p.get("sound").is_none(), "sound 留空不应带字段");

        // 指定 group / sound
        c.bark_group = " ops ".into();
        c.bark_sound = "bell".into();
        let p2 = bark_payload(&c, "t", "b");
        assert_eq!(p2["group"], "ops");
        assert_eq!(p2["sound"], "bell");
    }

    #[test]
    fn bark_check_ready_reports_unconfigured() {
        let mut c = NotifyConfig::default();
        assert!(bark_check_ready(&c).is_err(), "未配置应报错");
        c.bark_server_url = "https://api.day.app".into();
        assert!(bark_check_ready(&c).is_err(), "缺 device_key 应报错");
        c.bark_device_key = "k".into();
        assert!(bark_check_ready(&c).is_ok());
    }

    #[test]
    fn checkin_failure_event_switch_and_source_gating() {
        let ev = NotifyEvent::CheckinFailure {
            source: "schedule".to_string(),
            reason: "定时轮次".to_string(),
            failures: vec!["acc-1（upstream_rejected）".to_string()],
        };
        // 默认关闭：cfg.checkin_failure 默认 false，即使总开关开也不发
        let mut cfg = NotifyConfig {
            enabled: true,
            ..Default::default()
        };
        assert!(!event_enabled(&cfg, &ev), "checkin_failure 默认关闭不发");
        cfg.checkin_failure = true;
        assert!(event_enabled(&cfg, &ev), "开启后 schedule 失败轮次发");

        // 手动签到绝不触发（即使误传 manual 也被 event_enabled 拦截）
        let manual = NotifyEvent::CheckinFailure {
            source: "manual".to_string(),
            reason: "手动".to_string(),
            failures: vec!["acc-1（upstream_rejected）".to_string()],
        };
        assert!(!event_enabled(&cfg, &manual), "manual 来源永不发");

        // 空失败列表不发
        let empty = NotifyEvent::CheckinFailure {
            source: "schedule".to_string(),
            reason: "定时轮次".to_string(),
            failures: Vec::new(),
        };
        assert!(!event_enabled(&cfg, &empty));
    }

    #[test]
    fn render_checkin_failure_formats_count_preview_and_escapes_html() {
        let failures: Vec<String> = (1..=12)
            .map(|i| format!("acc-{i}（<b>原因</b>）"))
            .collect();
        let (tg, email_to, subject, body) = render_event(&NotifyEvent::CheckinFailure {
            source: "schedule".to_string(),
            reason: "定时 <cron>".to_string(),
            failures,
        });
        let tg = tg.expect("telegram body");
        assert!(tg.contains("自动签到失败提醒"));
        assert!(tg.contains("失败数量：12 个账号"));
        assert!(tg.contains("acc-1（＜b＞原因＜/b＞）"));
        assert!(tg.contains("acc-10"), "前 10 条都展示");
        assert!(!tg.contains("acc-11"), "第 11 条进入折叠计数");
        assert!(tg.contains("…等共 12 个账号"));
        assert!(!tg.contains("定时 <cron>"), "reason 中的尖括号已转义");
        assert!(email_to.is_none(), "管理告警类通知不绑定个人邮箱");
        assert!(subject.contains("12"), "邮件主题含失败数量");
        assert!(body.contains("acc-10") && body.contains("…等共 12 个账号"));
    }

    #[test]
    fn strip_html_tags_plain_text() {
        let plain = strip_html_tags("<b>✅ 充值成功</b>\n\n用户: u@x.com");
        assert_eq!(plain, "✅ 充值成功\n\n用户: u@x.com");
        assert_eq!(strip_html_tags("无标签"), "无标签");
    }

    #[test]
    fn smtp_envelope_rejects_injection() {
        assert!(
            validate_smtp_envelope("noreply@example.com", "user@example.com", "AIGX 通知").is_ok()
        );
        for bad_to in [
            "",
            "a@b.com\r\nRCPT TO:<evil@x.com>",
            "a@b.com\nX-Inject: 1",
            "a@b.com\0",
            "a@b.com>",
            "<a@b.com",
            "a b@example.com",
        ] {
            assert!(
                validate_smtp_envelope("noreply@example.com", bad_to, "ok").is_err(),
                "to={bad_to:?} should be rejected"
            );
        }
        assert!(
            validate_smtp_envelope("from@example.com\r\nBcc: x@y.com", "u@example.com", "ok")
                .is_err()
        );
        assert!(
            validate_smtp_envelope("from@example.com", "u@example.com", "hi\r\nBcc: x@y.com")
                .is_err()
        );
    }

    #[tokio::test]
    async fn task_notification_without_ready_channel_delivers_nothing() {
        let service = NotifyService::new(NotifyConfig::default());
        assert!(service
            .deliver_task_notification("任务完成", "已签到")
            .await
            .is_empty());
        let mut enabled_only = NotifyConfig::default();
        enabled_only.enabled = true;
        let service = NotifyService::new(enabled_only);
        assert!(service
            .deliver_task_notification("任务完成", "已签到")
            .await
            .is_empty());
    }
}
