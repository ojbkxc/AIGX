use serde::{Deserialize, Serialize};

// ── Default value functions ──────────────────────────────────────────

fn default_host() -> String {
    "127.0.0.1".to_string()
}

pub(super) fn default_port() -> u16 {
    8080
}

fn default_data_dir() -> String {
    "~/.aigx".to_string()
}

/// 生成资产目录总量上限默认 1GiB（#48）：按单张 ≤32MiB 估算约 32 张，
/// 对调试/回看足够，又不会让磁盘无界增长。
fn default_generated_images_max_bytes() -> u64 {
    1024 * 1024 * 1024
}

// ── Config structs ───────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    /// 管理面独立监听地址（可选，如 `127.0.0.1:9528`）。
    ///
    /// 设置后：主端口只承载数据面（`/v1/*`、无前缀兼容路由、`/livez`、
    /// `/readyz`、`/health`、`/metrics`）；管理面 `/api/*`、OAuth 浏览器
    /// 回调与前端静态资源只在 `admin_bind` 监听。未设置（None）时保持
    /// 单端口行为，存量部署零迁移。修改后需重启进程生效。
    #[serde(default)]
    pub admin_bind: Option<String>,
    #[serde(default = "default_data_dir")]
    pub data_dir: String,
    /// 日志目录（可选，默认 = data_dir/logs）
    #[serde(default)]
    pub log_dir: Option<String>,
    /// 请求统计目录（可选，默认 = data_dir/stats）
    #[serde(default)]
    pub request_stats_dir: Option<String>,
    /// 调试数据目录（可选，默认 = data_dir/debug）
    #[serde(default)]
    pub debug_dir: Option<String>,
    /// 生成图片资产落盘开关（#36）。开启后 /v1/images/* 响应中的
    /// b64_json 图片写入 `{data_dir}/generated_images/` 并附下载路径；
    /// 默认关闭，行为与既往一致（响应原样透传、不落盘）。
    #[serde(default)]
    pub save_generated_images: bool,
    /// 生成图片资产目录的总量上限（字节，#48）。开启落盘后目录会随
    /// 每次生成单调增长，故由 retention sweep 按 mtime 从最旧淘汰，
    /// 直到总量回落到上限内；`0` = 不设上限（不淘汰，运维逃生口）。
    #[serde(default = "default_generated_images_max_bytes")]
    pub generated_images_max_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminConfig {
    /// 会话签名密钥。为空时首次启动由 `ensure_session_secret` 生成并持久化。
    #[serde(default)]
    pub session_secret: String,
    /// 会话有效期（小时），默认 24。
    #[serde(default = "default_session_ttl")]
    pub session_ttl_hours: i64,
    /// 面板名称（默认 `AIGX`）：登录页、侧栏品牌、页面标题共用。
    #[serde(default = "default_panel_name")]
    pub panel_name: String,
    /// 面板 Logo 地址：默认站内 `/logo.png`；允许 http(s) 绝对 URL 或站内
    /// `/` 开头路径（拒绝 `javascript:` / `data:` 等可执行协议，防 XSS）。
    #[serde(default = "default_logo_url")]
    pub logo_url: String,
    /// 浏览器页签图标地址（可选）：为空时沿用 logo_url。
    #[serde(default)]
    pub favicon_url: Option<String>,
}

impl Default for AdminConfig {
    fn default() -> Self {
        Self {
            session_secret: String::new(),
            session_ttl_hours: default_session_ttl(),
            panel_name: default_panel_name(),
            logo_url: default_logo_url(),
            favicon_url: None,
        }
    }
}

/// Public legal-document display and plain-text overrides.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LegalSettings {
    pub terms_enabled: bool,
    pub privacy_enabled: bool,
    pub terms_text: String,
    pub privacy_text: String,
    pub operator_location: String,
}

impl Default for LegalSettings {
    fn default() -> Self {
        Self {
            terms_enabled: true,
            privacy_enabled: true,
            terms_text: String::new(),
            privacy_text: String::new(),
            operator_location: String::new(),
        }
    }
}

fn default_session_ttl() -> i64 {
    24
}

/// 默认面板名称（与 static/index.html 的 `<title>` 前缀一致）。
pub fn default_panel_name() -> String {
    "AIGX".to_string()
}

