//! Google Vertex AI 服务账号鉴权。
//!
//! 参照 new-api `relay/channel/vertex/service_account.go`：
//! - 服务账号 JSON（`client_email` + `private_key` + `project_id`）→
//!   RS256 签名的 JWT（`aud=https://www.googleapis.com/oauth2/v4/token`，
//!   `scope=cloud-platform`，有效期 35 分钟）→ 换取 OAuth access token；
//! - access token 按「服务账号身份」进程级缓存，过期前 5 分钟刷新；
//!   同一身份的并发请求用 per-identity 异步锁串行化，避免同时打 token 端点；
//! - Vertex 端点：`https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:{action}`；
//!   `global` 用 `aiplatform.googleapis.com`，`us`/`eu` 多区域用
//!   `aiplatform.{us|eu}.rep.googleapis.com`（与 new-api 的 `url_builder.go` 同口径）。
//!
//! 凭证是资金敏感信息：本模块不派生 `Debug`（避免整份 JSON 进日志），
//! 缓存键只用 `client_email + private_key_id`（无 private_key 内容）。

use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

/// Google OAuth token 端点（new-api 同款）。
pub const GOOGLE_TOKEN_ENDPOINT: &str = "https://www.googleapis.com/oauth2/v4/token";
/// JWT 有效期（秒）：35 分钟（new-api 同款，留足换 token 的余量）。
const JWT_LIFETIME_SECS: i64 = 35 * 60;
/// access token 提前刷新余量。
const REFRESH_MARGIN: Duration = Duration::from_secs(5 * 60);

/// 服务账号 JSON 中本模块关心的字段。
///
/// 其余字段（type/private_key_id/token_uri…）忽略；`project_id` 可缺省，
/// 由渠道的 Project ID 覆盖（Express/自定义项目场景）。
#[derive(Clone, Deserialize)]
pub struct VertexCredentials {
    #[serde(default)]
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    #[serde(default)]
    pub private_key_id: String,
}

/// 从渠道 api_key 里的服务账号 JSON 解析凭证。
///
/// 支持 PEM 里带字面量 `\n`（Google 下载的 JSON 常见形态）——serde 解析后
/// 会还原成真实换行，`sign_jwt` 再做一次防御性清洗。
pub fn parse_service_account(raw: &str) -> Result<VertexCredentials, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("服务账号 JSON 不能为空".to_string());
    }
    let creds: VertexCredentials =
        serde_json::from_str(trimmed).map_err(|e| format!("服务账号 JSON 解析失败：{e}"))?;
    if creds.client_email.trim().is_empty() {
        return Err("服务账号 JSON 缺少 client_email".to_string());
    }
    if creds.private_key.trim().is_empty() {
        return Err("服务账号 JSON 缺少 private_key".to_string());
    }
    Ok(creds)
}

/// 缓存身份：client_email + private_key_id（无 private_key_id 时用私钥摘要）。
fn identity_of(creds: &VertexCredentials) -> String {
    if !creds.private_key_id.trim().is_empty() {
        return format!("{}|{}", creds.client_email, creds.private_key_id);
    }
    let digest = Sha256::digest(creds.private_key.as_bytes());
    format!("{}|{:x}", creds.client_email, digest)
}

struct CachedToken {
    identity: String,
    token: String,
    expires_at: Instant,
}

fn cache() -> &'static DashMap<String, CachedToken> {
    static CACHE: OnceLock<DashMap<String, CachedToken>> = OnceLock::new();
    CACHE.get_or_init(DashMap::new)
}

fn locks() -> &'static DashMap<String, Arc<tokio::sync::Mutex<()>>> {
    static LOCKS: OnceLock<DashMap<String, Arc<tokio::sync::Mutex<()>>>> = OnceLock::new();
    LOCKS.get_or_init(DashMap::new)
}

fn load_cached(key: &str, identity: &str) -> Option<String> {
    let entry = cache().get(key)?;
    if entry.identity != identity || !Instant::now().lt(&entry.expires_at) {
        return None;
    }
    Some(entry.token.clone())
}

