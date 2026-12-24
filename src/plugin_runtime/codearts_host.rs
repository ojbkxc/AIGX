//! CodeArts-specific host capabilities:
//! - `codearts.session.open` / `codearts.session.close`: bounded heartbeat
//!   session for `http.codearts-session.v1` (HMAC-SHA256 signed heartbeats to
//!   the CodeArts snap gateway, three concurrent sessions per identity).
//! - `codearts.login.start|poll|callback|cancel`: loopback OAuth (PKCE + DPoP)
//!   login flow for `login.codearts.v1`.
//!
//! Errors are fixed strings/codes and never echo URLs, codes, tokens or
//! signing material.

#![allow(clippy::collapsible_if)]
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use hmac::{Hmac, Mac};
use p256::ecdsa::signature::hazmat::PrehashSigner;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

const ORIGIN: &str = "https://snap-access.cn-north-4.myhuaweicloud.com";
const HEARTBEAT: &str = "/snap-manager/v1/chat-session/heartbeat";
const TOKEN: &str = "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens";
const IDENTITY: &str = "https://sts.cn-north-4.myhuaweicloud.com/v5/caller-identity";
const BASE: &str = "https://snap-access.cn-north-4.myhuaweicloud.com";

pub fn session_unavailable() -> super::host::HostFailure {
    super::host::HostFailure::new(
        "codearts_session_unavailable",
        "CodeArts session preparation or heartbeat was not confirmed",
    )
}

fn login_unavailable() -> super::host::HostFailure {
    super::host::HostFailure::new(
        "codearts_login_unavailable",
        "CodeArts login flow is unavailable or expired; no old code or public credential is reused",
    )
}

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str, super::host::HostFailure> {
    value[key]
        .as_str()
        .filter(|text| {
            !text.is_empty() && text.len() <= 8192 && !text.chars().any(char::is_control)
        })
        .ok_or_else(session_unavailable)
}

fn client() -> Result<reqwest::Client, super::host::HostFailure> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(cached) = CLIENT.get() {
        return Ok(cached.clone());
    }
    let built = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .no_proxy()
        .build()
        .map_err(|_| session_unavailable())?;
    Ok(CLIENT.get_or_init(|| built).clone())
}

fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

// ---------------------------------------------------------------------------
// Session heartbeat registry
// ---------------------------------------------------------------------------

struct SessionEntry {
    id: String,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    done: Option<tokio::sync::oneshot::Receiver<()>>,
}

