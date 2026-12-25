//! Persisted per-account forwarding / proxy / query / limiter settings.
//!
//! Stored on [`Account::settings`] with `#[serde(default)]` so books written
//! before this module deserialize unchanged. `ProviderAccounts` applies a patch
//! in a single `Book` write transaction (one `revision` bump for the whole
//! PATCH) and returns the final `AccountView` whose serialization exposes both
//! camelCase (A2A parity) and snake_case keys.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrd};

fn default_rpm_wait() -> u32 {
    60
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct UsageQuerySettings {
    pub enabled: bool,
    pub interval: u64,
    pub retries: u32,
    #[serde(rename = "timeoutSeconds", alias = "timeout_seconds")]
    pub timeout_seconds: u64,
    #[serde(rename = "scheduleMode", alias = "schedule_mode")]
    pub schedule_mode: String,
}

impl Default for UsageQuerySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            interval: 600,
            retries: 3,
            timeout_seconds: 60,
            schedule_mode: "global".to_owned(),
        }
    }
}

/// Non-secret balance-query settings plus an `enc1:` sealed JSON envelope for
/// optional access token / password / token overrides. The plaintext secrets
/// are never placed into `Account` or `AccountView` JSON.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct BalanceQuerySettings {
    pub scheme: Option<String>,
    pub user_id: Option<String>,
    pub username: Option<String>,
    pub has_access_token: bool,
    pub has_password: bool,
    pub has_token: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_envelope: Option<String>,
}

impl BalanceQuerySettings {
    pub(crate) fn public_value(&self) -> Value {
        json!({
            "scheme": self.scheme,
            "userId": self.user_id,
            "user_id": self.user_id,
            "username": self.username,
            "hasAccessToken": self.has_access_token,
            "has_access_token": self.has_access_token,
            "hasPassword": self.has_password,
            "has_password": self.has_password,
            "hasToken": self.has_token,
            "has_token": self.has_token,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct AccountSettings {
    /// `None` = system default proxy; `Some` normalized flat proxy object.
    pub proxy: Option<Value>,
    pub max_concurrent: u32,
    pub max_rpm: u32,
    pub rpm_wait_seconds: u32,
    pub user_agent: String,
    pub allow_route_skip: bool,
    pub priority: u32,
    pub usage_query: UsageQuerySettings,
    pub balance_query: BalanceQuerySettings,
    pub limiter_groups: Vec<Value>,
    pub low_balance: Option<Value>,
    /// When `enabled:false` is set while still `pending_login`, remember the
    /// intent and apply `Disabled` when credentials arrive.
    pub desired_enabled: Option<bool>,
}

impl Default for AccountSettings {
    fn default() -> Self {
        Self {
            proxy: None,
            max_concurrent: 0,
            max_rpm: 0,
            rpm_wait_seconds: default_rpm_wait(),
            user_agent: String::new(),
            allow_route_skip: true,
            priority: 0,
            usage_query: UsageQuerySettings::default(),
            balance_query: BalanceQuerySettings::default(),
            limiter_groups: Vec::new(),
            limiters: map.get("limiters").cloned(),
            low_balance: None,
            desired_enabled: None,
        }
    }
}

impl AccountSettings {
    pub(crate) fn is_valid(&self) -> bool {
        self.max_concurrent <= 999
            && self.max_rpm <= 100_000
            && self.rpm_wait_seconds <= 300
            && self.priority <= 1000
            && self.user_agent.chars().count() <= 512
            && !self.user_agent.contains(['\r', '\n', '\0'])
            && self.limiter_groups.len() <= 32
            && (!self.usage_query.enabled || (30..=86_400).contains(&self.usage_query.interval))
            && self.usage_query.retries <= 10
            && (15..=180).contains(&self.usage_query.timeout_seconds)
            && matches!(self.usage_query.schedule_mode.as_str(), "global" | "fixed")
    }

    pub(crate) fn usage_query_value(&self) -> Value {
        let q = &self.usage_query;
        let legacy_credential_configured = self.balance_query.has_token
            || self.balance_query.has_access_token
            || self.balance_query.has_password;
        let low_balance_threshold = self
            .low_balance
            .as_ref()
            .and_then(|v| v.get("threshold"))
            .cloned()
            .unwrap_or(Value::Null);
        json!({
            "enabled": q.enabled,
            "interval": q.interval,
            "retries": q.retries,
            "timeoutSeconds": q.timeout_seconds,
            "timeout_seconds": q.timeout_seconds,
            "scheduleMode": q.schedule_mode,
            "schedule_mode": q.schedule_mode,
            // Legacy AIGX snake_case mirrors (kept until the legacy limiter/query UI migrates).
            "interval_seconds": if q.enabled { q.interval } else { 0 },
            "retry_count": q.retries,
            "credential_mode": if legacy_credential_configured { "custom" } else { "default" },
            "credential_configured": legacy_credential_configured,
            "low_balance_threshold": low_balance_threshold,
        })
    }
}

/// Structured validation error surfaced by the admin API as 400 or 422 with a
/// specific `field` instead of a generic refusal string.
#[derive(Debug)]
pub(crate) struct SettingsError {
    pub field: String,
    pub message: String,
    pub unprocessable: bool,
}

impl std::fmt::Display for SettingsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.field, self.message)
    }
}

impl std::error::Error for SettingsError {}

fn bad(field: &str, message: impl Into<String>) -> anyhow::Error {
    SettingsError {
        field: field.to_owned(),
        message: message.into(),
        unprocessable: false,
    }
    .into()
}

fn unprocessable(field: &str, message: impl Into<String>) -> anyhow::Error {
    SettingsError {
        field: field.to_owned(),
        message: message.into(),
        unprocessable: true,
    }
    .into()
}

/// serde helper distinguishing an absent key (`None`) from explicit `null`
/// (`Some(Value::Null)`).
pub(crate) fn present_value<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct SettingsPatch {
    pub proxy: Option<Value>,
    pub enabled: Option<Value>,
    pub max_concurrent: Option<Value>,
    pub max_rpm: Option<Value>,
    pub rpm_wait_seconds: Option<Value>,
    pub user_agent: Option<Value>,
    pub allow_route_skip: Option<Value>,
    pub priority: Option<Value>,
    pub usage_query: Option<Value>,
    pub balance_query: Option<Value>,
    pub limiter_groups: Option<Value>,
    /// Legacy flat limiter rules accepted for back-compat and translated into
    /// `limiter_groups` (A2A conditions) on save.
    pub limiters: Option<Value>,
    pub low_balance: Option<Value>,
}

pub(crate) const SETTINGS_KEYS: &[&str] = &[
    "proxy",
    "enabled",
    "maxConcurrent",
    "max_concurrent",
    "maxRpm",
    "max_rpm",
    "rpmWaitSeconds",
    "rpm_wait_seconds",
    "userAgent",
    "user_agent",
    "allowRouteSkip",
    "allow_route_skip",
    "priority",
    "usageQuery",
    "usage_query",
    "balanceQuery",
    "balance_query",
    "limiterGroups",
    "limiter_groups",
    "limiters",
    "lowBalance",
    "low_balance",
];

fn pick_from_map(map: &serde_json::Map<String, Value>, camel: &str, snake: &str) -> Option<Value> {
    map.get(camel).or_else(|| map.get(snake)).cloned()
}

impl SettingsPatch {
    pub(crate) fn is_empty(&self) -> bool {
        self.proxy.is_none()
            && self.enabled.is_none()
            && self.max_concurrent.is_none()
            && self.max_rpm.is_none()
            && self.rpm_wait_seconds.is_none()
            && self.user_agent.is_none()
            && self.allow_route_skip.is_none()
            && self.priority.is_none()
            && self.usage_query.is_none()
            && self.balance_query.is_none()
            && self.limiter_groups.is_none()
            && self.limiters.is_none()
            && self.low_balance.is_none()
    }

