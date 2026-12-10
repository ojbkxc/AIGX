//! Google OAuth 模块 — 参照 `github.rs` 模式实现。
//!
//! 提供：
//! - 授权 URL 构造（`build_authorize_url`）
//! - 授权码换取 access token（`exchange_code`）
//! - 拉取用户信息（`get_user_info`）
//!
//! 参照 burncloud `crates/server/src/api/auth.rs::oauth_google`，
//! 在 AIGX 中以单 crate + axum 0.7 方式实现等价能力。

use anyhow::Result;
use serde::{Deserialize, Serialize};

/// Google 默认请求的权限范围。
pub const DEFAULT_SCOPE: &str = "openid email profile";

/// Google OAuth 配置（参照 `GithubOauthConfig` 结构）
///
/// **不能 derive `Default`**：字段上的 `#[serde(default = "default_scope")]`
/// 只在「TOML 缺这个键」时生效，`Default::default()` 会得到空串。而
/// `AppConfig.google_oauth` 是 `#[serde(default)]`，首启写盘 / 序列化会把
/// 空 scope 明明白白落进 config.toml —— 之后补了 id/secret 也发不出有效
/// 授权请求（Google 要求 scope 非空）。手写 Default 保证内存默认值同样是
/// `openid email profile`，双保险见 [`GoogleOauthConfig::effective_scope`]。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleOauthConfig {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    #[serde(default)]
    pub redirect_uri: String,
    /// 请求的权限范围，默认 `openid email profile`
    #[serde(default = "default_scope")]
    pub scope: String,
}

fn default_scope() -> String {
    DEFAULT_SCOPE.to_string()
}

impl Default for GoogleOauthConfig {
    fn default() -> Self {
        Self {
            client_id: String::new(),
            client_secret: String::new(),
            redirect_uri: String::new(),
            scope: default_scope(),
        }
    }
}

impl GoogleOauthConfig {
    /// 配置是否就绪（client_id / client_secret / redirect_uri 均非空）。
    /// 用 `trim()` 判空：只有空格的占位值不应被当作已配置。
    pub fn ready(&self) -> bool {
        !self.client_id.trim().is_empty()
            && !self.client_secret.trim().is_empty()
            && !self.redirect_uri.trim().is_empty()
    }

    /// 运行时真正生效的 scope：显式空串（历史版本落盘的 `scope = ""`）
    /// 回落到 [`DEFAULT_SCOPE`]，非空值 trim 后使用。
    pub fn effective_scope(&self) -> String {
        let scope = self.scope.trim();
        if scope.is_empty() {
            DEFAULT_SCOPE.to_string()
        } else {
            scope.to_string()
        }
    }
}

/// 构造 Google OAuth 授权页跳转 URL。
///
/// 参照 Google Identity Platform OAuth 2.0 端点：
/// `https://accounts.google.com/o/oauth2/v2/auth`
///
/// 所有参数值都经 [`crate::oauth::build_query`] 严格百分号编码；scope 为空
/// 时回落默认值（见 [`GoogleOauthConfig::effective_scope`]）。
pub fn build_authorize_url(config: &GoogleOauthConfig, state: &str) -> String {
    let query = crate::oauth::build_query(&[
        ("client_id", config.client_id.trim()),
        ("redirect_uri", config.redirect_uri.trim()),
        ("response_type", "code"),
        ("scope", &config.effective_scope()),
        ("state", state),
    ]);
    format!("https://accounts.google.com/o/oauth2/v2/auth?{query}")
}

/// Google access token 响应（application/json）
#[derive(Debug, Deserialize)]
struct GoogleTokenResponse {
    access_token: String,
    #[serde(default)]
    #[allow(dead_code)]
    token_type: String,
    #[serde(default)]
    #[allow(dead_code)]
    expires_in: i64,
    #[serde(default)]
    #[allow(dead_code)]
    refresh_token: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    id_token: Option<String>,
}

/// Google 用户信息（OpenID Connect userinfo 端点）
#[derive(Debug, Deserialize)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub struct GoogleUserInfo {
    /// Google 用户唯一 ID（sub）
    pub sub: String,
    /// 邮箱（已启用 email scope 时返回）
    pub email: Option<String>,
    /// 邮箱是否已验证
    #[serde(default)]
    pub email_verified: Option<bool>,
    /// 显示名
    pub name: Option<String>,
    /// 头像 URL
    pub picture: Option<String>,
}

/// 用授权码换取 access token。
///
/// 端点：`https://oauth2.googleapis.com/token`
pub async fn exchange_code(
    config: &GoogleOauthConfig,
    code: &str,
    http_client: &reqwest::Client,
) -> Result<String> {
    let resp = http_client
        .post("https://oauth2.googleapis.com/token")
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "client_id": config.client_id,
            "client_secret": config.client_secret,
            "code": code,
            "redirect_uri": config.redirect_uri,
            "grant_type": "authorization_code",
        }))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("Google token exchange failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!(
            "Google token exchange error {status}: {body}"
        ));
    }

    let token: GoogleTokenResponse = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to parse Google token response: {e}"))?;

    Ok(token.access_token)
}