#[derive(Default)]
pub struct CodeArtsSessions {
    sessions: Mutex<HashMap<String, SessionEntry>>,
    slots: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl CodeArtsSessions {
    pub fn new() -> Self {
        Self::default()
    }

    fn slot(&self, identity: &str) -> Result<Arc<Semaphore>, super::host::HostFailure> {
        let mut slots = self.slots.lock().map_err(|_| session_unavailable())?;
        slots.retain(|_, value| Arc::strong_count(value) > 1);
        if let Some(existing) = slots.get(identity).cloned() {
            return Ok(existing);
        }
        if slots.len() >= 256 {
            return Err(session_unavailable());
        }
        let value = Arc::new(Semaphore::new(3));
        slots.insert(identity.to_string(), value.clone());
        Ok(value)
    }

    /// Open one heartbeat session for the invocation. `account` is the
    /// normalized account record returned by the server-side resolver.
    pub async fn open(
        &self,
        account: &Value,
        invocation: &str,
    ) -> Result<Value, super::host::HostFailure> {
        if account["provider"].as_str() != Some("codearts") || account["public"]["enabled"] == false
        {
            return Err(session_unavailable());
        }
        let secret = &account["secret"];
        let access = required(secret, "access_key_id")?.to_string();
        let secret_key = required(secret, "secret_access_key")?.to_string();
        let security = required(secret, "security_token")?.to_string();
        let component = |name: &str| -> Option<String> {
            secret
                .get(name)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 1024)
                .map(str::to_string)
        };
        let domain = component("domain_id");
        let user = component("user_id");
        let identity = match (domain, user) {
            (Some(domain), Some(user)) => format!("{domain}:{user}"),
            _ => format!("account:{}", account["id"].as_str().unwrap_or(invocation)),
        };
        let slot = self.slot(&identity)?;
        let permit = slot.try_acquire_owned().map_err(|_| {
            super::host::HostFailure::new(
                "codearts_concurrency_limited",
                "CodeArts account already has three concurrent conversations",
            )
        })?;
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random).map_err(|_| session_unavailable())?;
        let id = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let user_agent = account["public"]["userAgent"]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let heartbeat = Heartbeat {
            access,
            secret_key,
            security,
            agent: user_agent,
            id: id.clone(),
        };
        {
            let sessions = self.sessions.lock().map_err(|_| session_unavailable())?;
            if sessions.contains_key(invocation) {
                return Err(session_unavailable());
            }
        }
        heartbeat.send("busy").await?;
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let heartbeat = Arc::new(heartbeat);
        tokio::spawn(async move {
            let _permit = permit;
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = tokio::time::sleep(Duration::from_secs(30)) => {
                        if heartbeat.send("busy").await.is_err() { break; }
                    }
                }
            }
            let _ = heartbeat.send("idle").await;
            let _ = done_tx.send(());
        });
        let mut sessions = self.sessions.lock().map_err(|_| session_unavailable())?;
        sessions.insert(
            invocation.to_string(),
            SessionEntry {
                id: id.clone(),
                stop: Some(stop_tx),
                done: Some(done_rx),
            },
        );
        Ok(json!({ "id": id }))
    }

    pub async fn close(&self, invocation: &str) -> Result<Value, super::host::HostFailure> {
        let entry = {
            let mut sessions = self.sessions.lock().map_err(|_| session_unavailable())?;
            sessions.remove(invocation)
        };
        if let Some(mut entry) = entry {
            if let Some(stop) = entry.stop.take() {
                let _ = stop.send(());
            }
            if let Some(done) = entry.done.take() {
                let _ = tokio::time::timeout(Duration::from_secs(5), done).await;
            }
        }
        Ok(Value::Null)
    }

    pub fn session_id(&self, invocation: &str) -> Option<String> {
        let sessions = self.sessions.lock().ok()?;
        sessions.get(invocation).map(|entry| entry.id.clone())
    }

    pub fn is_open(&self, invocation: &str) -> bool {
        self.session_id(invocation).is_some()
    }
}

struct Heartbeat {
    access: String,
    secret_key: String,
    security: String,
    agent: Option<String>,
    id: String,
}

impl Heartbeat {
    async fn send(&self, status: &str) -> Result<(), super::host::HostFailure> {
        let date = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random).map_err(|_| session_unavailable())?;
        let trace = random
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let mut headers = vec![
            ("content-type", "application/json".to_string()),
            ("accept", "application/json".to_string()),
            ("x-language", "en-us".to_string()),
            ("x-client-type", "kernel".to_string()),
            ("user-session-id", self.id.clone()),
            ("x-snap-traceid", trace),
            ("x-security-token", self.security.clone()),
            ("x-sdk-date", date.clone()),
            (
                "host",
                "snap-access.cn-north-4.myhuaweicloud.com".to_string(),
            ),
        ];
        headers.sort_by_key(|(name, _)| *name);
        let names = headers
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>()
            .join(";");
        let canonical = headers
            .iter()
            .map(|(name, value)| format!("{name}:{}\n", value.trim()))
            .collect::<String>();
        let input = format!(
            "PUT\n{HEARTBEAT}/\nstatus={status}\n{canonical}\n{names}\n{:x}",
            Sha256::digest(b"{}")
        );
        let to_sign = format!(
            "SDK-HMAC-SHA256\n{date}\n{:x}",
            Sha256::digest(input.as_bytes())
        );
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(self.secret_key.as_bytes())
            .map_err(|_| session_unavailable())?;
        mac.update(to_sign.as_bytes());
        let auth = format!(
            "SDK-HMAC-SHA256 Access={}, SignedHeaders={names}, Signature={:x}",
            self.access,
            mac.finalize().into_bytes()
        );
        let mut request = client()?
            .put(format!("{ORIGIN}{HEARTBEAT}?status={status}"))
            .body("{}")
            .header("authorization", auth);
        for (name, value) in headers {
            request = request.header(name, value.as_str());
        }
        if let Some(agent) = &self.agent {
            request = request.header("user-agent", agent);
        }
        tokio::time::timeout(Duration::from_secs(20), async {
            let mut response = request.send().await.map_err(|_| session_unavailable())?;
            let status = response.status().as_u16();
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| session_unavailable())? {
                if bytes.len() + chunk.len() > 64 * 1024 {
                    return Err(session_unavailable());
                }
                bytes.extend_from_slice(&chunk);
            }
            let value: Value = serde_json::from_slice(&bytes).map_err(|_| session_unavailable())?;
            if status != 200 || value["status"] != "ok" {
                return Err(session_unavailable());
            }
            Ok(())
        })
        .await
        .map_err(|_| session_unavailable())?
    }
}