    /// Extract settings keys from a JSON object (`settings` sub-object of
    /// create/import items, or flat keys of a create body). Unknown keys in a
    /// dedicated `settings` object are rejected; `allow_extra_keys` is used for
    /// create bodies which also carry `provider` / `source_lock` etc.
    pub(crate) fn from_json_map(
        map: &serde_json::Map<String, Value>,
        allow_extra_keys: bool,
    ) -> anyhow::Result<Self> {
        if !allow_extra_keys {
            for key in map.keys() {
                if !SETTINGS_KEYS.contains(&key.as_str()) {
                    return Err(bad(key, "unknown setting field"));
                }
            }
        }
        Ok(Self {
            proxy: map.get("proxy").cloned(),
            enabled: map.get("enabled").cloned(),
            max_concurrent: pick_from_map(map, "maxConcurrent", "max_concurrent"),
            max_rpm: pick_from_map(map, "maxRpm", "max_rpm"),
            rpm_wait_seconds: pick_from_map(map, "rpmWaitSeconds", "rpm_wait_seconds"),
            user_agent: pick_from_map(map, "userAgent", "user_agent"),
            allow_route_skip: pick_from_map(map, "allowRouteSkip", "allow_route_skip"),
            priority: map.get("priority").cloned(),
            usage_query: pick_from_map(map, "usageQuery", "usage_query"),
            balance_query: pick_from_map(map, "balanceQuery", "balance_query"),
            limiter_groups: pick_from_map(map, "limiterGroups", "limiter_groups"),
            low_balance: pick_from_map(map, "lowBalance", "low_balance"),
        })
    }
}

fn u32_in(value: &Value, field: &str, min: u64, max: u64) -> anyhow::Result<u32> {
    let n = value
        .as_u64()
        .filter(|n| *n >= min && *n <= max)
        .ok_or_else(|| bad(field, format!("expected integer in {min}..={max}")))?;
    u32::try_from(n).map_err(|_| bad(field, "integer out of range"))
}

fn u64_in(value: &Value, field: &str, min: u64, max: u64) -> anyhow::Result<u64> {
    value
        .as_u64()
        .filter(|n| *n >= min && *n <= max)
        .ok_or_else(|| bad(field, format!("expected integer in {min}..={max}")))
}

fn opt_string_field(
    map: &serde_json::Map<String, Value>,
    keys: &[&str],
    max_chars: usize,
    field: &str,
) -> anyhow::Result<Option<Option<String>>> {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if v.is_null() {
                return Ok(Some(None));
            }
            let s = v
                .as_str()
                .ok_or_else(|| bad(field, "expected string or null"))?;
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(Some(None));
            }
            if trimmed.chars().count() > max_chars || trimmed.chars().any(|c| c.is_control()) {
                return Err(bad(field, "invalid string value"));
            }
            return Ok(Some(Some(trimmed.to_owned())));
        }
    }
    Ok(None)
}

fn proxy_url_for_custom(
    protocol: &str,
    host: &str,
    port: u16,
    username: Option<&str>,
    password: Option<&str>,
) -> anyhow::Result<String> {
    let scheme = match protocol {
        "http" | "https" => protocol,
        "socks5" | "socks5h" => "socks5h",
        _ => return Err(bad("proxy.protocol", "protocol must be http or socks5")),
    };
    if host.trim().is_empty()
        || host.len() > 253
        || host.contains(char::is_whitespace)
        || host.contains(['/', '@', ':'])
        || !(1..=65535).contains(&port)
    {
        return Err(bad("proxy", "host or port is invalid"));
    }
    let user_info = match (username.filter(|u| !u.is_empty()), password) {
        (Some(u), Some(p)) if !p.is_empty() => {
            let enc: &dyn Fn(&str) -> String =
                &|s| url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>();
            format!("{}:{}@", enc(u), enc(p))
        }
        (Some(u), _) => format!(
            "{}@",
            url::form_urlencoded::byte_serialize(u.as_bytes()).collect::<String>()
        ),
        _ => String::new(),
    };
    let host_fmt = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let url = format!("{scheme}://{user_info}{host_fmt}:{port}");
    reqwest::Proxy::all(&url).map_err(|_| bad("proxy", "proxy URL cannot be parsed"))?;
    Ok(url)
}

