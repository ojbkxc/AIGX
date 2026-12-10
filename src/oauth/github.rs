use anyhow::Result;
use serde::{Deserialize, Serialize};

/// GitHub OAuth configuration
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GithubOauthConfig {
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    #[serde(default)]
    pub redirect_uri: String,
}

impl GithubOauthConfig {
    /// 配置是否就绪。用 `trim()` 判空：手写的 config 里常见只有空格的
    /// "占位值"，旧实现会把它当作已配置 —— 界面显示登录按钮，换 token 必失败。
    ///
    /// 与 Google 口径统一：`redirect_uri` 也必须非空。 authorize URL 会原样
    /// 带上它；留空时 GitHub 必然拒绝，表现为「显示已启用但登录必失败」。
    pub fn ready(&self) -> bool {
        !self.client_id.trim().is_empty()
            && !self.client_secret.trim().is_empty()
            && !self.redirect_uri.trim().is_empty()
    }
}

/// GitHub OAuth access token response
#[derive(Debug, Deserialize)]
struct GithubTokenResponse {
    access_token: String,
    #[serde(default)]
    #[allow(dead_code)] // 反序列化容忍字段：GitHub 返回但当前登录流程不消费
    token_type: String,
}

/// GitHub user info
#[derive(Debug, Deserialize)]
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub struct GithubUserInfo {
    pub id: i64,
    pub login: String,
    pub email: Option<String>,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

/// `GET /user/emails` 的条目（`user:email` scope 已随授权请求申请）。
#[derive(Debug, Clone, Deserialize)]
pub struct GithubEmail {
    pub email: String,
    #[serde(default)]
    pub primary: bool,
    #[serde(default)]
    pub verified: bool,
}

/// 从邮箱列表里选登录用邮箱：`primary && verified` 优先，其次任何 `verified`，
/// 都没有返回 `None`（调用方保持旧行为：伪邮箱兜底）。
///
/// 只接受 verified：未验证邮箱不能作为账号身份（可能被他人抢注）。
pub fn pick_primary_verified_email(emails: &[GithubEmail]) -> Option<String> {
    emails
        .iter()
        .find(|e| e.primary && e.verified)
        .or_else(|| emails.iter().find(|e| e.verified))
        .map(|e| e.email.trim().to_string())
        .filter(|e| !e.is_empty())
}

/// Exchange authorization code for access token
pub async fn exchange_code(
    config: &GithubOauthConfig,
    code: &str,
    http_client: &reqwest::Client,
) -> Result<String> {
    let resp = http_client
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "client_id": config.client_id,
            "client_secret": config.client_secret,
            "code": code,
            "redirect_uri": config.redirect_uri,
        }))
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub token exchange failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!(
            "GitHub token exchange error {status}: {body}"
        ));
    }

    let token: GithubTokenResponse = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to parse GitHub token response: {e}"))?;

    Ok(token.access_token)
}

/// Fetch GitHub user info
pub async fn get_user_info(
    access_token: &str,
    http_client: &reqwest::Client,
) -> Result<GithubUserInfo> {
    let resp = http_client
        .get("https://api.github.com/user")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "AIGX")
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub user info request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!("GitHub user info error {status}: {body}"));
    }

    let info: GithubUserInfo = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to parse GitHub user info: {e}"))?;

    Ok(info)
}

/// 拉取账号邮箱列表（`GET /user/emails`）。
///
/// `/user` 的 `email` 字段对「把邮箱设为私有」的用户为 `null`（审计 P1-2），
/// 此时必须再请求本端点；`user:email` scope 在 authorize 时已申请。
pub async fn get_user_emails(
    access_token: &str,
    http_client: &reqwest::Client,
) -> Result<Vec<GithubEmail>> {
    let resp = http_client
        .get("https://api.github.com/user/emails")
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "AIGX")
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub user emails request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow::anyhow!("GitHub user emails error {status}: {body}"));
    }

    let emails: Vec<GithubEmail> = resp
        .json()
        .await
        .map_err(|e| anyhow::anyhow!("Failed to parse GitHub user emails: {e}"))?;

    Ok(emails)
}