// ---------------------------------------------------------------------------
// CodeArts OAuth login flow (PKCE + DPoP)
// ---------------------------------------------------------------------------

struct LoginProtocol {
    callback: String,
    verifier: String,
    key: SigningKey,
    ticket: String,
}

fn nonce() -> Result<String, super::host::HostFailure> {
    let mut random = [0u8; 32];
    getrandom::getrandom(&mut random).map_err(|_| login_unavailable())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random))
}

impl LoginProtocol {
    fn new(port: u16) -> Result<Self, super::host::HostFailure> {
        let verifier = nonce()?;
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| login_unavailable())?;
        let key = SigningKey::from_slice(&bytes).map_err(|_| login_unavailable())?;
        Ok(Self {
            callback: format!("http://127.0.0.1:{port}/oauth/callback"),
            verifier,
            key,
            ticket: nonce()?,
        })
    }

    fn context(&self) -> Value {
        let point = self.key.verifying_key().to_encoded_point(false);
        let public = json!({
            "kty": "EC",
            "crv": "P-256",
            "x": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(point.x().map(|x| &x[..]).unwrap_or(&[])),
            "y": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(point.y().map(|y| &y[..]).unwrap_or(&[])),
        });
        let mut private = public.clone();
        private["d"] = json!(
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&self.key.to_bytes()[..])
        );
        json!({
            "client_id": "vscode-codebot",
            "pkce_pair": {
                "code_verifier": self.verifier,
                "code_challenge": base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(Sha256::digest(self.verifier.as_bytes())),
                "code_challenge_method": "SHA-256",
            },
            "dpop_key_pair": {
                "private_key_jwk": private,
                "public_key_jwk": public,
            },
        })
    }

    fn authorization(&self) -> String {
        let context = self.context();
        let port = url::Url::parse(&self.callback)
            .ok()
            .and_then(|url| url.port())
            .unwrap_or(0);
        let pairs = [
            ("theme", "2".to_string()),
            ("locale", "zh-cn".to_string()),
            ("uri_scheme", "vscode-codebot".to_string()),
            ("client_id", "vscode-codebot".to_string()),
            ("port", port.to_string()),
            (
                "code_challenge",
                context["pkce_pair"]["code_challenge"]
                    .as_str()
                    .unwrap_or("")
                    .to_string(),
            ),
            ("code_challenge_method", "SHA-256".to_string()),
            ("ticket_id", self.ticket.clone()),
            ("auth_callback_url", self.callback.clone()),
            ("plugin-name", "snap_vscode".to_string()),
            ("plugin-version", "26.9.101".to_string()),
        ];
        let query = pairs
            .iter()
            .map(|(name, value)| format!("{name}={}", encode(value)))
            .collect::<Vec<_>>()
            .join("&");
        format!("https://codearts.huaweicloud.com/portal/authorize?{query}")
    }

    fn proof(&self) -> Result<String, super::host::HostFailure> {
        let context = self.context();
        let header = json!({
            "alg": "ES256",
            "typ": "dpop+jwt",
            "jwk": context["dpop_key_pair"]["public_key_jwk"],
        });
        let payload = json!({
            "htm": "POST",
            "htu": TOKEN,
            "iat": crate::clock::now_ms() / 1000,
            "jti": nonce()?,
        });
        let input = format!(
            "{}.{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(header.to_string()),
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string()),
        );
        let digest = Sha256::digest(input.as_bytes());
        let signature: Signature = self
            .key
            .sign_prehash(&digest[..])
            .map_err(|_| login_unavailable())?;
        Ok(format!(
            "{input}.{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&signature.to_bytes()[..])
        ))
    }

    async fn exchange(&self, code: &str) -> Result<(Value, Value), super::host::HostFailure> {
        if code.is_empty() || code.len() > 8192 || code.chars().any(char::is_control) {
            return Err(login_unavailable());
        }
        let form = {
            let mut form = url::form_urlencoded::Serializer::new(String::new());
            for (name, value) in [
                ("client_id", "vscode-codebot"),
                ("grant_type", "authorization_code"),
                ("code", code),
                ("code_verifier", self.verifier.as_str()),
                ("redirect_uri", self.callback.as_str()),
            ] {
                form.append_pair(name, value);
            }
            form.finish()
        };
        let request = client()?
            .post(TOKEN)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .header("DPoP", self.proof()?)
            .body(form);
        let value = send_json(request).await?;
        let credentials = value
            .get("credentials")
            .filter(|item| item.is_object())
            .unwrap_or(&value);
        let field = |key: &str| -> Result<String, super::host::HostFailure> {
            credentials[key]
                .as_str()
                .or_else(|| value[key].as_str())
                .filter(|text| !text.is_empty() && text.len() <= 8192)
                .map(str::to_string)
                .ok_or_else(login_unavailable)
        };
        let access_key_id = field("access_key_id")?;
        let secret_access_key = field("secret_access_key")?;
        let security_token = field("security_token")?;
        let expires_at = field("expiration")?;
        let refresh_token = value
            .get("refresh_token")
            .or_else(|| credentials.get("refresh_token"))
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty() && token.len() <= 8192)
            .ok_or_else(login_unavailable)?
            .to_string();
        let identity = fetch_identity(&access_key_id, &secret_access_key, &security_token).await?;
        let domain_id = required(&identity, "account_id")?.to_string();
        let user_id = required(&identity, "principal_id")?.to_string();
        let user_name = identity["principal_urn"]
            .as_str()
            .unwrap_or("CodeArts")
            .rsplit(['/', ':'])
            .next()
            .unwrap_or("CodeArts")
            .to_string();
        let secret = json!({
            "access_key_id": access_key_id,
            "secret_access_key": secret_access_key,
            "security_token": security_token,
            "expires_at": expires_at,
            "refresh_token": refresh_token,
            "oauth_context": self.context(),
            "login_type": "WEB",
            "domain_id": domain_id,
            "user_id": user_id,
            "user_name": user_name,
        });
        let public = identity_public(&secret);
        Ok((secret, public))
    }

    async fn ticket(
        &self,
        secret: &str,
    ) -> Result<Option<(Value, Value)>, super::host::HostFailure> {
        let url = format!(
            "{BASE}/snap-manager/v1/login/ticket?ticket_id={}&secret={}",
            encode(&self.ticket),
            encode(secret)
        );
        let request = client()?
            .get(url)
            .header("Accept", "application/json")
            .header("plugin-name", "snap_vscode")
            .header("plugin-version", "26.9.101");
        let (status, value) = send_json_allow_pending(request).await?;
        if matches!(status, 404 | 202) {
            return Ok(None);
        }
        let credential = &value["credential"];
        let field = |key: &str| -> Result<String, super::host::HostFailure> {
            credential[key]
                .as_str()
                .filter(|text| !text.is_empty() && text.len() <= 8192)
                .map(str::to_string)
                .ok_or_else(login_unavailable)
        };
        let secret_value = json!({
            "access_key_id": field("access")?,
            "secret_access_key": field("secret")?,
            "security_token": field("securitytoken")?,
            "expires_at": field("expires_at")?,
            "domain_id": required(&value, "domain_id")?,
            "user_id": required(&value, "user_id")?,
            "user_name": value["user_name"],
            "login_type": "WEB",
            "refresh_token": "",
        });
        let public = identity_public(&secret_value);
        Ok(Some((secret_value, public)))
    }
}