/// 获取 access token（优先命中进程级缓存）。
///
/// 网络/Google 返回错误 → `Err(String)`；调用方按可重试的上游传输错误处理。
pub async fn access_token(
    creds: &VertexCredentials,
    client: &reqwest::Client,
) -> Result<String, String> {
    let identity = identity_of(creds);
    if let Some(token) = load_cached(&identity, &identity) {
        return Ok(token);
    }
    // 同一身份并发请求只打一次 token 端点（singleflight 的异步锁版）。
    let lock = locks()
        .entry(identity.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let _guard = lock.lock().await;
    if let Some(token) = load_cached(&identity, &identity) {
        return Ok(token);
    }
    let (token, lifetime) = fetch_access_token(creds, client).await?;
    if lifetime > REFRESH_MARGIN {
        cache().insert(
            identity.clone(),
            CachedToken {
                identity,
                token: token.clone(),
                expires_at: Instant::now() + (lifetime - REFRESH_MARGIN),
            },
        );
    }
    Ok(token)
}

/// 清空 token 缓存（测试用）。
#[cfg(test)]
pub(crate) fn clear_cache() {
    cache().clear();
}

/// 签服务账号 JWT 并换取 access token，返回 `(token, 有效期)`。
async fn fetch_access_token(
    creds: &VertexCredentials,
    client: &reqwest::Client,
) -> Result<(String, Duration), String> {
    let jwt = sign_jwt(creds, chrono::Utc::now().timestamp())?;
    let resp = client
        .post(GOOGLE_TOKEN_ENDPOINT)
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", jwt.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("请求 Google OAuth token 失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = body.chars().take(300).collect();
        return Err(format!(
            "Google OAuth 返回 HTTP {}：{snippet}",
            status.as_u16()
        ));
    }
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Google OAuth 响应不是 JSON：{e}"))?;
    let token = json
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            format!(
                "Google OAuth 响应缺少 access_token：{}",
                body.chars().take(300).collect::<String>()
            )
        })?
        .to_string();
    let lifetime = json
        .get("expires_in")
        .and_then(|v| v.as_f64())
        .filter(|s| *s > 0.0)
        .map(Duration::from_secs_f64)
        .unwrap_or(Duration::from_secs(3600));
    Ok((token, lifetime))
}

/// 生成 RS256 JWT（纯函数，`now` 便于测试）。
fn sign_jwt(creds: &VertexCredentials, now: i64) -> Result<String, String> {
    let der = decode_pkcs8_pem(&creds.private_key)?;
    let key = ring::signature::RsaKeyPair::from_pkcs8(&der)
        .map_err(|e| format!("服务账号 private_key 不是有效的 PKCS#8 RSA 私钥：{e}"))?;

    let mut header = json!({"alg": "RS256", "typ": "JWT"});
    if !creds.private_key_id.trim().is_empty() {
        header["kid"] = json!(creds.private_key_id);
    }
    let claims = json!({
        "iss": creds.client_email,
        "scope": "https://www.googleapis.com/auth/cloud-platform",
        "aud": GOOGLE_TOKEN_ENDPOINT,
        "iat": now,
        "exp": now + JWT_LIFETIME_SECS,
    });
    let header_b64 = URL_SAFE_NO_PAD.encode(header.to_string().as_bytes());
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{claims_b64}");

    let rng = ring::rand::SystemRandom::new();
    let mut signature = vec![0u8; key.public().modulus_len()];
    key.sign(
        &ring::signature::RSA_PKCS1_SHA256,
        &rng,
        signing_input.as_bytes(),
        &mut signature,
    )
    .map_err(|e| format!("JWT 签名失败：{e}"))?;
    Ok(format!(
        "{signing_input}.{}",
        URL_SAFE_NO_PAD.encode(signature)
    ))
}

/// 解 PEM（PKCS#8）→ DER。容忍 Google JSON 里的字面量 `\n` 与 CRLF。
fn decode_pkcs8_pem(pem: &str) -> Result<Vec<u8>, String> {
    let body = pem
        .replace("\\n", "\n")
        .replace("-----BEGIN PRIVATE KEY-----", "")
        .replace("-----END PRIVATE KEY-----", "");
    let cleaned: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return Err("服务账号 private_key 为空".to_string());
    }
    STANDARD
        .decode(cleaned)
        .map_err(|e| format!("服务账号 private_key base64 解码失败：{e}"))
}

/// Vertex API 基址（不含 `/publishers/...`）。
///
/// `base_url` 非空时作为自定义端点（私有网关/测试端点）；否则按 location
/// 选 Google 官方 host。`project` 为空时省略 projects/locations 段
/// （Express 形态，本渠道正常路径要求 project 非空）。
pub fn api_base(base_url: &str, project: &str, location: &str) -> String {
    let location = normalize_location(location);
    let mut base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        let host = match location.as_str() {
            "global" => "aiplatform.googleapis.com".to_string(),
            "us" | "eu" => format!("aiplatform.{location}.rep.googleapis.com"),
            other => format!("{other}-aiplatform.googleapis.com"),
        };
        base = format!("https://{host}/v1");
    } else if !base.ends_with("/v1") && !base.ends_with("/v1beta1") {
        base.push_str("/v1");
    }
    if project.trim().is_empty() {
        return base;
    }
    format!("{base}/projects/{}/locations/{location}", project.trim())
}

