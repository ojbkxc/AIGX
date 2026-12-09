use std::path::PathBuf;

use super::report_tz_offset_valid;
use super::AppConfig;

/// 返回默认的配置文件路径：~/.aigx/config.toml
pub(super) fn default_config_path() -> PathBuf {
    let home = dirs::home_dir().unwrap_or_default();
    home.join(".aigx").join("config.toml")
}

/// 展开 ~ 为 home 目录
pub fn expand_path(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        let home = dirs::home_dir().unwrap_or_default();
        home.join(rest)
    } else if path == "~" {
        dirs::home_dir().unwrap_or_default()
    } else {
        PathBuf::from(path)
    }
}

/// 存储目录快照（logDir / requestStatsDir / debugDir）。
///
/// 未配置时回落到 `data_dir` 的子目录（logs / stats / debug）。
/// 对应基线 `storage_dirs()`。
pub struct StorageDirs {
    pub log_dir: PathBuf,
    pub request_stats_dir: PathBuf,
    pub debug_dir: PathBuf,
}

pub fn storage_dirs(config: &AppConfig) -> StorageDirs {
    let base = expand_path(&config.server.data_dir);
    let resolve = |raw: &Option<String>, sub: &str| -> PathBuf {
        raw.as_deref()
            .map(expand_path)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| base.join(sub))
    };
    StorageDirs {
        log_dir: resolve(&config.server.log_dir, "logs"),
        request_stats_dir: resolve(&config.server.request_stats_dir, "stats"),
        debug_dir: resolve(&config.server.debug_dir, "debug"),
    }
}

/// 隐藏数据库 URL 里的用户名与密码，专供日志输出。
///
/// `postgres://user:pass@host:5432/db` → `postgres://***@host:5432/db`；
/// 非法 URL 一律返回占位串，绝不把原文写进日志（原文可能含生产密码）。
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub fn redact_url_credentials(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match url::Url::parse(trimmed) {
        Ok(mut parsed) => {
            let has_user = !parsed.username().is_empty();
            if has_user || parsed.password().is_some() {
                let _ = parsed.set_password(None);
                if has_user {
                    let _ = parsed.set_username("***");
                }
            }
            parsed.to_string()
        }
        Err(_) => "<invalid database url>".to_string(),
    }
}

/// 环境变量覆盖配置（容器部署用）的纯函数实现：`var` 决定某个环境变量读到什么
/// （`None`＝没设）。两扇门 [`ConfigManager::new`] 与 [`ConfigManager::load`]
/// 各自把 `|key| std::env::var(key).ok()` 喂进来；单测走
/// [`ConfigManager::new_with`] / [`ConfigManager::load_with`]，直接喂假表。
///
/// 格式：`AIGX_<SECTION>__<FIELD>`，双下划线分隔 section 与 field，field 用小写。
/// 例如 `AIGX_SERVER__HOST=0.0.0.0` 覆盖 `config.server.host`，
/// `AIGX_SERVER__PORT=9527` 覆盖 `config.server.port`。
/// 仅支持标量覆盖（String / 整数）；非法值（非数字、越界、`n = 0` 这类）静默忽略，
/// 保持文件值或缺省值——不报错也不打日志，与全仓 `AIGX_*` 口径一致。
///
/// 生效时机两条分支都覆盖（#41 之前只有第一条）：配置文件存在时跟在文件值之后，
/// 首次启动时跟在 `AppConfig::default()` 之后，且**覆盖结果会被写进新生成的
/// `config.toml`**。固有代价：之后即使撤掉该环境变量，文件里仍留着当初从 env 取到的
/// 值，要改值得改文件或重设 env 再重启。接受这条代价的理由：管理面任意一次 PUT 保存
/// 本来就会把内存（含 env 值）整体落盘（`api/admin/settings.rs` 各 PUT →
/// `ConfigManager::update`），让首启生成的文件与运行期文件同形，比维持「env 不落盘」
/// 的假象更诚实。
pub(super) fn apply_env_overrides_from(
    mut config: AppConfig,
    var: fn(&str) -> Option<String>,
) -> AppConfig {
    if let Some(v) = var("AIGX_SERVER__HOST") {
        config.server.host = v;
    }
    if let Some(v) = var("AIGX_SERVER__PORT") {
        if let Ok(port) = v.parse() {
            config.server.port = port;
        }
    }
    if let Some(v) = var("AIGX_SERVER__DATA_DIR") {
        config.server.data_dir = v;
    }
    // 管理面独立监听（空串 = 不启用，保持单端口）
    if let Some(v) = var("AIGX_SERVER__ADMIN_BIND") {
        let trimmed = v.trim().to_string();
        config.server.admin_bind = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        };
    }
    if let Some(v) = var("AIGX_CF_BINDING_URL") {
        config.cf_binding_url = v;
    }
    if let Some(v) = var("AIGX_CF_BINDING_KEY") {
        config.cf_binding_key = v;
    }
    // 匿名兜底调用：只认明确的真值（与验证码开关同款宽容解析），默认关。
    if let Some(v) = var("AIGX_CF_BINDING_ALLOW_ANONYMOUS") {
        config.cf_binding_allow_anonymous = matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "true" | "1" | "on" | "yes"
        );
    }
    if let Some(v) = var("AIGX_SERVER_ADDRESS") {
        config.server_address = v;
    }
    if let Some(v) = var("AIGX_USAGE__MAX_REQUEST_BODY_MB") {
        if let Ok(n) = v.parse() {
            if n > 0 {
                config.usage.max_request_body_mb = n;
            }
        }
    }
    // 报表时区偏移（越界与非数字一律忽略，保持配置文件/缺省值）
    if let Some(v) = var("AIGX_REPORT__TIMEZONE_OFFSET") {
        if let Ok(n) = v.parse::<i32>() {
            if report_tz_offset_valid(n) {
                config.report.timezone_offset = n;
            }
        }
    }
    // 机器人校验开关：只认明确的假值（`false`/`0`/`off`/`no`，大小写与空白
    // 容忍），其它字符串一律忽略——**不能**因为环境变量手滑成 `truee` 就
    // 把校验关掉。存在意义：无头 e2e / 容器冒烟里没有人能解 ALTCHA 题，
    // 需要一条不用改配置文件的关闭通道（配置文件路径固定在 `~/.aigx`）。
    if let Some(v) = var("AIGX_SECURITY__CAPTCHA_ENABLED") {
        if matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "false" | "0" | "off" | "no"
        ) {
            config.security.captcha_enabled = false;
            tracing::warn!(
                "[Config] AIGX_SECURITY__CAPTCHA_ENABLED 关闭了登录机器人校验（仅限测试/内网）"
            );
        }
    }
    config
}