fn identity_public(secret: &Value) -> Value {
    let expires = secret["expires_at"]
        .as_str()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|at| at.timestamp_millis())
        .unwrap_or(0);
    json!({
        "name": secret["user_name"],
        "userId": secret["user_id"],
        "domainId": secret["domain_id"],
        "expiresAt": expires,
        "hasAccessToken": true,
        "hasRefreshToken": secret["refresh_token"].as_str().is_some_and(|token| !token.is_empty()),
        "canRefresh": secret["refresh_token"].as_str().is_some_and(|token| !token.is_empty()),
    })
}

fn account_value(secret: Value, public: Value) -> Value {
    let identity = format!(
        "codearts-{}-{}",
        secret["domain_id"].as_str().unwrap_or(""),
        secret["user_id"].as_str().unwrap_or("")
    );
    let expires_at_ms = secret["expires_at"]
        .as_str()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|at| at.timestamp_millis())
        .filter(|value| *value > 0)
        .map(Value::from)
        .unwrap_or(Value::Null);
    json!({
        "identity": identity,
        "secret": secret,
        "public": public,
        "desktop": false,
        "expires_at_ms": expires_at_ms,
    })
}

async fn send_json(request: reqwest::RequestBuilder) -> Result<Value, super::host::HostFailure> {
    let (status, value) = send_json_allow_pending(request).await?;
    if !(200..300).contains(&status) || value.get("error").is_some_and(|error| !error.is_null()) {
        return Err(login_unavailable());
    }
    Ok(value)
}