/// Normalize an accepted proxy payload to AIGX's stored shape:
/// `Ok(None)` = system default; `Ok(Some(obj))` = flat proxy object.
pub(crate) fn normalize_proxy(value: &Value) -> anyhow::Result<Option<Value>> {
    match value {
        Value::Null => Ok(None),
        Value::String(raw) => {
            let s = raw.trim();
            if s.is_empty() || s.eq_ignore_ascii_case("system") {
                return Ok(None);
            }
            if s.eq_ignore_ascii_case("direct") {
                return Ok(Some(json!({ "source": "direct" })));
            }
            if let Some(id) = s.strip_prefix("pool:") {
                return normalize_proxy(&json!({ "source": "pool", "proxyId": id.trim() }));
            }
            if s.starts_with("http://")
                || s.starts_with("https://")
                || s.starts_with("socks5://")
                || s.starts_with("socks5h://")
            {
                reqwest::Proxy::all(s).map_err(|_| unprocessable("proxy", "invalid proxy URL"))?;
                return Ok(Some(json!({ "source": "custom", "url": s })));
            }
            Err(unprocessable("proxy", "unsupported proxy string reference"))
        }
        Value::Object(map) => {
            // Legacy AIGX shape: `{mode: direct|pool|round-robin|custom, url?, pool_id?, ...}`.
            if map.get("source").is_none() {
                if let Some(mode) = map.get("mode").and_then(Value::as_str) {
                    match mode {
                        "system" => return Ok(None),
                        "direct" => return Ok(Some(json!({ "source": "direct" }))),
                        "pool" | "saved" => {
                            let id = map
                                .get("pool_id")
                                .or_else(|| map.get("poolId"))
                                .or_else(|| map.get("proxyId"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty() && s.len() <= 128)
                                .ok_or_else(|| {
                                    bad("proxy.pool_id", "pool_id is required for pool mode")
                                })?;
                            return normalize_proxy(&json!({ "source": "pool", "proxyId": id }));
                        }
                        "round-robin" | "rotate" => {
                            return Ok(Some(json!({ "source": "rotate", "all": true })));
                        }
                        "custom" => {
                            if let Some(url) = map.get("url").and_then(Value::as_str) {
                                let trimmed = url.trim();
                                if !trimmed.is_empty() {
                                    return normalize_proxy(&Value::String(trimmed.to_owned()));
                                }
                            }
                            return Err(bad("proxy.url", "url is required for custom proxy mode"));
                        }
                        "clash" => {
                            return Err(unprocessable(
                                "proxy.mode",
                                "legacy clash references are no longer supported",
                            ));
                        }
                        other => {
                            return Err(unprocessable(
                                "proxy.mode",
                                format!("unsupported proxy mode '{other}'"),
                            ));
                        }
                    }
                }
            }
            let effective: serde_json::Map<String, Value> = if map.get("source").is_none() {
                if let Some(cfg) = map.get("config").and_then(Value::as_object) {
                    cfg.clone()
                } else {
                    map.clone()
                }
            } else {
                map.clone()
            };
            let source = effective
                .get("source")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_else(|| {
                    if effective.get("proxyId").is_some() {
                        "pool"
                    } else if effective.get("host").is_some() || effective.get("url").is_some() {
                        "custom"
                    } else {
                        "system"
                    }
                });
            match source {
                "system" => Ok(None),
                "direct" => Ok(Some(json!({ "source": "direct" }))),
                "pool" => {
                    let id = effective
                        .get("proxyId")
                        .or_else(|| effective.get("proxy_id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && s.len() <= 128)
                        .ok_or_else(|| bad("proxy.proxyId", "proxyId is required for pool source"))?;
                    crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}")))
                        .map_err(|e| unprocessable("proxy.proxyId", e))?
                        .ok_or_else(|| unprocessable("proxy.proxyId", "proxy pool item not found"))?;
                    Ok(Some(json!({ "source": "pool", "proxyId": id })))
                }
                "rotate" => {
                    let all = match effective.get("all") {
                        Some(v) => v
                            .as_bool()
                            .ok_or_else(|| bad("proxy.all", "all must be boolean"))?,
                        None => true,
                    };
                    let ids: Vec<String> = match effective.get("proxyIds").or_else(|| effective.get("proxy_ids")) {
                        None => Vec::new(),
                        Some(v) => v
                            .as_array()
                            .ok_or_else(|| bad("proxy.proxyIds", "proxyIds must be an array"))?
                            .iter()
                            .map(|item| {
                                item.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
                            })
                            .collect::<Option<Vec<_>>>()
                            .ok_or_else(|| bad("proxy.proxyIds", "proxyIds entries must be non-empty strings"))?,
                    };
                    if ids.len() > 64 {
                        return Err(bad("proxy.proxyIds", "too many proxyIds"));
                    }
                    if !all && ids.is_empty() {
                        return Err(bad("proxy.proxyIds", "proxyIds required when all=false"));
                    }
                    for item in &ids {
                        let spec = if item.contains("://") {
                            reqwest::Proxy::all(item)
                                .map_err(|_| unprocessable("proxy.proxyIds", "invalid proxy URL"))?;
                            item.clone()
                        } else {
                            let bare = item.strip_prefix("pool:").unwrap_or(item);
                            crate::proxy_pool::resolve_proxy(Some(&format!("pool:{bare}")))
                                .map_err(|e| unprocessable("proxy.proxyIds", e))?
                                .ok_or_else(|| unprocessable("proxy.proxyIds", "proxy pool item not found"))?
                        };
                        let _ = spec;
                    }
                    Ok(Some(json!({
                        "source": "rotate",
                        "all": all,
                        "proxyIds": ids,
                    })))
                }
                "custom" => {
                    if let Some(url_str) = effective.get("url").and_then(Value::as_str) {
                        if effective.get("host").is_none() {
                            return normalize_proxy(&Value::String(url_str.to_owned()));
                        }
                    }
                    let protocol = effective
                        .get("protocol")
                        .and_then(Value::as_str)
                        .unwrap_or("http");
                    let host = effective
                        .get("host")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("");
                    let port = effective
                        .get("port")
                        .and_then(Value::as_u64)
                        .filter(|p| (1..=65535).contains(p))
                        .ok_or_else(|| bad("proxy.port", "port must be an integer in 1..=65535"))?
                        as u16;
                    let username = effective
                        .get("username")
                        .and_then(Value::as_str)
                        .filter(|u| !u.is_empty());
                    let password = effective
                        .get("password")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty());
                    if username.is_some_and(|u| u.len() > 256 || u.contains(['\0', '@']))
                        || password.is_some_and(|p| p.len() > 512 || p.contains('\0'))
                    {
                        return Err(bad("proxy", "proxy credentials too long or invalid"));
                    }
                    let url = proxy_url_for_custom(protocol, host, port, username, password)?;
                    let _ = url;
                    let mut obj = json!({
                        "source": "custom",
                        "protocol": protocol,
                        "host": host,
                        "port": port,
                    });
                    if let Some(u) = username {
                        obj["username"] = json!(u);
                    }
                    if let Some(p) = password {
                        obj["password"] = json!(p);
                    }
                    if let Some(nd) = effective.get("nonDirect").and_then(Value::as_bool) {
                        obj["nonDirect"] = json!(nd);
                    }
                    Ok(Some(obj))
                }
                other => Err(unprocessable(
                    "proxy.source",
                    format!("proxy source '{other}' is not supported (use system/direct/pool/rotate/custom)"),
                )),
            }
        }
        _ => Err(bad("proxy", "proxy must be an object, string, or null")),
    }
}

pub(crate) enum EgressTarget {
    System,
    Direct,
    Proxy(String),
}

fn custom_object_url(obj: &Value) -> anyhow::Result<String> {
    if let Some(url) = obj.get("url").and_then(Value::as_str) {
        let normalized = url
            .strip_prefix("socks5://")
            .map(|rest| format!("socks5h://{rest}"))
            .unwrap_or_else(|| url.to_owned());
        reqwest::Proxy::all(&normalized)
            .map_err(|_| unprocessable("proxy", "invalid proxy URL"))?;
        return Ok(normalized);
    }
    let protocol = obj
        .get("protocol")
        .and_then(Value::as_str)
        .unwrap_or("http");
    let host = obj.get("host").and_then(Value::as_str).unwrap_or("");
    let port = obj.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
    let username = obj.get("username").and_then(Value::as_str);
    let password = obj.get("password").and_then(Value::as_str);
    let url = proxy_url_for_custom(protocol, host, port, username, password)?;
    Ok(url
        .strip_prefix("socks5://")
        .map(|rest| format!("socks5h://{rest}"))
        .unwrap_or(url))
}

static ROTATE_CURSOR: AtomicUsize = AtomicUsize::new(0);

/// Resolve the concrete egress target for an outbound request. For `rotate`
/// picks the next enabled pool candidate on every call.
pub(crate) fn resolve_egress_target(settings: &AccountSettings) -> Result<EgressTarget, String> {
    let Some(proxy) = &settings.proxy else {
        return Ok(EgressTarget::System);
    };
    match proxy.get("source").and_then(Value::as_str) {
        Some("direct") => Ok(EgressTarget::Direct),
        Some("pool") => {
            let id = proxy.get("proxyId").and_then(Value::as_str).unwrap_or("");
            crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}")))
                .map_err(|e| e)?
                .map(EgressTarget::Proxy)
                .ok_or_else(|| "proxy pool reference resolved to system default".to_owned())
        }
        Some("custom") => custom_object_url(proxy)
            .map(EgressTarget::Proxy)
            .map_err(|e| e.to_string()),
        Some("rotate") => {
            let all = proxy.get("all").and_then(Value::as_bool).unwrap_or(true);
            let ids: Vec<&str> = proxy
                .get("proxyIds")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let mut urls: Vec<String> = Vec::new();
            if all {
                for entry in crate::proxy_pool::read_entries()
                    .into_iter()
                    .filter(|e| e.enabled)
                {
                    urls.push(crate::proxy_pool::entry_url(&entry));
                }
            } else {
                for id in ids {
                    if id.contains("://") {
                        urls.push(id.to_owned());
                    } else {
                        let bare = id.strip_prefix("pool:").unwrap_or(id);
                        if let Ok(Some(url)) =
                            crate::proxy_pool::resolve_proxy(Some(&format!("pool:{bare}")))
                        {
                            urls.push(url);
                        }
                    }
                }
            }
            if urls.is_empty() {
                return Err("rotate proxy pool has no usable entries".to_owned());
            }
            let pick = ROTATE_CURSOR.fetch_add(1, AtomicOrd::Relaxed) % urls.len();
            Ok(EgressTarget::Proxy(urls[pick].clone()))
        }
        _ => Ok(EgressTarget::System),
    }
}