/// 拉取并挑选登录邮箱：primary+verified → 任一 verified → `None`。
pub async fn get_primary_email(
    access_token: &str,
    http_client: &reqwest::Client,
) -> Result<Option<String>> {
    let emails = get_user_emails(access_token, http_client).await?;
    Ok(pick_primary_verified_email(&emails))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(id: &str, secret: &str) -> GithubOauthConfig {
        GithubOauthConfig {
            client_id: id.to_string(),
            client_secret: secret.to_string(),
            redirect_uri: "https://gw.example/api/auth/oauth/github/callback".to_string(),
        }
    }

    #[test]
    fn ready_requires_all_three_fields() {
        assert!(!GithubOauthConfig::default().ready());
        assert!(!cfg("id", "").ready());
        assert!(!cfg("", "secret").ready());
        // P1-3：只填 id+secret、redirect_uri 留空 → 未就绪（否则平台必拒）
        let mut no_redirect = cfg("id", "secret");
        no_redirect.redirect_uri = String::new();
        assert!(!no_redirect.ready());
        no_redirect.redirect_uri = "   ".to_string();
        assert!(!no_redirect.ready());
        assert!(cfg("id", "secret").ready());
    }

    /// 手写配置里常见的「只有空格」占位值不能被当成已配置，否则界面显示
    /// 登录按钮但换 token 必失败。
    #[test]
    fn ready_rejects_whitespace_only_placeholders() {
        assert!(!cfg("   ", "secret").ready());
        assert!(!cfg("id", "\t\n").ready());
        assert!(cfg(" id ", "\tsecret ").ready());
    }

    #[test]
    fn token_response_tolerates_missing_token_type() {
        let r: GithubTokenResponse = serde_json::from_str(r#"{"access_token":"t"}"#).unwrap();
        assert_eq!(r.access_token, "t");
        assert!(r.token_type.is_empty());
        // access_token 缺失必须报错，而不是静默拿到空串
        assert!(serde_json::from_str::<GithubTokenResponse>(r#"{"token_type":"bearer"}"#).is_err());
    }

    #[test]
    fn user_info_requires_id_and_login() {
        let ok: GithubUserInfo = serde_json::from_str(r#"{"id":1,"login":"octocat"}"#).unwrap();
        assert_eq!(ok.id, 1);
        assert_eq!(ok.login, "octocat");
        assert!(ok.email.is_none());
        // 缺 login / id 都要失败（否则会把空用户名写进用户表）
        assert!(serde_json::from_str::<GithubUserInfo>(r#"{"id":1}"#).is_err());
        assert!(serde_json::from_str::<GithubUserInfo>(r#"{"login":"x"}"#).is_err());
    }

    fn email(addr: &str, primary: bool, verified: bool) -> GithubEmail {
        GithubEmail {
            email: addr.to_string(),
            primary,
            verified,
        }
    }

    /// P1-2：primary+verified 优先；其次任一 verified；未验证一律不要。
    #[test]
    fn pick_email_prefers_primary_verified() {
        let list = vec![
            email("secondary@example.com", false, true),
            email("primary@example.com", true, true),
        ];
        assert_eq!(
            pick_primary_verified_email(&list).as_deref(),
            Some("primary@example.com")
        );
    }

    #[test]
    fn pick_email_falls_back_to_any_verified() {
        // primary 未验证 → 不能选它；退而求其次选 verified 的非 primary
        let list = vec![
            email("unverified-primary@example.com", true, false),
            email("verified@example.com", false, true),
        ];
        assert_eq!(
            pick_primary_verified_email(&list).as_deref(),
            Some("verified@example.com")
        );
    }

    #[test]
    fn pick_email_returns_none_without_verified() {
        let list = vec![
            email("a@example.com", true, false),
            email("b@example.com", false, false),
        ];
        assert_eq!(pick_primary_verified_email(&list), None);
        assert_eq!(pick_primary_verified_email(&[]), None);
        // 空白地址不算邮箱
        let blank = vec![email("   ", true, true)];
        assert_eq!(pick_primary_verified_email(&blank), None);
    }

    /// `/user/emails` 响应是数组；字段缺省按 false（conservative：不给未声明==已验证）。
    #[test]
    fn email_list_parses_defaults_as_unverified() {
        let list: Vec<GithubEmail> = serde_json::from_str(
            r#"[{"email":"a@b.c"},{"email":"p@b.c","primary":true,"verified":true}]"#,
        )
        .unwrap();
        assert_eq!(list.len(), 2);
        assert!(!list[0].verified && !list[0].primary);
        assert_eq!(pick_primary_verified_email(&list).as_deref(), Some("p@b.c"));
    }
}