async fn send_json_allow_pending(
    request: reqwest::RequestBuilder,
) -> Result<(u16, Value), super::host::HostFailure> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut response = request.send().await.map_err(|_| login_unavailable())?;
        let status = response.status().as_u16();
        if matches!(status, 404 | 202) {
            return Ok((status, Value::Null));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| login_unavailable())? {
            if bytes.len() + chunk.len() > 128 * 1024 {
                return Err(login_unavailable());
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| login_unavailable())?;
        if !value.is_object() {
            return Err(login_unavailable());
        }
        Ok((status, value))
    })
    .await
    .map_err(|_| login_unavailable())?
}

async fn fetch_identity(
    access: &str,
    secret: &str,
    security: &str,
) -> Result<Value, super::host::HostFailure> {
    let date = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
    let headers = [
        ("accept", "application/json"),
        ("content-type", "application/json"),
        ("x-sdk-date", date.as_str()),
        ("x-security-token", security),
    ];
    let canonical = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect::<String>();
    let names = headers
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(";");
    let request = format!(
        "GET\n/v5/caller-identity/\n\n{canonical}\n{names}\n{:x}",
        Sha256::digest(b"")
    );
    let input = format!(
        "SDK-HMAC-SHA256\n{date}\n{:x}",
        Sha256::digest(request.as_bytes())
    );
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes())
        .map_err(|_| login_unavailable())?;
    mac.update(input.as_bytes());
    let auth = format!(
        "SDK-HMAC-SHA256 Access={access}, SignedHeaders={names}, Signature={:x}",
        mac.finalize().into_bytes()
    );
    let mut builder = client()?
        .get(IDENTITY)
        .header("Authorization", auth.as_str());
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    send_json(builder).await
}

// ---------------------------------------------------------------------------
// Login flow registry
// ---------------------------------------------------------------------------

struct LoginState {
    result: Option<Value>,
    submitted: bool,
    ticket_secret: Option<String>,
    attempts: u32,
    redirected_at: Option<Instant>,
}

struct LoginFlow {
    until: Instant,
    stop: Arc<AtomicBool>,
    protocol: LoginProtocol,
    sender: tokio::sync::mpsc::Sender<Value>,
    incoming: tokio::sync::Mutex<tokio::sync::mpsc::Receiver<Value>>,
    state: tokio::sync::Mutex<LoginState>,
}

fn flows() -> &'static Mutex<HashMap<String, Arc<LoginFlow>>> {
    static ITEMS: OnceLock<Mutex<HashMap<String, Arc<LoginFlow>>>> = OnceLock::new();
    ITEMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn valid_flow_id(id: &str) -> bool {
    id.starts_with("codearts_login_") && id.len() <= 128 && id.len() > "codearts_login_".len()
}