/// 默认 Logo：站内静态资源（`static/logo.png`）。
pub fn default_logo_url() -> String {
    "/logo.png".to_string()
}

/// 校验品牌资源地址（Logo / favicon）。
///
/// 只接受两类形态：
/// - `http://` / `https://` 绝对 URL（外链，交给浏览器按远端 CSP 处理）；
/// - 站内绝对路径 `/...`（如 `/logo.png`、`/assets/brand.png`）。
///
/// 明确拒绝 `javascript:`、`data:`、`vbscript:` 等可执行/内联协议
/// ——它们会直接注入 `<img src>` / `<link href>` 造成 XSS。
/// 空串与相对路径（如 `logo.png`）也拒绝：空串等于无品牌资源，相对
/// 路径会随 SPA 路由漂移，语义不确定。
pub fn validate_brand_url(raw: &str) -> Result<String, String> {
    let url = raw.trim();
    if url.is_empty() {
        return Err("地址不能为空".to_string());
    }
    // 首尾空白属于「看起来对、写进去就变样」的模糊输入：不替调用方静默
    // trim，原样拒绝（与下方「不能包含空白」同一保守口径）。
    if raw != url {
        return Err("地址不能带首尾空白".to_string());
    }
    if url.len() > 2048 {
        return Err("地址过长（上限 2048 字符）".to_string());
    }
    // 控制字符（含换行/制表）可以在部分解析器里被折叠成注入面，一律拒绝
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("地址不能包含空白或控制字符".to_string());
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        // 主机部分必须存在（`https://` 单独不是可用地址）
        let rest = &url[url.find("//").map(|i| i + 2).unwrap_or(url.len())..];
        if rest.is_empty() || rest.starts_with('/') {
            return Err("http(s) 地址缺少主机名".to_string());
        }
        return Ok(url.to_string());
    }
    if let Some(rest) = url.strip_prefix('/') {
        // 站内路径：排除协议相对 URL（`//evil.com/x` 会被浏览器当外域）
        if rest.starts_with('/') {
            return Err("站内路径不能以 // 开头（会被解析为外域地址）".to_string());
        }
        // 拒绝 `javascript:` 之类伪装成站内路径的形态（如 `/javascript:x`）
        if lower.contains(':') {
            return Err("站内路径不能包含协议前缀".to_string());
        }
        return Ok(url.to_string());
    }
    Err("只支持 http(s):// 外链或站内 / 开头路径".to_string())
}

/// 数据库配置 — 多数据库后端支持。
///
/// 渐进式迁移策略：
/// - `url` 为空（默认）：使用现有 FileStore（rusqlite bundled SQLite），零配置零依赖
/// - `url` 有值：启用 SeaORM 连接，支持 PostgreSQL/MySQL
///
/// 支持的 URL 格式：
/// - `postgres://user:pass@localhost:5432/aigx` — PostgreSQL
/// - `mysql://user:pass@localhost:3306/aigx` — MySQL
///
/// 注意：启用 SeaORM 后端需要编译时启用对应 feature：
/// ```text
/// cargo build --no-default-features --features "sea-orm,postgres"
/// cargo build --no-default-features --features "sea-orm,mysql"
/// ```
///
/// SQLite 场景由默认的 FileStore/rusqlite 后端覆盖，无需 SeaORM。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DatabaseConfig {
    /// 数据库连接 URL。留空则使用默认 FileStore（rusqlite）。
    ///
    /// 示例：
    /// - `sqlite://./data/aigx.db`
    /// - `postgres://user:pass@localhost:5432/aigx`
    /// - `mysql://user:pass@localhost:3306/aigx`
    #[serde(default)]
    pub url: String,
    /// 连接池最大连接数（默认 10）
    #[serde(default = "default_max_connections")]
    pub max_connections: u32,
}

fn default_max_connections() -> u32 {
    10
}

impl DatabaseConfig {
    /// 是否启用 SeaORM 后端（url 非空时启用）。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn is_enabled(&self) -> bool {
        !self.url.trim().is_empty()
    }
}

// ── Default implementations ──────────────────────────────────────────

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
            admin_bind: None,
            data_dir: default_data_dir(),
            log_dir: None,
            request_stats_dir: None,
            debug_dir: None,
            save_generated_images: false,
            generated_images_max_bytes: default_generated_images_max_bytes(),
        }
    }
}