/// Human-readable proxy summary for list cells and proxy dialog.
pub(crate) fn proxy_display(settings: &AccountSettings) -> Value {
    let Some(proxy) = &settings.proxy else {
        return Value::Null;
    };
    let mut out = proxy.as_object().cloned().unwrap_or_default();
    let (label, error) = match proxy.get("source").and_then(Value::as_str) {
        Some("direct") => ("直连".to_owned(), Value::Null),
        Some("pool") => {
            let id = proxy.get("proxyId").and_then(Value::as_str).unwrap_or("");
            let desc = crate::proxy_pool::describe_proxy(Some(&format!("pool:{id}")));
            let err = match crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}"))) {
                Ok(_) => Value::Null,
                Err(e) => Value::String(e),
            };
            (format!("代理池 · {desc}"), err)
        }
        Some("rotate") => {
            let all = proxy.get("all").and_then(Value::as_bool).unwrap_or(true);
            let label = if all {
                "代理池轮询 · 全部启用条目".to_owned()
            } else {
                let n = proxy
                    .get("proxyIds")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len);
                format!("代理池轮询 · {n} 个条目")
            };
            (label, Value::Null)
        }
        Some("custom") => {
            let host = proxy.get("host").and_then(Value::as_str).unwrap_or("");
            let port = proxy.get("port").and_then(Value::as_u64).unwrap_or(0);
            if host.is_empty() {
                (
                    proxy
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("自定义代理")
                        .to_owned(),
                    Value::Null,
                )
            } else {
                (format!("自定义 · {host}:{port}"), Value::Null)
            }
        }
        _ => ("系统代理".to_owned(), Value::Null),
    };
    // Mirror config fields in `config` so both A2A `{config:{...}}` readers and
    // flat `{source,...}` readers find the same values.
    let mut config = serde_json::Map::new();
    for key in [
        "source",
        "proxyId",
        "all",
        "proxyIds",
        "protocol",
        "host",
        "port",
        "username",
        "password",
        "nonDirect",
        "url",
    ] {
        if let Some(v) = proxy.get(key) {
            config.insert(key.to_owned(), v.clone());
        }
    }
    // Legacy AIGX `mode/url/pool_id/...` mirrors so existing proxy cells/forms keep
    // reading the same shape.
    match proxy.get("source").and_then(Value::as_str) {
        Some("direct") => {
            out.insert("mode".to_owned(), json!("direct"));
        }
        Some("pool") => {
            out.insert("mode".to_owned(), json!("pool"));
            if let Some(id) = proxy.get("proxyId") {
                out.insert("pool_id".to_owned(), id.clone());
            }
        }
        Some("rotate") => {
            out.insert("mode".to_owned(), json!("round-robin"));
        }
        Some("custom") => {
            out.insert("mode".to_owned(), json!("custom"));
            if let Some(url) = proxy.get("url") {
                out.insert("url".to_owned(), url.clone());
            } else if let (Some(host), Some(port)) = (
                proxy.get("host").and_then(Value::as_str),
                proxy.get("port").and_then(Value::as_u64),
            ) {
                let scheme = proxy
                    .get("protocol")
                    .and_then(Value::as_str)
                    .unwrap_or("http");
                out.insert("url".to_owned(), json!(format!("{scheme}://{host}:{port}")));
            }
        }
        _ => {
            out.insert("mode".to_owned(), json!("system"));
        }
    }
    out.insert("config".to_owned(), Value::Object(config));
    out.insert("label".to_owned(), Value::String(label));
    out.insert("error".to_owned(), error);
    Value::Object(out)
}