fn trusted_redirect(raw: &str) -> bool {
    url::Url::parse(raw).ok().is_some_and(|url| {
        url.scheme() == "https"
            && url.port_or_known_default() == Some(443)
            && url.username().is_empty()
            && url.password().is_none()
            && url
                .host_str()
                .is_some_and(|host| host == "huaweicloud.com" || host.ends_with(".huaweicloud.com"))
    })
}

fn query_callback(raw: &str, callback: &str) -> Result<Value, super::host::HostFailure> {
    if raw.len() > 16 * 1024 || raw.contains('\\') || raw.chars().any(char::is_control) {
        return Err(login_unavailable());
    }
    let url = url::Url::parse(raw).map_err(|_| login_unavailable())?;
    let expected = url::Url::parse(callback).map_err(|_| login_unavailable())?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || url.port() != expected.port()
        || url.path() != "/oauth/callback"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(login_unavailable());
    }
    let mut values = Map::new();
    for (name, value) in url.query_pairs() {
        if values.len() >= 32
            || name.len() > 128
            || value.len() > 8192
            || name.chars().any(char::is_control)
            || value.chars().any(char::is_control)
            || values
                .insert(name.to_string(), Value::String(value.to_string()))
                .is_some()
        {
            return Err(login_unavailable());
        }
    }
    let material = ["code", "secret"].iter().any(|name| {
        values
            .get(*name)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty())
    });
    let rejected = ["error", "error_code"].iter().any(|name| {
        values
            .get(*name)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty())
    }) || values
        .get("error_description")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.is_empty());
    if !material && !rejected {
        return Err(login_unavailable());
    }
    if rejected {
        return Ok(json!({"error": "authorization_rejected"}));
    }
    if let Some(redirect) = values.get("redirect").and_then(Value::as_str) {
        if redirect.contains(['\r', '\n']) || !trusted_redirect(redirect) {
            return Err(login_unavailable());
        }
    }
    Ok(Value::Object(values))
}

fn spawn_listener(listener: tokio::net::TcpListener, flow: Arc<LoginFlow>) {
    tokio::spawn(async move {
        let slots = Arc::new(Semaphore::new(4));
        loop {
            if flow.stop.load(Ordering::Acquire) || Instant::now() >= flow.until {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(200), listener.accept()).await {
                Ok(Ok((stream, peer))) => {
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    let Ok(slot) = slots.clone().try_acquire_owned() else {
                        continue;
                    };
                    let flow = flow.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        let _ = tokio::time::timeout(Duration::from_secs(5), serve(stream, &flow))
                            .await;
                    });
                }
                Ok(Err(_)) => break,
                Err(_) => {}
            }
        }
    });
}

async fn serve(
    mut stream: tokio::net::TcpStream,
    flow: &LoginFlow,
) -> Result<(), super::host::HostFailure> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let size = stream
            .read(&mut chunk)
            .await
            .map_err(|_| login_unavailable())?;
        if size == 0 {
            return Err(login_unavailable());
        }
        bytes.extend_from_slice(&chunk[..size]);
        if bytes.len() > 16 * 1024 {
            return Err(login_unavailable());
        }
        if bytes.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    let raw = std::str::from_utf8(&bytes).map_err(|_| login_unavailable())?;
    let line = raw.lines().next().ok_or_else(login_unavailable)?;
    let mut parts = line.split_whitespace();
    if parts.next() != Some("GET") {
        return Err(login_unavailable());
    }
    let path = parts.next().ok_or_else(login_unavailable)?;
    if !path.starts_with("/oauth/callback?") {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }
    let base = flow
        .protocol
        .callback
        .split("/oauth/callback")
        .next()
        .ok_or_else(login_unavailable)?;
    let values = query_callback(&format!("{base}{path}"), &flow.protocol.callback)?;
    let redirect = values["redirect"]
        .as_str()
        .filter(|redirect| trusted_redirect(redirect))
        .map(str::to_string);
    flow.sender
        .try_send(values)
        .map_err(|_| login_unavailable())?;
    let response = if let Some(redirect) = redirect {
        format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: {redirect}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    } else {
        let body = "<!doctype html><meta charset=utf-8><title>CodeArts</title><p>Login received. Return to AIGX.</p>";
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}",
            body.len()
        )
    };
    stream
        .write_all(response.as_bytes())
        .await
        .map_err(|_| login_unavailable())
}