/// 发布者模型 URL：`{base}/publishers/{publisher}/models/{model}:{action}`。
pub fn publisher_model_url(
    base_url: &str,
    project: &str,
    location: &str,
    publisher: &str,
    model: &str,
    action: &str,
) -> String {
    // 容错：模型名可能带 `publishers/google/models/` 或 `models/` 前缀
    let model = model
        .strip_prefix("publishers/google/models/")
        .or_else(|| model.strip_prefix("publishers/anthropic/models/"))
        .or_else(|| model.strip_prefix("models/"))
        .unwrap_or(model);
    format!(
        "{}/publishers/{publisher}/models/{model}:{action}",
        api_base(base_url, project, location)
    )
}

fn normalize_location(location: &str) -> String {
    let trimmed = location.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        "global".to_string()
    } else {
        trimmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 测试专用假密钥（openssl genpkey 生成，非任何真实账号）。
    const TEST_PRIVATE_KEY: &str = "-----BEGIN PRIVATE KEY-----\n\
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDxYuybr83qX+Pw\n\
5Qy1MlskARRYmQPWnf7ovveYtyaeTgPCjWWGUDhqqO+8t+5RhNxjjDEA6+8YHVrO\n\
JvY6HrM8nyPq0byEXMoHcOGob3EAFQZ4gHdysTk/7taktJlKaoLZX4n19FzRIwEU\n\
N0GJ7x2Njp0zRso+HNoR+egwr8rZVv42rIT0VtUTBOstOgJuu1n+TzfkG5J6Yraq\n\
5yaV7yDvkdp7ZLsOFYE2Fo/ci7ajbJjNMjnnLgMBXoryd6sY6QQ5l2VNvRChzTOk\n\
3Qx5xQ0iiQWL68xsGo6Ob+spbJgHm4Mq21d51to5WVLHzWltaGV+0SjNAwSXKuvh\n\
WVjzeJVBAgMBAAECggEARMMGXc813FcWiq/k79T5a4c3MYndMwzs6YZE5+b8hEn6\n\
/jfjPOCrQY8ARAUtSWGMmnr8FqQfBwKNtH4a1DGco18+Dw1SI25/SqFYVu/wA7L5\n\
leganrxnb5Ps5xxfMnim758soLjMm/LZwtV+wPkxtPp0Q4Ad6pWzdT14bC4XndOB\n\
lBOJu73KvJfE1EwionOSfUsrfVWyEq7V08AyinUO12Ki5Nw4BWAWPMhhkWIPQPIT\n\
wB4GLyxEeTZsr1bzbjkQSZdmkNwvso8VQg7qW/mBSlBPJ+jb8nfdvf80veilyeu1\n\
WNu4zUk5KmwTty+Zn7ALxF2RJ9TTLwhDrYVrE4fFxQKBgQD55ygoD3NMwbvseUnp\n\
MBOkJB3DIB5d8l26tuS0rJCMcE1wtXYUGCcFD2ssy9m5jVeoS8OvP232yBst4TQ/\n\
bqQE8BoJafMn2fkkuVW7jZQkPbFXvmoMZ9DYpfyM1ShamUnVgQNCVXize87yanyO\n\
1PJajaC1X25V9ITCPGyjGBuzswKBgQD3RpMpTbbWL5mh/cRQt799IBA7yG3uP8vu\n\
0ntixxRune+K0Ewh5kGyupebz6JcfAs/tOz0JLTnfq11iK1sAWt7PV8+dYP+teGw\n\
6x1k/FGjVSBj5xgjRw6XwYV4/6CSI7A8kW9Lt84UsxMTPczN71Wzx4agk/1uqwx5\n\
5KVJgDepOwKBgQD0pvkJPxcB7iisOZHCWO7hovoALVGNZ9mbEbKVrttUoh0uWnhe\n\
88Y/jfi+wlNE9Lr8aDALQW3GS+FP6UndT9QDgYv7613BhgQDj+3+z3xYfo0/+YqY\n\
2on7j4TP217GU4uVGdi2+DZSgML5UIbgzlj1jfHnnqXGQLw37C/u+4sjQQKBgCj+\n\
kU0qriIqOA0sFgzPubZTx30xyE/UUcnhKUWB/bgtBNZ9m/GOy9uGpbXWIXO1uOOx\n\
6gq7vyYV0UoIA8BBKAGBdjXTo7NpkeYTxIbGcf5jEYCeglju4dN06NzbfFJeCkyw\n\
S8RAz7CM05/AAiEuCYZJkN80SbK8NtBKgMCDujabAoGBANGo2eXbLZwxOS69f74K\n\
KQeaaqTxkwGhpLmkaP+SlqWLCKzGl/oEaiktSJcR2G4FWyuu8CIzuUn2f0jl74mZ\n\
o7705LqKVRItmIADM7iS6I7NS4FYMQrMA7bJCqA7mTuC3u+vhVdECXa/ulddgRJ2\n\
zPtrLwEzjEWDGmQfZ/K0jmnM\n\
-----END PRIVATE KEY-----\n";

    fn creds() -> VertexCredentials {
        VertexCredentials {
            project_id: "demo-project".into(),
            client_email: "svc@demo-project.iam.gserviceaccount.com".into(),
            private_key: TEST_PRIVATE_KEY.into(),
            private_key_id: "key-id-1".into(),
        }
    }

    #[test]
    fn parse_service_account_requires_core_fields() {
        assert!(parse_service_account("").is_err());
        assert!(parse_service_account("{}").is_err());
        let raw = r#"{"client_email":"a@b.c","private_key":"-----BEGIN PRIVATE KEY-----\nxx\n-----END PRIVATE KEY-----\n","project_id":"p"}"#;
        let c = parse_service_account(raw).unwrap();
        assert_eq!(c.project_id, "p");
        assert_eq!(c.client_email, "a@b.c");
    }

    #[test]
    fn api_base_matches_new_api_host_rules() {
        assert_eq!(
            api_base("", "p1", ""),
            "https://aiplatform.googleapis.com/v1/projects/p1/locations/global"
        );
        assert_eq!(
            api_base("", "p1", "us-central1"),
            "https://us-central1-aiplatform.googleapis.com/v1/projects/p1/locations/us-central1"
        );
        assert_eq!(
            api_base("", "p1", "us"),
            "https://aiplatform.us.rep.googleapis.com/v1/projects/p1/locations/us"
        );
        assert_eq!(
            api_base("https://proxy.example.com", "p1", "europe-west4"),
            "https://proxy.example.com/v1/projects/p1/locations/europe-west4"
        );
    }

    #[test]
    fn publisher_url_shapes_generate_and_stream() {
        let u = publisher_model_url(
            "",
            "p",
            "global",
            "google",
            "gemini-2.5-flash",
            "generateContent",
        );
        assert_eq!(
            u,
            "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-2.5-flash:generateContent"
        );
        let s = publisher_model_url(
            "",
            "p",
            "global",
            "google",
            "gemini-2.5-flash",
            "streamGenerateContent?alt=sse",
        );
        assert!(s.ends_with(":streamGenerateContent?alt=sse"));
    }

    #[test]
    fn identity_prefers_private_key_id_then_digest() {
        let mut c = creds();
        assert_eq!(
            identity_of(&c),
            "svc@demo-project.iam.gserviceaccount.com|key-id-1"
        );
        c.private_key_id.clear();
        assert!(identity_of(&c).starts_with("svc@demo-project.iam.gserviceaccount.com|"));
        assert_ne!(identity_of(&c), identity_of(&creds()));
    }

    #[test]
    fn cache_respects_identity_and_expiry() {
        clear_cache();
        let key = "svc@example.com|kid";
        cache().insert(
            key.to_string(),
            CachedToken {
                identity: key.to_string(),
                token: "tok".into(),
                expires_at: Instant::now() + Duration::from_secs(60),
            },
        );
        assert_eq!(load_cached(key, key).as_deref(), Some("tok"));
        assert_eq!(load_cached(key, "other-identity"), None);
        cache().insert(
            key.to_string(),
            CachedToken {
                identity: key.to_string(),
                token: "expired".into(),
                expires_at: Instant::now() - Duration::from_secs(1),
            },
        );
        assert_eq!(load_cached(key, key), None);
        clear_cache();
    }

    #[test]
    fn jwt_is_rs256_with_expected_claims_and_verifies() {
        let c = creds();
        let jwt = sign_jwt(&c, 1_700_000_000).unwrap();
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);

        let header: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
        assert_eq!(header["alg"], "RS256");
        assert_eq!(header["kid"], "key-id-1");

        let claims: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["iss"], c.client_email);
        assert_eq!(claims["aud"], GOOGLE_TOKEN_ENDPOINT);
        assert_eq!(
            claims["scope"],
            "https://www.googleapis.com/auth/cloud-platform"
        );
        assert_eq!(
            claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(),
            JWT_LIFETIME_SECS
        );

        let der = decode_pkcs8_pem(&c.private_key).unwrap();
        let key = ring::signature::RsaKeyPair::from_pkcs8(&der).unwrap();
        let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::RSA_PKCS1_2048_8192_SHA256,
            key.public().as_ref(),
        )
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .unwrap();
    }
}