/// Decrypt non-empty `balanceQuery` secret fields from the sealed book for a
/// server-side `usage.query` call. Never exposed to browser responses.
pub(crate) fn balance_secret_values(
    store: &FileStore,
    data_dir: &std::path::Path,
    account_id: &str,
    tenant_id: &str,
) -> Option<Value> {
    let book = store.get::<Book>(KEY).ok().flatten()?;
    let account = book
        .accounts
        .iter()
        .find(|a| a.id == account_id && a.tenant_id == tenant_id)?;
    let env = account.settings.balance_query.secret_envelope.as_deref()?;
    let plain = crate::crypto::secret::unseal_secret(env, data_dir).ok()?;
    let v: Value = serde_json::from_str(&plain).ok()?;
    let mut out = serde_json::Map::new();
    for key in ["accessToken", "password", "token"] {
        if let Some(val) = v.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            out.insert(key.to_owned(), Value::String(val.to_owned()));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

/// Translate the legacy flat limiter rules (`token` / `request` / `low_balance`)
/// into A2A-style limiter groups so existing accounts keep working while the
/// backend evaluates `limiter_groups`. The original rule is kept under
/// `legacy` for lossless round-trip serialization.
fn legacy_limiters_to_groups(value: &Value) -> anyhow::Result<Vec<Value>> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let arr = value
        .as_array()
        .ok_or_else(|| bad("limiters", "limiters must be an array or null"))?;
    if arr.len() > 32 {
        return Err(bad("limiters", "at most 32 limiter rules"));
    }
    let mut groups = Vec::new();
    for rule in arr {
        let obj = rule
            .as_object()
            .ok_or_else(|| bad("limiters", "each limiter rule must be an object"))?;
        let kind = obj
            .get("kind")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("limiters.kind", "kind is required"))?;
        let threshold = obj
            .get("threshold")
            .and_then(Value::as_f64)
            .filter(|t| t.is_finite() && *t >= 0.0)
            .ok_or_else(|| {
                bad(
                    "limiters.threshold",
                    "threshold must be a non-negative number",
                )
            })?;
        let window_seconds = obj
            .get("window_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let condition = match kind {
            "token" | "request" => {
                let metric = if kind == "token" {
                    "tokens"
                } else {
                    "requests"
                };
                json!({
                    "join": "or",
                    "sourceId": "local",
                    "models": [],
                    "metric": metric,
                    "comparison": "gte",
                    "threshold": threshold,
                    "window": {
                        "reset": "rolling",
                        "seconds": window_seconds.clamp(60, 86_400),
                    },
                })
            }
            "low_balance" => json!({
                "join": "or",
                "sourceId": "account",
                "models": [],
                "metric": "remaining",
                "comparison": "lte",
                "threshold": threshold,
            }),
            _ => {
                return Err(bad(
                    "limiters.kind",
                    "kind must be token|request|low_balance",
                ))
            }
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("legacy-limiter");
        let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let mut group = json!({
            "id": id,
            "enabled": enabled,
            "action": "skip",
            "target": "account",
            "conditions": [condition],
            "legacy": rule.clone(),
        });
        if let Some(cond) = obj.get("condition").and_then(Value::as_str) {
            group["legacyCondition"] = json!(cond);
        }
        groups.push(group);
    }
    Ok(groups)
}

/// Project `limiter_groups` back into the legacy flat rule list read by the
/// existing limiter UI (`account.limiters`). Groups created from legacy rules
/// round-trip verbatim; native A2A groups are rendered best-effort.
pub(crate) fn legacy_limiters_view(groups: &[Value]) -> Value {
    let mut rules = Vec::new();
    for group in groups {
        if let Some(legacy) = group.get("legacy") {
            rules.push(legacy.clone());
            continue;
        }
        let enabled = group
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if let Some(conds) = group.get("conditions").and_then(Value::as_array) {
            for (index, cond) in conds.iter().enumerate() {
                let metric = cond
                    .get("metric")
                    .and_then(Value::as_str)
                    .unwrap_or("tokens");
                let (kind, window_seconds) = match metric {
                    "requests" => ("request", 3600u64),
                    "remaining" | "used" | "remaining_percent" | "used_percent" => {
                        ("low_balance", 0u64)
                    }
                    _ => ("token", 3600u64),
                };
                let threshold = cond.get("threshold").and_then(Value::as_f64).unwrap_or(0.0);
                rules.push(json!({
                    "id": format!(
                        "grp-{}-{index}",
                        group.get("id").and_then(Value::as_str).unwrap_or("limiter")
                    ),
                    "enabled": enabled,
                    "kind": kind,
                    "threshold": threshold,
                    "window_seconds": window_seconds,
                }));
            }
        }
    }
    Value::Array(rules)
}

fn validate_limiter_groups(value: &Value) -> anyhow::Result<Vec<Value>> {
    let arr = value
        .as_array()
        .ok_or_else(|| bad("limiterGroups", "must be an array"))?;
    if arr.len() > 32 || value.to_string().len() > 64 * 1024 {
        return Err(bad(
            "limiterGroups",
            "too many limiter groups or payload too large",
        ));
    }
    for group in arr {
        let obj = group
            .as_object()
            .ok_or_else(|| bad("limiterGroups", "each group must be an object"))?;
        if let Some(action) = obj.get("action") {
            let a = action
                .as_str()
                .ok_or_else(|| bad("limiterGroups.action", "action must be string"))?;
            if !matches!(a, "skip" | "deprioritize" | "disable") {
                return Err(bad(
                    "limiterGroups.action",
                    "action must be skip|deprioritize|disable",
                ));
            }
        }
        if let Some(target) = obj.get("target") {
            let t = target
                .as_str()
                .ok_or_else(|| bad("limiterGroups.target", "target must be string"))?;
            if !matches!(t, "models" | "account") {
                return Err(bad("limiterGroups.target", "target must be models|account"));
            }
        }
        if let Some(enabled) = obj.get("enabled") {
            if !enabled.is_boolean() {
                return Err(bad("limiterGroups.enabled", "enabled must be boolean"));
            }
        }
        if let Some(conds) = obj.get("conditions") {
            let carr = conds
                .as_array()
                .ok_or_else(|| bad("limiterGroups.conditions", "conditions must be array"))?;
            if carr.len() > 32 || carr.iter().any(|c| !c.is_object()) {
                return Err(bad(
                    "limiterGroups.conditions",
                    "at most 32 condition objects",
                ));
            }
        }
    }
    Ok(arr.clone())
}

struct BalanceSecrets {
    access_token: String,
    password: String,
    token: String,
}

impl Default for BalanceSecrets {
    fn default() -> Self {
        Self {
            access_token: String::new(),
            password: String::new(),
            token: String::new(),
        }
    }
}

impl ProviderAccounts<'_> {
    fn load_balance_secrets(&self, b: &BalanceQuerySettings) -> BalanceSecrets {
        let Some(env) = b.secret_envelope.as_deref() else {
            return BalanceSecrets::default();
        };
        let Ok(plain) = crate::crypto::secret::unseal_secret(env, &self.data_dir) else {
            return BalanceSecrets::default();
        };
        let Ok(v) = serde_json::from_str::<Value>(&plain) else {
            return BalanceSecrets::default();
        };
        BalanceSecrets {
            access_token: v
                .get("accessToken")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            password: v
                .get("password")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            token: v
                .get("token")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        }
    }

    /// Pure-ish validation/preparation of a `SettingsPatch` against `prior`.
    /// Seals any new balance secrets with `self.seal`; never touches the store
    /// book so callers can run it before creating an account or inside a patch.
    pub(crate) fn prepare_settings_patch(
        &self,
        prior: &AccountSettings,
        patch: &SettingsPatch,
    ) -> anyhow::Result<(AccountSettings, Option<bool>, Vec<&'static str>)> {
        let mut next = prior.clone();
        let mut changed: Vec<&'static str> = Vec::new();

        if let Some(v) = &patch.proxy {
            next.proxy = normalize_proxy(v)?;
            changed.push("proxy");
        }
        if let Some(v) = &patch.max_concurrent {
            next.max_concurrent = u32_in(v, "maxConcurrent", 0, 999)?;
            changed.push("maxConcurrent");
        }
        if let Some(v) = &patch.max_rpm {
            next.max_rpm = u32_in(v, "maxRpm", 0, 100_000)?;
            changed.push("maxRpm");
        }
        if let Some(v) = &patch.rpm_wait_seconds {
            next.rpm_wait_seconds = u32_in(v, "rpmWaitSeconds", 0, 300)?;
            changed.push("rpmWaitSeconds");
        }
        if let Some(v) = &patch.user_agent {
            let s = v
                .as_str()
                .ok_or_else(|| bad("userAgent", "userAgent must be a string"))?;
            if s.chars().count() > 512 || s.contains(['\r', '\n', '\0']) {
                return Err(bad(
                    "userAgent",
                    "userAgent must be <=512 chars without CR/LF",
                ));
            }
            next.user_agent = s.to_owned();
            changed.push("userAgent");
        }
        if let Some(v) = &patch.allow_route_skip {
            next.allow_route_skip = v
                .as_bool()
                .ok_or_else(|| bad("allowRouteSkip", "allowRouteSkip must be boolean"))?;
            changed.push("allowRouteSkip");
        }
        if let Some(v) = &patch.priority {
            next.priority = u32_in(v, "priority", 0, 1000)?;
            changed.push("priority");
        }
        if let Some(v) = &patch.usage_query {
            let mut q = if v.is_null() {
                UsageQuerySettings::default()
            } else {
                next.usage_query.clone()
            };
            if !v.is_null() {
                let m = v
                    .as_object()
                    .ok_or_else(|| bad("usageQuery", "usageQuery must be an object or null"))?;
                for k in m.keys() {
                    if ![
                        "enabled",
                        "interval",
                        "interval_seconds",
                        "retries",
                        "retry_count",
                        "timeoutSeconds",
                        "timeout_seconds",
                        "scheduleMode",
                        "schedule_mode",
                        "credential_mode",
                        "credential_value",
                        "low_balance_threshold",
                    ]
                    .contains(&k.as_str())
                    {
                        return Err(bad("usageQuery", format!("unknown usageQuery field {k}")));
                    }
                }
                if let Some(b) = m.get("enabled") {
                    q.enabled = b
                        .as_bool()
                        .ok_or_else(|| bad("usageQuery.enabled", "must be bool"))?;
                }
                let interval_val = m.get("interval").or_else(|| m.get("interval_seconds"));
                if let Some(n) = interval_val {
                    let raw = n
                        .as_u64()
                        .ok_or_else(|| bad("usageQuery.interval", "interval must be integer"))?;
                    if raw == 0 {
                        // Legacy callers express "disabled" as interval=0.
                        if m.get("enabled").is_none() {
                            q.enabled = false;
                        }
                        if q.enabled {
                            return Err(bad("usageQuery.interval", "interval must be 30..=86400"));
                        }
                        q.interval = prior.usage_query.interval.clamp(30, 86_400);
                    } else {
                        q.enabled = true;
                        q.interval = u64_in(n, "usageQuery.interval", 30, 86_400)?;
                    }
                }
                if let Some(n) = m.get("retries").or_else(|| m.get("retry_count")) {
                    q.retries = u32_in(n, "usageQuery.retries", 0, 10)?;
                }
                if let Some(n) = m.get("timeoutSeconds").or_else(|| m.get("timeout_seconds")) {
                    q.timeout_seconds = u64_in(n, "usageQuery.timeoutSeconds", 15, 180)?;
                }
                if let Some(sm) = m.get("scheduleMode").or_else(|| m.get("schedule_mode")) {
                    let s = sm
                        .as_str()
                        .ok_or_else(|| bad("usageQuery.scheduleMode", "must be string"))?;
                    if !matches!(s, "global" | "fixed") {
                        return Err(bad("usageQuery.scheduleMode", "must be global|fixed"));
                    }
                    q.schedule_mode = s.to_owned();
                }
                if let Some(cm) = m.get("credential_mode") {
                    let s = cm
                        .as_str()
                        .ok_or_else(|| bad("usageQuery.credential_mode", "must be string"))?;
                    if s.chars().count() > 128 || s.chars().any(char::is_control) {
                        return Err(bad("usageQuery.credential_mode", "invalid credential mode"));
                    }
                }
                if let Some(cv) = m.get("credential_value") {
                    if cv.is_null() || cv.as_str() == Some("") {
                        let mut bq = next.balance_query.clone();
                        bq.has_access_token = false;
                        bq.has_password = false;
                        bq.has_token = false;
                        bq.secret_envelope = None;
                        next.balance_query = bq;
                    } else {
                        let secret = cv.as_str().ok_or_else(|| {
                            bad("usageQuery.credential_value", "must be string or null")
                        })?;
                        if secret.len() > 8192 || secret.contains('\0') {
                            return Err(bad(
                                "usageQuery.credential_value",
                                "secret value too long or invalid",
                            ));
                        }
                        let mut bq = next.balance_query.clone();
                        let mut secrets = self.load_balance_secrets(&bq);
                        secrets.token = secret.to_owned();
                        bq.has_token = true;
                        let plain = json!({
                            "accessToken": secrets.access_token,
                            "password": secrets.password,
                            "token": secrets.token,
                        })
                        .to_string();
                        bq.secret_envelope = Some(self.seal(&plain)?);
                        next.balance_query = bq;
                    }
                }
                if let Some(lb) = m.get("low_balance_threshold") {
                    if lb.is_null() || lb.as_str() == Some("") {
                        next.low_balance = None;
                    } else {
                        let threshold = lb.as_f64().ok_or_else(|| {
                            bad("usageQuery.low_balance_threshold", "must be number or null")
                        })?;
                        if !threshold.is_finite() || threshold < 0.0 {
                            return Err(bad(
                                "usageQuery.low_balance_threshold",
                                "must be finite and >= 0",
                            ));
                        }
                        next.low_balance = Some(json!({ "mode": "skip", "threshold": threshold }));
                    }
                }
            }
            next.usage_query = q;
            changed.push("usageQuery");
        }
        if let Some(v) = &patch.balance_query {
            if v.is_null() {
                next.balance_query = BalanceQuerySettings::default();
            } else {
                let m = v
                    .as_object()
                    .ok_or_else(|| bad("balanceQuery", "balanceQuery must be an object or null"))?;
                let mut bq = next.balance_query.clone();
                let mut secrets = self.load_balance_secrets(&bq);
                if let Some(s) = opt_string_field(m, &["scheme"], 64, "balanceQuery.scheme")? {
                    bq.scheme = s;
                }
                if let Some(s) =
                    opt_string_field(m, &["userId", "user_id"], 128, "balanceQuery.userId")?
                {
                    bq.user_id = s;
                }
                if let Some(s) = opt_string_field(m, &["username"], 256, "balanceQuery.username")? {
                    bq.username = s;
                }
                for (keys, slot, flag) in [
                    (
                        &["accessToken", "access_token"][..],
                        &mut secrets.access_token,
                        &mut bq.has_access_token,
                    ),
                    (
                        &["password"][..],
                        &mut secrets.password,
                        &mut bq.has_password,
                    ),
                    (&["token"][..], &mut secrets.token, &mut bq.has_token),
                ] {
                    for key in keys {
                        if let Some(val) = m.get(*key) {
                            if val.is_null() || val.as_str() == Some("") {
                                slot.clear();
                            } else {
                                let s = val.as_str().ok_or_else(|| {
                                    bad("balanceQuery", "secret fields must be string or null")
                                })?;
                                if s.len() > 8192 || s.contains('\0') {
                                    return Err(bad(
                                        "balanceQuery",
                                        "secret value too long or invalid",
                                    ));
                                }
                                *slot = s.to_owned();
                            }
                            break;
                        }
                    }
                    *flag = !slot.is_empty();
                }
                if secrets.access_token.is_empty()
                    && secrets.password.is_empty()
                    && secrets.token.is_empty()
                {
                    bq.secret_envelope = None;
                } else {
                    let plain = json!({
                        "accessToken": secrets.access_token,
                        "password": secrets.password,
                        "token": secrets.token,
                    })
                    .to_string();
                    bq.secret_envelope = Some(self.seal(&plain)?);
                }
                next.balance_query = bq;
            }
            changed.push("balanceQuery");
        }
        if let Some(v) = &patch.limiter_groups {
            next.limiter_groups = validate_limiter_groups(v)?;
            changed.push("limiterGroups");
        }
        if let Some(v) = &patch.limiters {
            let groups = legacy_limiters_to_groups(v)?;
            next.limiter_groups = validate_limiter_groups(&Value::Array(groups))?;
            changed.push("limiters");
        }
        if let Some(v) = &patch.low_balance {
            if v.is_null() {
                next.low_balance = None;
            } else {
                let m = v
                    .as_object()
                    .ok_or_else(|| bad("lowBalance", "lowBalance must be object or null"))?;
                let mode = m.get("mode").and_then(Value::as_str).unwrap_or("");
                if !matches!(mode, "off" | "skip" | "disable") {
                    return Err(bad("lowBalance.mode", "mode must be off|skip|disable"));
                }
                if let Some(t) = m.get("threshold") {
                    if !t.as_f64().is_some_and(f64::is_finite) {
                        return Err(bad("lowBalance.threshold", "threshold must be a number"));
                    }
                }
                next.low_balance = Some(v.clone());
            }
            changed.push("lowBalance");
        }

        let mut enabled_effect = None;
        if let Some(v) = &patch.enabled {
            let b = v
                .as_bool()
                .ok_or_else(|| bad("enabled", "enabled must be boolean"))?;
            enabled_effect = Some(b);
            changed.push("enabled");
            next.desired_enabled = Some(b);
        }
        Ok((next, enabled_effect, changed))
    }

    /// Atomic account-level PATCH: label/group + all persisted settings +
    /// optional enabled/disable status transition in one `Book` transaction.
    pub(crate) fn apply_account_patch(
        &self,
        tenant_id: &str,
        account_id: &str,
        expected_revision: u64,
        actor: String,
        label: Option<String>,
        group: Option<String>,
        patch: SettingsPatch,
        now_ms: u64,
    ) -> anyhow::Result<AccountView> {
        anyhow::ensure!(
            label.is_some() || group.is_some() || !patch.is_empty(),
            Refusal::Input
        );
        anyhow::ensure!(
            valid_tenant(tenant_id)
                && canonical_uuid(account_id)
                && expected_revision != 0
                && actor_valid(&actor),
            Refusal::Input
        );
        let normalized_label = match label {
            Some(raw) => {
                let t = raw.trim();
                if t.is_empty() {
                    Some(None)
                } else {
                    anyhow::ensure!(valid_account_label(t), Refusal::Input);
                    Some(Some(t.to_owned()))
                }
            }
            None => None,
        };
        let normalized_group = match group {
            Some(raw) => {
                let t = raw.trim();
                if t.is_empty() {
                    Some(None)
                } else {
                    anyhow::ensure!(valid_account_label(t), Refusal::Input);
                    Some(Some(t.to_owned()))
                }
            }
            None => None,
        };
        let before = self.get(account_id, now_ms)?;
        anyhow::ensure!(before.tenant_id == tenant_id, Refusal::NotFound);
        let (next_settings, enabled_effect, changed) =
            self.prepare_settings_patch(&before.settings, &patch)?;

        let tenant = tenant_id.to_owned();
        let account_id_owned = account_id.to_owned();
        let book = self
            .store
            .mutate_with_replace_writes::<Book, _>(KEY, move |prior| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                book.expire_pending(now_ms);
                let idx = book
                    .accounts
                    .iter()
                    .position(|a| a.id == account_id_owned)
                    .ok_or(Refusal::NotFound)?;
                {
                    let account = &mut book.accounts[idx];
                    anyhow::ensure!(
                        account.tenant_id == tenant
                            && account.revision == expected_revision
                            && account.status != Status::Revoked,
                        Refusal::Conflict
                    );
                    if let Some(l) = &normalized_label {
                        account.label = l.clone();
                    }
                    if let Some(g) = &normalized_group {
                        account.group = g.clone();
                    }
                    account.settings = next_settings;
                    if let Some(want_enabled) = enabled_effect {
                        match (account.status, want_enabled) {
                            (Status::Active, false) if account.credential.is_some() => {
                                account.status = Status::Disabled;
                                account.settings.desired_enabled = None;
                            }
                            (Status::Disabled, true) if account.credential.is_some() => {
                                account.status = Status::Active;
                                account.settings.desired_enabled = None;
                            }
                            (Status::PendingLogin, _) => {
                                // Book::validate requires PendingLogin -> credential None;
                                // keep `desired_enabled` so login completion applies it.
                            }
                            _ => {}
                        }
                    } else if account.status != Status::PendingLogin {
                        account.settings.desired_enabled = None;
                    }
                    account.revision = account.revision.checked_add(1).ok_or(Refusal::Capacity)?;
                    account.updated_at_ms = now_ms;
                }
                let became_disabled = book.accounts[idx].status == Status::Disabled;
                if became_disabled {
                    book.cancel_pending_sessions(&account_id_owned, SessionPhase::Cancelled);
                } else {
                    let new_rev = book.accounts[idx].revision;
                    for s in book.sessions.values_mut() {
                        if s.account_id == account_id_owned && s.phase == SessionPhase::Pending {
                            s.expected_revision = new_rev;
                        }
                    }
                }
                book.ensure_groups()?;
                let account = &book.accounts[idx];
                let mut changed_names = changed;
                if normalized_label.is_some() {
                    changed_names.push("label");
                }
                if normalized_group.is_some() {
                    changed_names.push("group");
                }
                let (audit_key, event) = audit_event(
                    account,
                    &actor,
                    "settings_updated",
                    json!({ "fields": changed_names }),
                );
                book.validate()?;
                Ok((book, vec![(audit_key, event)]))
            })?;
        let account = book
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .ok_or(Refusal::NotFound)?;
        Ok(AccountView::from_book(&book, account, now_ms))
    }
}