fn failed(flow: &LoginFlow, state: &mut LoginState, message: &'static str) -> Value {
    state.submitted = true;
    state.ticket_secret = None;
    let result = json!({"state": "failed", "message": message});
    state.result = Some(result.clone());
    flow.stop.store(true, Ordering::Release);
    result
}

async fn poll_flow(flow: &Arc<LoginFlow>) -> Result<Value, super::host::HostFailure> {
    let mut state = flow.state.lock().await;
    if let Some(value) = &state.result {
        return Ok(value.clone());
    }
    if state.submitted {
        return Err(login_unavailable());
    }
    let mut incoming = flow.incoming.lock().await;
    let mut code = None;
    while let Ok(value) = incoming.try_recv() {
        if value["error"].is_string() {
            return Ok(failed(
                flow,
                &mut state,
                "Huawei Cloud authorization was not completed; no code exchanged or account saved",
            ));
        }
        if let Some(secret) = value["secret"].as_str().filter(|secret| !secret.is_empty()) {
            if state.ticket_secret.is_none() {
                state.ticket_secret = Some(secret.to_string());
            }
        }
        if value["redirect"].is_string() && state.redirected_at.is_none() {
            state.redirected_at = Some(Instant::now());
        }
        if let Some(value) = value["code"].as_str().filter(|code| !code.is_empty()) {
            code = Some(value.to_string());
            break;
        }
    }
    drop(incoming);
    let material = if let Some(code) = code {
        state.submitted = true;
        match flow.protocol.exchange(&code).await {
            Ok((secret, public)) => Some(account_value(secret, public)),
            Err(_) => {
                return Ok(failed(
                    flow,
                    &mut state,
                    "CodeArts authorization result was not confirmed; please log in again",
                ))
            }
        }
    } else if let Some(secret) = state.ticket_secret.clone() {
        if state
            .redirected_at
            .is_some_and(|at| at.elapsed() < Duration::from_secs(45))
        {
            return Ok(json!({"state": "pending"}));
        }
        if state.attempts >= 100 {
            return Ok(failed(
                flow,
                &mut state,
                "CodeArts temporary login did not complete; please log in again",
            ));
        }
        state.attempts += 1;
        match flow.protocol.ticket(&secret).await {
            Ok(Some((secret, public))) => Some(account_value(secret, public)),
            Ok(None) => None,
            Err(_) => {
                return Ok(failed(
                    flow,
                    &mut state,
                    "CodeArts temporary login result was not confirmed; please log in again",
                ))
            }
        }
    } else {
        None
    };
    let Some(account) = material else {
        return Ok(json!({"state": "pending"}));
    };
    if flow.stop.load(Ordering::Acquire) || Instant::now() >= flow.until {
        return Err(login_unavailable());
    }
    state.submitted = true;
    let result = json!({"state": "done", "account": account});
    state.result = Some(result.clone());
    Ok(result)
}