/// 拉取 Google 用户信息。
///
/// 端点：`https://openidconnect.googleapis.com/v1/userinfo`
pub async fn get_user_info(
    access_token: &str,
    http_client: &reqwest::Client,
) -> Result<GoogleUserInfo> {
    let resp = http_client
        .get("https://openidconnect.googleapis.com/v1/userinfo")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("Google user info request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!("Google user info error {status}: {body}"));
    }

    let info: GoogleUserInfo = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to parse Google user info: {e}"))?;

    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(id: &str, secret: &str, redirect: &str) -> GoogleOauthConfig {
        GoogleOauthConfig {
            client_id: id.to_string(),
            client_secret: secret.to_string(),
            redirect_uri: redirect.to_string(),
            ..Default::default()
        }
    }

    /// 审计 P0-2：`Default::default()` 必须带默认 scope，不能是空串。
    #[test]
    fn default_config_has_default_scope() {
        assert_eq!(GoogleOauthConfig::default().scope, DEFAULT_SCOPE);
    }

    /// 显式空串（历史版本落盘的 `scope = ""`）在运行时回落到默认值。
    #[test]
    fn effective_scope_falls_back_on_blank() {
        let mut c = cfg("id", "secret", "https://x/cb");
        c.scope = String::new();
        assert_eq!(c.effective_scope(), DEFAULT_SCOPE);
        c.scope = "   ".to_string();
        assert_eq!(c.effective_scope(), DEFAULT_SCOPE);
        c.scope = " openid ".to_string();
        assert_eq!(c.effective_scope(), "openid");
    }

    /// TOML 缺 scope 键 → serde 默认值；显式空串保留在字段里（由 effective 兜底）。
    #[test]
    fn serde_default_only_applies_to_missing_key() {
        let missing: GoogleOauthConfig = toml::from_str("client_id = \"i\"").unwrap();
        assert_eq!(missing.scope, DEFAULT_SCOPE);
        let empty: GoogleOauthConfig = toml::from_str("scope = \"\"").unwrap();
        assert_eq!(empty.scope, "");
        assert_eq!(empty.effective_scope(), DEFAULT_SCOPE);
    }

    #[test]
    fn ready_requires_all_three_fields() {
        assert!(!GoogleOauthConfig::default().ready());
        assert!(!cfg("id", "secret", "").ready());
        assert!(!cfg("id", "", "https://x/cb").ready());
        assert!(cfg("id", "secret", "https://x/cb").ready());
    }

    #[test]
    fn ready_rejects_whitespace_only_placeholders() {
        assert!(!cfg(" ", "secret", "https://x/cb").ready());
        assert!(!cfg("id", "secret", "  \t").ready());
    }

    /// 授权 URL：scope 空串回落默认值，且所有参数值严格百分号编码。
    #[test]
    fn authorize_url_encodes_params_and_falls_back_scope() {
        let mut c = cfg(
            "client id",
            "secret",
            " https://gw.example/api/auth/google/callback?x=1&y=2 ",
        );
        c.scope = String::new();
        let url = build_authorize_url(&c, "st/ate");
        assert!(
            url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"),
            "端点不变"
        );
        assert!(
            url.contains("scope=openid%20email%20profile"),
            "空 scope 必须回落且空格编码为 %20：{url}"
        );
        assert!(
            url.contains("redirect_uri=https%3A%2F%2Fgw.example%2Fapi%2Fauth%2Fgoogle%2Fcallback%3Fx%3D1%26y%3D2"),
            "redirect_uri 必须整体编码（含 query 分隔符）：{url}"
        );
        assert!(url.contains("client_id=client%20id"), "{url}");
        assert!(url.contains("state=st%2Fate"), "{url}");
        assert!(!url.contains(' '), "URL 里不允许出现裸空格：{url}");
        assert_eq!(
            url.matches('?').count(),
            1,
            "redirect_uri 里的 ? 必须被编码，不能多出 query 分隔符"
        );
    }

    #[test]
    fn token_response_tolerates_missing_optional_fields() {
        let r: GoogleTokenResponse = serde_json::from_str(r#"{"access_token":"t"}"#).unwrap();
        assert_eq!(r.access_token, "t");
        assert_eq!(r.expires_in, 0);
        assert!(r.refresh_token.is_none());
        assert!(serde_json::from_str::<GoogleTokenResponse>(r#"{"token_type":"bearer"}"#).is_err());
    }

    #[test]
    fn user_info_requires_sub() {
        // Google 的稳定用户标识是 sub；缺了它就无法区分用户
        assert!(serde_json::from_str::<GoogleUserInfo>(r#"{"email":"a@b.c"}"#).is_err());
        let ok: GoogleUserInfo = serde_json::from_str(r#"{"sub":"123"}"#).unwrap();
        assert_eq!(ok.sub, "123");
        assert!(ok.email.is_none());
    }
}