/// Evaluate limiter groups against optional balance + local time (UTC or
/// configured offset). Only conditions whose inputs are actually observable
/// (`schedule` time windows, and `remaining`/`used` numeric balance thresholds
/// when a balance reading exists) participate in hit decisions; unknown metrics
/// stay false rather than fabricating a reading.
pub(crate) fn evaluate_limiter_groups(
    groups: &[Value],
    balance: Option<f64>,
    now_ms: u64,
) -> (Vec<Value>, bool) {
    let mut states = Vec::with_capacity(groups.len());
    let mut blocking = false;
    for (index, group) in groups.iter().enumerate() {
        let obj = group.as_object();
        let enabled = obj
            .and_then(|o| o.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let action = obj
            .and_then(|o| o.get("action"))
            .and_then(Value::as_str)
            .unwrap_or("skip");
        let target = obj
            .and_then(|o| o.get("target"))
            .and_then(Value::as_str)
            .unwrap_or("account");
        let hit = if enabled {
            group_hit(group, balance, now_ms)
        } else {
            false
        };
        if hit && matches!(action, "skip" | "disable") {
            blocking = true;
        }
        states.push(json!({
            "group_index": index,
            "enabled": enabled,
            "hit": hit,
            "action": action,
            "target": target,
        }));
    }
    (states, blocking)
}

fn group_hit(group: &Value, balance: Option<f64>, now_ms: u64) -> bool {
    let conds: Vec<&Value> = group
        .get("conditions")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_default();
    if conds.is_empty() {
        return false;
    }
    let mut acc: Option<bool> = None;
    for cond in conds {
        let join = cond.get("join").and_then(Value::as_str).unwrap_or("and");
        let v = condition_hit(cond, balance, now_ms);
        acc = Some(match acc {
            None => v,
            Some(prev) if join == "or" => prev || v,
            Some(prev) => prev && v,
        });
    }
    acc.unwrap_or(false)
}

fn condition_hit(cond: &Value, balance: Option<f64>, now_ms: u64) -> bool {
    if let Some(schedule) = cond.get("schedule").filter(|s| s.is_object()) {
        let in_window = schedule_in_window(schedule, now_ms);
        return match schedule
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("allow")
        {
            "exclude" => !in_window,
            _ => in_window,
        };
    }
    let metric = cond.get("metric").and_then(Value::as_str).unwrap_or("");
    if matches!(metric, "remaining" | "used") {
        if let Some(b) = balance {
            let threshold = cond.get("threshold").and_then(Value::as_f64).unwrap_or(0.0);
            return match cond
                .get("comparison")
                .and_then(Value::as_str)
                .unwrap_or("lt")
            {
                "lte" => b <= threshold,
                "gte" => b >= threshold,
                _ => b < threshold,
            };
        }
    }
    false
}

fn schedule_in_window(schedule: &Value, now_ms: u64) -> bool {
    let offset_min = schedule
        .get("utcOffsetMinutes")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let shifted = now_ms as i64 + offset_min * 60_000;
    let dt = chrono::DateTime::from_timestamp_millis(shifted).unwrap_or_else(chrono::Utc::now);
    let weekday = chrono::Datelike::weekday(&dt).number_from_monday();
    let days_ok = match schedule.get("days").and_then(Value::as_array) {
        Some(arr) if !arr.is_empty() => arr.iter().any(|d| d.as_u64() == Some(weekday as u64)),
        _ => true,
    };
    if !days_ok {
        return false;
    }
    let minute_of_day = chrono::Timelike::hour(&dt) * 60 + chrono::Timelike::minute(&dt);
    let parse_hm = |s: &str| -> Option<u32> {
        let (h, m) = s.split_once(':')?;
        let h: u32 = h.parse().ok()?;
        let m: u32 = m.parse().ok()?;
        if h < 24 && m < 60 {
            Some(h * 60 + m)
        } else {
            None
        }
    };
    match schedule.get("ranges").and_then(Value::as_array) {
        Some(ranges) if !ranges.is_empty() => ranges.iter().any(|r| {
            let start = r
                .get("start")
                .and_then(Value::as_str)
                .and_then(parse_hm)
                .unwrap_or(0);
            let end = r
                .get("end")
                .and_then(Value::as_str)
                .and_then(parse_hm)
                .unwrap_or(1440);
            if start <= end {
                minute_of_day >= start && minute_of_day < end
            } else {
                // Overnight window e.g. 22:00 -> 06:00.
                minute_of_day >= start || minute_of_day < end
            }
        }),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::source_match::source_locks::Lock;

    fn fixture() -> (tempfile::TempDir, std::sync::Arc<FileStore>, String) {
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        let lock: Lock = serde_json::from_value(json!({
            "id": "agent2api-wasm-settings",
            "version": "0.1.0",
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "a".repeat(64),
            "archive_sha256": "b".repeat(64),
            "archive_bytes": 12,
        }))
        .unwrap();
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema":1,"entries":[lock.clone()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let view = accounts
            .create_plugin_bound(
                CreateInput {
                    tenant_id: None,
                    channel_id: String::new(),
                    provider: "agent2api-wasm-settings".to_owned(),
                    source_lock: lock,
                    pre_enroll_account_id: None,
                },
                None,
                "admin-test".to_owned(),
                1_000,
            )
            .unwrap();
        (dir, store, view.id().to_owned())
    }

    #[test]
    fn patch_applies_atomically_one_revision_bump_and_roundtrips() {
        let (dir, store, id) = fixture();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let before = accounts.get(&id, 2_000).unwrap();
        let p = SettingsPatch {
            proxy: Some(
                json!({"source":"custom","protocol":"socks5","host":"127.0.0.1","port":1080,"username":"u","password":"p"}),
            ),
            max_concurrent: Some(json!(4)),
            max_rpm: Some(json!(120)),
            user_agent: Some(json!("custom-ua/2.0")),
            usage_query: Some(json!({"interval":300,"retries":5})),
            limiter_groups: Some(json!([{
                "enabled": true, "action": "skip", "target": "account",
                "conditions": [{"metric":"remaining","comparison":"lt","threshold":10}]
            }])),
            ..SettingsPatch::default()
        };
        let after = accounts
            .apply_account_patch(
                before.tenant_id(),
                &id,
                before.usage_revision(),
                "admin-test".to_owned(),
                Some("号A".to_owned()),
                Some("组1".to_owned()),
                p,
                2_100,
            )
            .unwrap();
        assert_eq!(after.usage_revision(), before.usage_revision() + 1);
        let v = serde_json::to_value(&after).unwrap();
        assert_eq!(v["label"], json!("号A"));
        assert_eq!(v["group"], json!("组1"));
        assert_eq!(v["maxConcurrent"], json!(4));
        assert_eq!(v["max_concurrent"], json!(4));
        assert_eq!(v["maxRpm"], json!(120));
        assert_eq!(v["userAgent"], json!("custom-ua/2.0"));
        assert_eq!(v["proxy"]["source"], json!("custom"));
        assert_eq!(v["proxy"]["config"]["host"], json!("127.0.0.1"));
        assert_eq!(v["usageQuery"]["interval"], json!(300));
        assert_eq!(v["usageQuery"]["retries"], json!(5));
        assert_eq!(v["usageQuery"]["timeoutSeconds"], json!(60));
        assert_eq!(v["limiterGroups"].as_array().map(Vec::len), Some(1));
        assert_eq!(v["enabled"], json!(false));

        let clear_p = SettingsPatch {
            proxy: Some(Value::Null),
            ..SettingsPatch::default()
        };
        let cleared = accounts
            .apply_account_patch(
                before.tenant_id(),
                &id,
                after.usage_revision(),
                "admin-test".to_owned(),
                None,
                None,
                clear_p,
                2_200,
            )
            .unwrap();
        let cv = serde_json::to_value(&cleared).unwrap();
        assert!(cv["proxy"].is_null());

        let err = accounts
            .apply_account_patch(
                before.tenant_id(),
                &id,
                before.usage_revision(),
                "admin-test".to_owned(),
                Some("stale".to_owned()),
                None,
                SettingsPatch::default(),
                2_300,
            )
            .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<Refusal>(),
            Some(Refusal::Conflict)
        ));
    }

    #[test]
    fn legacy_account_without_settings_deserializes_with_defaults() {
        let (dir, store, id) = fixture();
        let mut raw: Value = store.get(KEY).unwrap().unwrap();
        for acct in raw["accounts"].as_array_mut().unwrap() {
            acct.as_object_mut().unwrap().remove("settings");
        }
        store.put(KEY, &raw).unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let v = serde_json::to_value(accounts.get(&id, 2_000).unwrap()).unwrap();
        assert_eq!(v["maxConcurrent"], json!(0));
        assert_eq!(v["rpmWaitSeconds"], json!(60));
        assert_eq!(v["usageQuery"]["interval"], json!(600));
        assert_eq!(v["usageQuery"]["retries"], json!(3));
        assert!(v["proxy"].is_null());
    }

    #[test]
    fn settings_validation_rejects_bad_values_with_typed_errors() {
        let (dir, store, id) = fixture();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let view = accounts.get(&id, 2_000).unwrap();

        let bad_conc = SettingsPatch {
            max_concurrent: Some(json!(1000)),
            ..SettingsPatch::default()
        };
        let e = accounts
            .prepare_settings_patch(&view.settings, &bad_conc)
            .unwrap_err();
        let se = e.downcast_ref::<SettingsError>().unwrap();
        assert_eq!(se.field, "maxConcurrent");
        assert!(!se.unprocessable);

        let bad_ua = SettingsPatch {
            user_agent: Some(json!("a\r\nX-Injected: 1")),
            ..SettingsPatch::default()
        };
        assert!(accounts
            .prepare_settings_patch(&view.settings, &bad_ua)
            .is_err());

        let clash = SettingsPatch {
            proxy: Some(json!({"source":"clash","listenerUid":"abc"})),
            ..SettingsPatch::default()
        };
        let e = accounts
            .prepare_settings_patch(&view.settings, &clash)
            .unwrap_err();
        assert!(e.downcast_ref::<SettingsError>().unwrap().unprocessable);

        let missing_pool = SettingsPatch {
            proxy: Some(json!({"source":"pool","proxyId":"missing-item-xyz-999"})),
            ..SettingsPatch::default()
        };
        let e = accounts
            .prepare_settings_patch(&view.settings, &missing_pool)
            .unwrap_err();
        assert!(e.downcast_ref::<SettingsError>().unwrap().unprocessable);

        let bad_interval = SettingsPatch {
            usage_query: Some(json!({"interval":10})),
            ..SettingsPatch::default()
        };
        assert!(accounts
            .prepare_settings_patch(&view.settings, &bad_interval)
            .is_err());
    }

    #[test]
    fn enabled_false_on_pending_survives_login_and_toggles_active() {
        let (dir, store, id) = fixture();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let v0 = accounts.get(&id, 2_000).unwrap();
        let disabled_patch = SettingsPatch {
            enabled: Some(json!(false)),
            ..SettingsPatch::default()
        };
        let v1 = accounts
            .apply_account_patch(
                v0.tenant_id(),
                &id,
                v0.usage_revision(),
                "admin-test".to_owned(),
                None,
                None,
                disabled_patch,
                2_050,
            )
            .unwrap();
        assert_eq!(v1.status(), Status::PendingLogin);

        let completed = accounts
            .complete_login_direct(
                v0.tenant_id(),
                &id,
                RevisionPin {
                    revision: v1.usage_revision(),
                    generation: v1.generation(),
                },
                CredentialMaterial::new("tok-secret-1"),
                None,
                2_100,
            )
            .unwrap();
        assert_eq!(completed.status(), Status::Disabled);
        assert!(completed.credential_present());
        assert_eq!(completed.dispatch.reason, "account_disabled");

        let en = SettingsPatch {
            enabled: Some(json!(true)),
            ..SettingsPatch::default()
        };
        let active = accounts
            .apply_account_patch(
                v0.tenant_id(),
                &id,
                completed.usage_revision(),
                "admin-test".to_owned(),
                None,
                None,
                en,
                2_200,
            )
            .unwrap();
        assert_eq!(active.status(), Status::Active);
        assert!(active.dispatch_eligible());

        let dis = SettingsPatch {
            enabled: Some(json!(false)),
            ..SettingsPatch::default()
        };
        let disabled = accounts
            .apply_account_patch(
                v0.tenant_id(),
                &id,
                active.usage_revision(),
                "admin-test".to_owned(),
                None,
                None,
                dis,
                2_300,
            )
            .unwrap();
        assert_eq!(disabled.status(), Status::Disabled);
        assert!(!disabled.dispatch_eligible());
    }

    #[test]
    fn limiter_groups_balance_and_schedule_conditions() {
        let groups = vec![json!({
            "enabled": true, "action": "skip", "target": "account",
            "conditions": [{"metric":"remaining","comparison":"lt","threshold":10}]
        })];
        let (states, blocked) = evaluate_limiter_groups(&groups, Some(5.0), 1_000_000);
        assert_eq!(states[0]["hit"], json!(true));
        assert!(blocked);
        let (_, blocked2) = evaluate_limiter_groups(&groups, Some(50.0), 1_000_000);
        assert!(!blocked2);

        let midnight = chrono::DateTime::parse_from_rfc3339("2026-01-05T02:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let sched = vec![json!({
            "enabled": true, "action": "skip", "target": "account",
            "conditions": [{
                "metric": "time_window",
                "schedule": { "mode": "allow", "days": [1,2,3,4,5], "ranges": [{"start":"01:00","end":"03:00"}] }
            }]
        })];
        let (_, b_hit) = evaluate_limiter_groups(&sched, None, midnight);
        assert!(b_hit);
        let outside = midnight + 3 * 3_600_000;
        let (_, b_out) = evaluate_limiter_groups(&sched, None, outside);
        assert!(!b_out);
    }
}