/// Dispatch one `codearts.login.*` host call.
pub async fn login_call(method: &str, params: &Value) -> Result<Value, super::host::HostFailure> {
    if method == "codearts.login.start" {
        if params["method"].as_str() != Some("browser")
            || params["payload"]
                .get("methodIndex")
                .is_some_and(|index| index.as_u64() != Some(1))
        {
            return Err(login_unavailable());
        }
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| login_unavailable())?;
        let port = listener
            .local_addr()
            .map_err(|_| login_unavailable())?
            .port();
        let protocol = LoginProtocol::new(port)?;
        let mut bytes = [0u8; 24];
        getrandom::getrandom(&mut bytes).map_err(|_| login_unavailable())?;
        let id = format!(
            "codearts_login_{}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        );
        let url = protocol.authorization();
        let (sender, incoming) = tokio::sync::mpsc::channel(8);
        let stop = Arc::new(AtomicBool::new(false));
        let until = Instant::now() + Duration::from_secs(300);
        let flow = Arc::new(LoginFlow {
            until,
            stop: stop.clone(),
            protocol,
            sender,
            incoming: tokio::sync::Mutex::new(incoming),
            state: tokio::sync::Mutex::new(LoginState {
                result: None,
                submitted: false,
                ticket_secret: None,
                attempts: 0,
                redirected_at: None,
            }),
        });
        {
            let mut items = flows().lock().map_err(|_| login_unavailable())?;
            items.retain(|_, item| {
                item.until > Instant::now() && !item.stop.load(Ordering::Acquire)
            });
            if items.len() >= 8 {
                return Err(login_unavailable());
            }
            items.insert(id.clone(), flow.clone());
        }
        spawn_listener(listener, flow.clone());
        let flow_id = id.clone();
        let expired = flow.clone();
        tokio::spawn(async move {
            while Instant::now() < expired.until && !expired.stop.load(Ordering::Acquire) {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            expired.stop.store(true, Ordering::Release);
            if let Ok(mut items) = flows().lock() {
                items.remove(&flow_id);
            }
        });
        return Ok(json!({
            "flow": id,
            "url": url,
            "poll_interval_ms": 1500,
            "external_browser": true,
            "allowed_hosts": ["huaweicloud.com"],
            "instructions": "Complete Huawei Cloud sign-in in the browser. After redirecting, paste the final localhost callback URL; temporary fallback login cannot auto-refresh.",
        }));
    }
    if !matches!(
        method,
        "codearts.login.poll" | "codearts.login.callback" | "codearts.login.cancel"
    ) {
        return Err(login_unavailable());
    }
    let id = params["flow"]
        .as_str()
        .filter(|id| valid_flow_id(id))
        .ok_or_else(login_unavailable)?;
    let flow = flows()
        .lock()
        .map_err(|_| login_unavailable())?
        .get(id)
        .cloned()
        .ok_or_else(login_unavailable)?;
    if method == "codearts.login.cancel" {
        flow.stop.store(true, Ordering::Release);
        if let Ok(mut items) = flows().lock() {
            items.remove(id);
        }
        return Ok(Value::Null);
    }
    if Instant::now() >= flow.until || flow.stop.load(Ordering::Acquire) {
        return Err(login_unavailable());
    }
    if method == "codearts.login.callback" {
        let raw = params["url"]
            .as_str()
            .or_else(|| params["code"].as_str())
            .ok_or_else(login_unavailable)?;
        let value = query_callback(raw, &flow.protocol.callback)?;
        let next = value["redirect"].as_str().map(str::to_string);
        let rejected = value["error"].is_string();
        flow.sender
            .try_send(value)
            .map_err(|_| login_unavailable())?;
        if rejected {
            return poll_flow(&flow).await;
        }
        return Ok(json!({"state": "pending", "nextUrl": next}));
    }
    poll_flow(&flow).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flow_id_and_redirect_validation() {
        assert!(valid_flow_id("codearts_login_abc"));
        assert!(!valid_flow_id("login_abc"));
        assert!(trusted_redirect("https://codearts.huaweicloud.com/x"));
        assert!(!trusted_redirect("https://evil.example.com/x"));
        assert!(!trusted_redirect("http://codearts.huaweicloud.com/x"));
    }

    #[test]
    fn callback_query_requires_loopback_callback_path() {
        let callback = "http://127.0.0.1:4567/oauth/callback";
        let value = query_callback(
            "http://127.0.0.1:4567/oauth/callback?code=abc&state=1",
            callback,
        )
        .unwrap();
        assert_eq!(value["code"], json!("abc"));
        assert!(query_callback("http://127.0.0.1:9999/oauth/callback?code=abc", callback).is_err());
        assert!(query_callback("http://evil.example/oauth/callback?code=abc", callback).is_err());
    }

    #[tokio::test]
    async fn session_open_requires_codearts_account_material() {
        let sessions = CodeArtsSessions::new();
        let error = sessions
            .open(
                &json!({"id": "a", "provider": "other", "secret": {}}),
                "inv-1",
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "codearts_session_unavailable");
        assert!(!sessions.is_open("inv-1"));
    }
}
