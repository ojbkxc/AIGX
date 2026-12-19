//! Deny-by-default permission policy for every supported plugin family.
//!
//! The policy is produced from A2A manifests (`pack.json`, `wasm.json`,
//! `@agent2api-task-plugin` header) and checked in two places: worker-local
//! method gating and parent-side host-call authorization. Network helpers only
//! validate URLs; callers must re-check every redirect hop and resolve DNS
//! before connecting.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use url::Url;

use super::PluginFamily;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyError(pub String);

impl PolicyError {
    fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PolicyError {}

/// Provider/collector capabilities recognized by the pinned A2A baseline
/// (documented in `provider-plugins.md` and `collector-plugins.md`).
pub const PROVIDER_CAPABILITIES: &[&str] = &[
    "http.v1",
    "http.timeout.v1",
    "http.account-origin.v1",
    "websocket.v1",
    "chat.stream.v1",
    "resources.v1",
    "resources.inbound-images.v1",
    "resources.fetch-public.v1",
    "accounts.cas.v1",
    "accounts.identity.v1",
    "catalog.v1",
    "catalog.accounts.v1",
    "login.forms.v1",
    "login.interaction.v1",
    "login.callback.v1",
    "login.device.v1",
    "login.sms.v1",
    "login.sms.alicom4.v1",
    "login.captcha.aliyun.v1",
    "login.captcha.geetest.v1",
    "login.captcha.alicom4.v1",
    "login.managed.v1",
    "login.loopback.v1",
    "verification.claim.v1",
    "verification.account.v1",
    "tasks.v1",
    "desktop.launch.v1",
    "settings.v1",
    "settings.schema.v1",
    "clock.v1",
    "random.v1",
    "locks.v1",
    "state.v1",
    "sessions.v1",
    "runtime.platform.v1",
    "runtime.architecture.v1",
    "runtime.install_root.v1",
    "runtime.version.v1",
    "runtime.client-fingerprint.v1",
    "request.context.v1",
    "client_headers.v1",
    "images.v1",
    "errors.v1",
    "protocol.convert.v1",
    // v3.5.x-era capabilities retained so older packages are diagnosed at
    // host-call time instead of being misclassified as unknown.
    "checkin.rolling.v1",
    "native.helpers.v1",
    "login.desktop.chatglm.v1",
    "http.catpaw-turn.v1",
    "claim.doubao-tasks.v1",
    "http.managed-task.v1",
    "http.codearts-session.v1",
    "login.codearts.v1",
    "credential.codearts-refresh.v1",
    "credentials.legacy-import.v1",
    "desktop.credentials.v1",
    "http.doubao-turn.v1",
    "crypto.deepseek-pow.v1",
    "crypto.monkeycode-cap.v1",
    "resources.cookie-file.v1",
    "credential.kiro-external-refresh.v1",
];

pub const COLLECTOR_CAPABILITIES: &[&str] = &[
    "collector.fs.v1",
    "collector.sqlite.v1",
    "clock.v1",
    "runtime.platform.v1",
];

const SHARED_HOST_SUFFIXES: &[&str] = &[
    "com.cn",
    "net.cn",
    "org.cn",
    "co.uk",
    "org.uk",
    "ac.uk",
    "github.io",
    "gitlab.io",
    "workers.dev",
    "vercel.app",
    "netlify.app",
    "pages.dev",
    "amazonaws.com",
    "aliyuncs.com",
    "azurewebsites.net",
    "appspot.com",
    "herokuapp.com",
    "cloudfront.net",
    "googleusercontent.com",
    "firebaseapp.com",
    "web.app",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OriginRule {
    Exact { host: String, port: u16 },
    SingleLevelWildcard { suffix: String },
}

impl OriginRule {
    /// Parse `https://host[:port]` or controlled `https://*.example.com`.
    pub fn parse(raw: &str) -> Result<Self, PolicyError> {
        let raw = raw.trim();
        if raw.is_empty() || raw.len() > 512 {
            return Err(PolicyError::new("origin is empty or too long"));
        }
        if !raw.starts_with("https://") {
            return Err(PolicyError::new(
                "provider origins must use https:// scheme",
            ));
        }
        if let Some(after) = raw.strip_prefix("https://*.") {
            if after.is_empty()
                || after.contains('/')
                || after.contains('?')
                || after.contains('#')
                || after.contains(':')
                || after.contains('@')
                || after.contains('*')
            {
                return Err(PolicyError::new(
                    "wildcard origin only permits default port and no path/userinfo",
                ));
            }
            let suffix = normalize_host(after)?;
            validate_wildcard_suffix(&suffix)?;
            return Ok(Self::SingleLevelWildcard { suffix });
        }
        let url = Url::parse(raw).map_err(|_| PolicyError::new("origin URL is malformed"))?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !(url.path().is_empty() || url.path() == "/")
        {
            return Err(PolicyError::new(
                "origin must be scheme://host[:port] without path, userinfo, query or fragment",
            ));
        }
        let host_raw = url
            .host_str()
            .ok_or_else(|| PolicyError::new("origin misses host"))?;
        let host = normalize_host(host_raw)?;
        if host.starts_with("*.") {
            return Err(PolicyError::new(
                "wildcard origin must be handled as *.<domain> without port",
            ));
        }
        if host.contains('*') {
            return Err(PolicyError::new("wildcard origin must be *.<domain>"));
        }
        if is_blocked_host_name(&host) {
            return Err(PolicyError::new(
                "origin host is local, private or reserved",
            ));
        }
        if is_wildcard_shared_suffix(&host) {
            return Err(PolicyError::new(
                "origin host is a shared multi-tenant suffix",
            ));
        }
        let port = url.port().unwrap_or(443);
        Ok(Self::Exact { host, port })
    }

    pub fn matches(&self, host: &str, port: u16) -> bool {
        match self {
            Self::Exact {
                host: expected,
                port: expected_port,
            } => expected == host && *expected_port == port,
            Self::SingleLevelWildcard { suffix } => {
                port == 443
                    && host
                        .strip_suffix(&format!(".{suffix}"))
                        .is_some_and(|prefix| {
                            !prefix.is_empty()
                                && !prefix.contains('.')
                                && !prefix.contains(':')
                                && host != suffix
                        })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RootBase {
    Home,
    AppConfig,
    AppData,
    LocalAppData,
    EnvOrHome,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RootRule {
    pub base: RootBase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_rel: Option<String>,
    pub rel: String,
}

impl RootRule {
    fn from_manifest(value: &serde_json::Value) -> Result<Self, PolicyError> {
        let obj = value
            .as_object()
            .ok_or_else(|| PolicyError::new("allowed_roots entries must be objects"))?;
        let base = match obj.get("base").and_then(|v| v.as_str()) {
            Some("home") => RootBase::Home,
            Some("app_config") => RootBase::AppConfig,
            Some("app_data") => RootBase::AppData,
            Some("local_app_data") => RootBase::LocalAppData,
            Some("env_or_home") => RootBase::EnvOrHome,
            _ => return Err(PolicyError::new("unknown allowed_roots base")),
        };
        let rel = obj
            .get("rel")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        validate_rel_path(&rel)?;
        let env = obj.get("env").and_then(|v| v.as_str()).map(str::to_string);
        if let Some(name) = &env {
            validate_env_name(name)?;
        }
        if base == RootBase::EnvOrHome && env.is_none() {
            return Err(PolicyError::new(
                "env_or_home root requires an environment variable name",
            ));
        }
        let fallback_rel = obj
            .get("fallbackRel")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        if let Some(fallback) = &fallback_rel {
            validate_rel_path(fallback)?;
        }
        Ok(Self {
            base,
            env,
            fallback_rel,
            rel,
        })
    }
}

/// Permission envelope carried by a validated manifest or task header.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionPolicy {
    pub family: PluginFamily,
    pub capabilities: BTreeSet<String>,
    pub origins: Vec<OriginRule>,
    pub task_domains: Vec<String>,
    pub allowed_roots: Vec<RootRule>,
    pub notify: bool,
    pub captcha: bool,
    pub memory_mib: Option<usize>,
    pub concurrency: Option<usize>,
    /// Provider id declared by `pack.json` (`providers[0].id`). Used for
    /// provider-specific capability restrictions and provider-scoped host
    /// state/settings/locks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    /// Native helper ids declared by `wasm.json` (`helpers`). Only permitted
    /// together with `native.helpers.v1`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub helpers: Vec<String>,
}

impl PermissionPolicy {
    pub fn empty(family: PluginFamily) -> Self {
        Self {
            family,
            capabilities: BTreeSet::new(),
            origins: Vec::new(),
            task_domains: Vec::new(),
            allowed_roots: Vec::new(),
            notify: false,
            captcha: false,
            memory_mib: None,
            concurrency: None,
            provider_id: None,
            helpers: Vec::new(),
        }
    }

    pub fn allows_capability(&self, capability: &str) -> bool {
        self.capabilities.contains(capability)
    }

    /// Provider id for provider-family policies, falling back to the declared
    /// provider metadata when absent.
    pub fn provider_id(&self) -> Option<&str> {
        self.provider_id.as_deref()
    }

    pub fn has_helper(&self, helper: &str) -> bool {
        self.helpers.iter().any(|item| item == helper)
    }

    /// Build a provider (agent/web) policy from `pack.json` and `wasm.json`.
    pub fn provider_from_manifests(
        pack: &serde_json::Value,
        wasm: &serde_json::Value,
    ) -> Result<Self, PolicyError> {
        let category = pack
            .get("provider_category")
            .and_then(|v| v.as_str())
            .unwrap_or("agent");
        let family = match category {
            "agent" => PluginFamily::AgentWasm,
            "web" => PluginFamily::WebWasm,
            _ => return Err(PolicyError::new("unsupported provider category")),
        };
        if pack.get("protocol").and_then(|v| v.as_u64()) != Some(1) {
            return Err(PolicyError::new("provider pack protocol must be 1"));
        }
        if pack.get("ui").is_some() {
            return Err(PolicyError::new("provider packages must not carry ui"));
        }
        let providers = pack
            .get("providers")
            .and_then(|v| v.as_array())
            .ok_or_else(|| PolicyError::new("provider pack misses providers array"))?;
        if providers.len() != 1 {
            return Err(PolicyError::new(
                "provider package must declare exactly one provider",
            ));
        }
        let provider_id = providers[0]
            .get("id")
            .and_then(|value| value.as_str())
            .filter(|id| !id.is_empty() && id.len() <= 128 && !id.chars().any(char::is_control))
            .ok_or_else(|| PolicyError::new("provider pack misses a valid provider id"))?
            .to_string();
        let wasm_obj = wasm
            .as_object()
            .ok_or_else(|| PolicyError::new("wasm.json must be an object"))?;
        if wasm_obj.get("abi").and_then(|v| v.as_u64()) != Some(1) {
            return Err(PolicyError::new("wasm.json abi must be 1"));
        }
        let requires = string_array(wasm_obj.get("requires"), 64, "requires")?;
        validate_provider_capabilities(&requires)?;
        let helpers = string_array(wasm_obj.get("helpers"), 16, "helpers")?;
        validate_provider_helpers(&provider_id, &requires, &helpers)?;
        let origin_strings = string_array(wasm_obj.get("origins"), 64, "origins")?;
        let mut origins = Vec::with_capacity(origin_strings.len());
        for raw in &origin_strings {
            let rule = OriginRule::parse(raw)?;
            if origins.contains(&rule) {
                return Err(PolicyError::new("duplicate origin in wasm.json"));
            }
            origins.push(rule);
        }
        let memory_mib = wasm_obj
            .get("memory_mib")
            .and_then(|v| v.as_u64())
            .map(|value| value as usize);
        if memory_mib.is_some_and(|mib| !(8..=256).contains(&mib)) {
            return Err(PolicyError::new("memory_mib must be within 8..=256"));
        }
        let concurrency = wasm_obj
            .get("concurrency")
            .and_then(|v| v.as_u64())
            .map(|value| value as usize);
        if concurrency.is_some_and(|value| !(1..=1_024).contains(&value)) {
            return Err(PolicyError::new("concurrency must be within 1..=1024"));
        }
        Ok(Self {
            family,
            capabilities: requires.into_iter().collect(),
            origins,
            task_domains: Vec::new(),
            allowed_roots: Vec::new(),
            notify: false,
            captcha: false,
            memory_mib,
            concurrency,
            provider_id: Some(provider_id),
            helpers,
        })
    }

    /// Build a local collector policy: zero network, four read-only capabilities.
    pub fn collector_from_manifests(
        pack: &serde_json::Value,
        wasm: &serde_json::Value,
    ) -> Result<Self, PolicyError> {
        if pack.get("category").and_then(|v| v.as_str()) != Some("local_collector") {
            return Err(PolicyError::new(
                "collector pack category must be local_collector",
            ));
        }
        if pack.get("protocol").and_then(|v| v.as_u64()) != Some(1) {
            return Err(PolicyError::new("collector protocol must be 1"));
        }
        if pack.get("ui").is_some() {
            return Err(PolicyError::new("collector packages must not carry ui"));
        }
        let wasm_obj = wasm
            .as_object()
            .ok_or_else(|| PolicyError::new("wasm.json must be an object"))?;
        if wasm_obj.get("abi").and_then(|v| v.as_u64()) != Some(1) {
            return Err(PolicyError::new("collector wasm.json abi must be 1"));
        }
        let origins = string_array(wasm_obj.get("origins"), 0, "origins")?;
        if !origins.is_empty() {
            return Err(PolicyError::new(
                "collector packages cannot declare origins",
            ));
        }
        let requires = string_array(wasm_obj.get("requires"), 4, "requires")?;
        for capability in &requires {
            if !COLLECTOR_CAPABILITIES.contains(&capability.as_str()) {
                return Err(PolicyError::new(format!(
                    "unsupported collector capability: {capability}"
                )));
            }
        }
        let roots = wasm_obj
            .get("allowed_roots")
            .and_then(|v| v.as_array())
            .ok_or_else(|| PolicyError::new("collector wasm.json misses allowed_roots"))?;
        if roots.is_empty() || roots.len() > 64 {
            return Err(PolicyError::new(
                "collector allowed_roots must contain 1..=64 entries",
            ));
        }
        let mut allowed_roots = Vec::with_capacity(roots.len());
        for root in roots {
            allowed_roots.push(RootRule::from_manifest(root)?);
        }
        let memory_mib = wasm_obj
            .get("memory_mib")
            .and_then(|v| v.as_u64())
            .map(|value| value as usize);
        if memory_mib.is_some_and(|mib| !(8..=256).contains(&mib)) {
            return Err(PolicyError::new("memory_mib must be within 8..=256"));
        }
        Ok(Self {
            family: PluginFamily::LocalCollector,
            capabilities: requires.into_iter().collect(),
            origins: Vec::new(),
            task_domains: Vec::new(),
            allowed_roots,
            notify: false,
            captcha: false,
            memory_mib,
            concurrency: Some(1),
            provider_id: None,
            helpers: Vec::new(),
        })
    }

    /// Build a QuickJS task policy from the `permissions` object in the
    /// `@agent2api-task-plugin` header.
    pub fn task_from_permissions(permissions: &serde_json::Value) -> Result<Self, PolicyError> {
        let obj = permissions
            .as_object()
            .ok_or_else(|| PolicyError::new("task permissions must be an object"))?;
        if obj
            .keys()
            .any(|key| !matches!(key.as_str(), "domains" | "notify" | "captcha"))
        {
            return Err(PolicyError::new(
                "task permissions only allow domains, notify and captcha",
            ));
        }
        let domains_raw = string_array(obj.get("domains"), 32, "domains")?;
        let mut domains = Vec::with_capacity(domains_raw.len());
        for raw in &domains_raw {
            let normalized = normalize_task_domain(raw)?;
            if domains.contains(&normalized) {
                return Err(PolicyError::new("duplicate task domain"));
            }
            domains.push(normalized);
        }
        let notify = optional_bool(obj.get("notify"), "notify")?;
        let captcha = optional_bool(obj.get("captcha"), "captcha")?;
        Ok(Self {
            family: PluginFamily::QuickJsTask,
            capabilities: BTreeSet::new(),
            origins: Vec::new(),
            task_domains: domains,
            allowed_roots: Vec::new(),
            notify,
            captcha,
            memory_mib: Some(32),
            concurrency: Some(1),
            provider_id: None,
            helpers: Vec::new(),
        })
    }

    /// Authorize a provider host HTTP request URL. Redirects are not followed
    /// automatically; each redirect target must be authorized again.
    pub fn authorize_provider_url(&self, raw: &str) -> Result<Url, PolicyError> {
        if !self.family.is_wasm_provider() {
            return Err(PolicyError::new("network is not allowed for this family"));
        }
        if !self.capabilities.contains("http.v1") {
            return Err(PolicyError::new("plugin did not declare http.v1"));
        }
        let url = Url::parse(raw.trim()).map_err(|_| PolicyError::new("invalid request URL"))?;
        if url.scheme() != "https" {
            return Err(PolicyError::new("provider requests must use https"));
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(PolicyError::new("URL must not embed credentials"));
        }
        let host_raw = url
            .host_str()
            .ok_or_else(|| PolicyError::new("request URL misses host"))?;
        let host = normalize_host(host_raw)?;
        if is_blocked_host_name(&host) {
            return Err(PolicyError::new("request host is local or private"));
        }
        let port = url.port().unwrap_or(443);
        if self.origins.iter().any(|rule| rule.matches(&host, port)) {
            Ok(url)
        } else {
            Err(PolicyError::new("request URL is outside declared origins"))
        }
    }

    /// Authorize a QuickJS task HTTP request URL against `domains`.
    pub fn authorize_task_url(&self, raw: &str) -> Result<Url, PolicyError> {
        if self.family != PluginFamily::QuickJsTask {
            return Err(PolicyError::new("task domain policy used for other family"));
        }
        let url = Url::parse(raw.trim()).map_err(|_| PolicyError::new("invalid request URL"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(PolicyError::new("task requests only allow http/https"));
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(PolicyError::new("URL must not embed credentials"));
        }
        let host_raw = url
            .host_str()
            .ok_or_else(|| PolicyError::new("request URL misses host"))?;
        let host = normalize_host(host_raw)?;
        if is_blocked_host_name(&host) {
            return Err(PolicyError::new(
                "task request to local/private host denied",
            ));
        }
        if self.task_domains.is_empty() {
            return Err(PolicyError::new("plugin declares no allowed domains"));
        }
        let matched = self.task_domains.iter().any(|pattern| {
            if pattern == "*" {
                true
            } else if let Some(suffix) = pattern.strip_prefix("*.") {
                host == suffix || host.ends_with(&format!(".{suffix}"))
            } else {
                host == *pattern
            }
        });
        if matched {
            Ok(url)
        } else {
            Err(PolicyError::new(
                "task request host is outside domains whitelist",
            ))
        }
    }

    /// Resolve `allowed_roots` against explicit base directories. Wildcard
    /// segments expand one directory level only; symlinks are never followed.
    pub fn resolve_roots(&self, env: &RootEnvironment, extra: &[PathBuf]) -> Vec<PathBuf> {
        let mut output = Vec::new();
        for rule in &self.allowed_roots {
            let bases = env.base_dirs(rule);
            for base in bases {
                expand_root(&base, &rule.rel, &mut output);
                if output.len() >= 256 {
                    output.truncate(256);
                    return output;
                }
            }
        }
        for path in extra {
            if path.is_absolute() && !output.contains(path) {
                output.push(path.clone());
            }
        }
        output
    }
}

impl Default for PermissionPolicy {
    fn default() -> Self {
        Self::empty(PluginFamily::AgentWasm)
    }
}

/// Explicit directory inputs for collector root resolution. Reading process
/// environment variables is centralized here and never exposed to plugins.
#[derive(Clone, Debug, Default)]
pub struct RootEnvironment {
    pub home: Option<PathBuf>,
    pub app_config: Vec<PathBuf>,
    pub app_data: Vec<PathBuf>,
    pub local_app_data: Vec<PathBuf>,
    pub env: BTreeMap<String, String>,
}

impl RootEnvironment {
    pub fn from_process() -> Self {
        let env_value = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let home = env_value("HOME").or_else(|| env_value("USERPROFILE"));
        let mut env = BTreeMap::new();
        // Only well-known root variables are snapshotted; plugin-declared
        // env_or_home names are looked up on demand in `lookup_env`.
        for name in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
        ] {
            if let Ok(value) = std::env::var(name) {
                env.insert(name.to_string(), value);
            }
        }
        let app_config = cfg_app_config(&home, &env);
        let local_app_data = cfg_local_app_data(&home, &env);
        Self {
            home,
            app_config: app_config.clone(),
            app_data: app_config,
            local_app_data,
            env,
        }
    }

    fn base_dirs(&self, rule: &RootRule) -> Vec<PathBuf> {
        match rule.base {
            RootBase::Home => self.home.clone().into_iter().collect(),
            RootBase::AppConfig | RootBase::AppData => self.app_config.clone(),
            RootBase::LocalAppData => self.local_app_data.clone(),
            RootBase::EnvOrHome => {
                if let Some(name) = &rule.env {
                    if let Some(value) = self.env.get(name).map(String::as_str) {
                        let path = PathBuf::from(value);
                        if path.is_absolute() {
                            return vec![path];
                        }
                    }
                    if let Ok(value) = std::env::var(name) {
                        let path = PathBuf::from(value);
                        if path.is_absolute() {
                            return vec![path];
                        }
                    }
                }
                let Some(home) = self.home.clone() else {
                    return Vec::new();
                };
                match rule.fallback_rel.as_deref() {
                    Some(rel) if !rel.is_empty() => vec![join_rel(&home, rel)],
                    _ => vec![home],
                }
            }
        }
    }
}

fn cfg_app_config(home: &Option<PathBuf>, env: &BTreeMap<String, String>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(windows)]
    {
        if let Some(path) = env.get("APPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(path));
        }
        if let Some(home) = home {
            dirs.push(home.join("AppData").join("Roaming"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = home {
            dirs.push(home.join("Library").join("Application Support"));
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(xdg) = env.get("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(xdg));
        }
        if let Some(home) = home {
            dirs.push(home.join(".config"));
        }
    }
    let _ = (home, env);
    dirs
}

fn cfg_local_app_data(home: &Option<PathBuf>, env: &BTreeMap<String, String>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(windows)]
    {
        if let Some(path) = env.get("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(path));
        }
        if let Some(home) = home {
            dirs.push(home.join("AppData").join("Local"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = home {
            dirs.push(home.join("Library").join("Application Support"));
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if let Some(xdg) = env.get("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(xdg));
        }
        if let Some(home) = home {
            dirs.push(home.join(".local").join("share"));
        }
    }
    let _ = (home, env);
    dirs
}

fn join_rel(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for segment in rel.split('/').filter(|s| !s.is_empty()) {
        out.push(segment);
    }
    out
}

fn expand_root(base: &Path, rel: &str, output: &mut Vec<PathBuf>) {
    let mut frontier = vec![base.to_path_buf()];
    for segment in rel.split('/').filter(|s| !s.is_empty()) {
        let mut next = Vec::new();
        for current in frontier {
            if segment == "*" {
                let Ok(entries) = std::fs::read_dir(&current) else {
                    continue;
                };
                for entry in entries.flatten() {
                    if next.len() + output.len() >= 256 {
                        break;
                    }
                    if entry
                        .file_type()
                        .is_ok_and(|file_type| file_type.is_dir() && !file_type.is_symlink())
                    {
                        next.push(entry.path());
                    }
                }
            } else {
                next.push(current.join(segment));
            }
            if next.len() + output.len() >= 256 {
                break;
            }
        }
        frontier = next;
        if frontier.is_empty() {
            return;
        }
    }
    for path in frontier {
        if !output.contains(&path) && output.len() < 256 {
            output.push(path);
        }
    }
}

fn string_array(
    value: Option<&serde_json::Value>,
    max: usize,
    field: &str,
) -> Result<Vec<String>, PolicyError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let rows = value
        .as_array()
        .ok_or_else(|| PolicyError::new(format!("{field} must be an array")))?;
    if rows.len() > max {
        return Err(PolicyError::new(format!("{field} has too many entries")));
    }
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let text = row
            .as_str()
            .ok_or_else(|| PolicyError::new(format!("{field} entries must be strings")))?;
        if text.is_empty() || text.len() > 512 {
            return Err(PolicyError::new(format!("{field} entry length is invalid")));
        }
        out.push(text.to_string());
    }
    Ok(out)
}

fn optional_bool(value: Option<&serde_json::Value>, field: &str) -> Result<bool, PolicyError> {
    match value {
        None | Some(serde_json::Value::Null) => Ok(false),
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        Some(_) => Err(PolicyError::new(format!("{field} must be a boolean"))),
    }
}

fn validate_provider_capabilities(requires: &[String]) -> Result<(), PolicyError> {
    let set: BTreeSet<&str> = requires.iter().map(String::as_str).collect();
    if set.len() != requires.len() {
        return Err(PolicyError::new("duplicate capability in requires"));
    }
    if requires.len() > PROVIDER_CAPABILITIES.len() {
        return Err(PolicyError::new("too many capabilities declared"));
    }
    for capability in requires {
        if !PROVIDER_CAPABILITIES.contains(&capability.as_str()) {
            return Err(PolicyError::new(format!(
                "unknown or unsupported capability: {capability}"
            )));
        }
    }
    let has = |name: &str| set.contains(name);
    for (capability, dependencies) in [
        ("http.timeout.v1", &["http.v1"][..]),
        (
            "http.account-origin.v1",
            &["http.v1", "accounts.cas.v1"][..],
        ),
        ("websocket.v1", &[][..]),
        ("resources.inbound-images.v1", &["resources.v1"][..]),
        ("resources.fetch-public.v1", &["resources.v1"][..]),
        ("settings.schema.v1", &["settings.v1"][..]),
        (
            "catalog.accounts.v1",
            &["catalog.v1", "accounts.cas.v1"][..],
        ),
        ("accounts.identity.v1", &["accounts.cas.v1"][..]),
        ("login.interaction.v1", &["login.forms.v1"][..]),
        ("login.sms.v1", &["login.forms.v1", "http.v1"][..]),
        ("login.device.v1", &["login.sms.v1"][..]),
        (
            "login.sms.alicom4.v1",
            &["login.sms.v1", "login.captcha.alicom4.v1"][..],
        ),
        ("login.loopback.v1", &["login.managed.v1"][..]),
        ("verification.claim.v1", &["verification.account.v1"][..]),
        ("tasks.v1", &["chat.stream.v1"][..]),
        ("desktop.launch.v1", &["accounts.cas.v1"][..]),
        ("request.context.v1", &["chat.stream.v1"][..]),
        (
            "desktop.credentials.v1",
            &["accounts.cas.v1", "login.forms.v1", "native.helpers.v1"][..],
        ),
        (
            "http.codearts-session.v1",
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "chat.stream.v1",
            ][..],
        ),
        ("login.codearts.v1", &["login.forms.v1", "sessions.v1"][..]),
        (
            "credential.codearts-refresh.v1",
            &["accounts.cas.v1", "accounts.identity.v1"][..],
        ),
        (
            "credentials.legacy-import.v1",
            &["accounts.cas.v1", "login.forms.v1"][..],
        ),
    ] {
        if has(capability) && dependencies.iter().any(|dep| !has(dep)) {
            return Err(PolicyError::new(format!(
                "capability {capability} misses a required dependency"
            )));
        }
    }
    if has("login.captcha.aliyun.v1")
        && !(has("login.managed.v1") || has("login.interaction.v1") || has("login.sms.v1"))
    {
        return Err(PolicyError::new(
            "login.captcha.aliyun.v1 requires one of login.managed/interaction/sms",
        ));
    }
    Ok(())
}

/// Provider-id and native-helper restrictions from the A2A manifest contract.
fn validate_provider_helpers(
    provider_id: &str,
    requires: &[String],
    helpers: &[String],
) -> Result<(), PolicyError> {
    let set: BTreeSet<&str> = requires.iter().map(String::as_str).collect();
    let has = |name: &str| set.contains(name);
    if !helpers.is_empty() && !has("native.helpers.v1") {
        return Err(PolicyError::new(
            "wasm.json helpers require native.helpers.v1",
        ));
    }
    for helper in helpers {
        if helper.is_empty()
            || helper.len() > 128
            || helper.chars().any(char::is_control)
            || !helper
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
        {
            return Err(PolicyError::new("wasm.json helper id is invalid"));
        }
        if let Some(rest) = helper.strip_prefix("desktop.credentials.") {
            let helper_provider = rest.strip_suffix(".v1").unwrap_or("");
            if helper_provider.is_empty() || helper_provider != provider_id {
                return Err(PolicyError::new(
                    "desktop.credentials helper does not match the provider",
                ));
            }
        }
    }
    for capability in [
        "http.codearts-session.v1",
        "login.codearts.v1",
        "credential.codearts-refresh.v1",
    ] {
        if has(capability) && provider_id != "codearts" {
            return Err(PolicyError::new(format!(
                "capability {capability} is only allowed for provider codearts"
            )));
        }
    }
    if has("credentials.legacy-import.v1")
        && !matches!(
            provider_id,
            "raccoon" | "autoclaw" | "autoclaw-intl" | "catpaw" | "workbuddy" | "workbuddy-intl"
        )
    {
        return Err(PolicyError::new(
            "credentials.legacy-import.v1 is not allowed for this provider",
        ));
    }
    if has("desktop.credentials.v1") {
        let expected = format!("desktop.credentials.{provider_id}.v1");
        if !helpers.iter().any(|helper| helper == &expected) {
            return Err(PolicyError::new(
                "desktop.credentials.v1 requires a provider-matching native helper",
            ));
        }
    }
    if helpers
        .iter()
        .any(|helper| helper == "desktop.refresh.raccoon.v1")
        && (provider_id != "raccoon" || !has("desktop.credentials.v1"))
    {
        return Err(PolicyError::new(
            "desktop.refresh.raccoon.v1 is only allowed for raccoon with desktop.credentials.v1",
        ));
    }
    Ok(())
}

fn normalize_host(raw: &str) -> Result<String, PolicyError> {
    let mut host = raw.trim().to_ascii_lowercase();
    if host.starts_with('[') && host.ends_with(']') {
        host = host[1..host.len() - 1].to_string();
    }
    if host.is_empty() || host.len() > 253 || host.contains('/') || host.contains('@') {
        return Err(PolicyError::new("host is malformed"));
    }
    if host.contains(':') {
        // IPv6 literal: only validate via parse; wildcard is never valid.
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(PolicyError::new("host is malformed"));
        }
        return Ok(host);
    }
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'*'))
    {
        return Err(PolicyError::new("host contains invalid characters"));
    }
    if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return Err(PolicyError::new("host labels are malformed"));
    }
    Ok(host)
}

fn is_blocked_host_name(host: &str) -> bool {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".lan")
        || host.ends_with(".home.arpa")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return crate::net_guard::is_forbidden_ip(ip);
    }
    !host.contains('.')
}

fn is_wildcard_shared_suffix(suffix: &str) -> bool {
    SHARED_HOST_SUFFIXES
        .iter()
        .any(|blocked| suffix == *blocked || suffix.ends_with(&format!(".{blocked}")))
}

fn validate_wildcard_suffix(suffix: &str) -> Result<(), PolicyError> {
    if suffix.is_empty() || suffix.len() > 253 || suffix.contains('*') || suffix.contains('/') {
        return Err(PolicyError::new("wildcard suffix is malformed"));
    }
    let labels: Vec<&str> = suffix.split('.').collect();
    if labels.len() < 2
        || labels.iter().any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err(PolicyError::new("wildcard suffix labels are invalid"));
    }
    if is_blocked_host_name(suffix) || is_wildcard_shared_suffix(suffix) {
        return Err(PolicyError::new(
            "wildcard origin suffix is local, private or shared",
        ));
    }
    Ok(())
}

fn normalize_task_domain(raw: &str) -> Result<String, PolicyError> {
    let text = raw.trim().to_ascii_lowercase();
    if text.is_empty() || text.len() > 253 || text.contains('/') || text.contains(':') {
        return Err(PolicyError::new("task domain is malformed"));
    }
    if text == "*" {
        return Ok(text);
    }
    let suffix = if let Some(rest) = text.strip_prefix("*.") {
        if rest.contains('*') {
            return Err(PolicyError::new("task domain wildcard must be *.<domain>"));
        }
        rest.to_string()
    } else {
        if text.contains('*') {
            return Err(PolicyError::new("task domain wildcard must be *.<domain>"));
        }
        text.clone()
    };
    if is_blocked_host_name(&suffix) {
        return Err(PolicyError::new("task domain is local or private"));
    }
    if suffix.split('.').any(|label| {
        label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return Err(PolicyError::new("task domain labels are invalid"));
    }
    Ok(text)
}

fn validate_rel_path(rel: &str) -> Result<(), PolicyError> {
    if rel.len() > 512 || rel.contains('\\') || rel.chars().any(char::is_control) {
        return Err(PolicyError::new(
            "root rel path contains invalid characters",
        ));
    }
    if rel.starts_with('/') || rel.ends_with('/') {
        return Err(PolicyError::new(
            "root rel path must be relative without leading/trailing slash",
        ));
    }
    let mut wildcards = 0;
    for segment in rel.split('/').filter(|s| !s.is_empty()) {
        if segment == "." || segment == ".." || segment.trim() != segment {
            return Err(PolicyError::new("root rel path must not contain . or .."));
        }
        if segment.contains('*') {
            if segment != "*" {
                return Err(PolicyError::new(
                    "root rel wildcard must be a whole single segment",
                ));
            }
            wildcards += 1;
        }
    }
    if wildcards > 1 {
        return Err(PolicyError::new(
            "root rel path allows at most one wildcard",
        ));
    }
    Ok(())
}

fn validate_env_name(name: &str) -> Result<(), PolicyError> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        || name.as_bytes()[0].is_ascii_digit()
    {
        return Err(PolicyError::new("root env name is malformed"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn provider_wasm(extra: serde_json::Value) -> serde_json::Value {
        let mut base = json!({
            "abi": 1,
            "requires": ["http.v1", "clock.v1", "runtime.platform.v1"],
            "origins": ["https://api.example.com", "https://*.example.org"],
            "memory_mib": 128,
            "concurrency": 8
        });
        if let (Some(target), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
            for (k, v) in extra {
                target.insert(k.clone(), v.clone());
            }
        }
        base
    }

    fn provider_pack(category: &str) -> serde_json::Value {
        json!({
            "id": "demo-provider",
            "version": "0.1.0",
            "protocol": 1,
            "provider_category": category,
            "providers": [{"id": "demo"}],
            "entry": {"wasm32-unknown-unknown": "demo.wasm"}
        })
    }

    #[test]
    fn provider_policy_allows_only_declared_https_origins() {
        let policy = PermissionPolicy::provider_from_manifests(
            &provider_pack("agent"),
            &provider_wasm(json!({})),
        )
        .unwrap();
        assert_eq!(policy.family, PluginFamily::AgentWasm);
        assert!(policy
            .authorize_provider_url("https://api.example.com/v1/chat")
            .is_ok());
        assert!(policy
            .authorize_provider_url("https://api.example.com:443")
            .is_ok());
        assert!(policy
            .authorize_provider_url("https://a.example.org/x")
            .is_ok());
        assert!(policy
            .authorize_provider_url("https://api.example.org/x")
            .is_ok());
        assert!(policy
            .authorize_provider_url("https://deep.a.example.org/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("https://example.org/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("http://api.example.com/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("https://api.example.com:8443/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("https://evil.example.com/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("https://api.example.com@evil.test/x")
            .is_err());
        assert!(policy
            .authorize_provider_url("https://127.0.0.1/x")
            .is_err());
        let web = PermissionPolicy::provider_from_manifests(
            &provider_pack("web"),
            &provider_wasm(json!({})),
        )
        .unwrap();
        assert_eq!(web.family, PluginFamily::WebWasm);
        assert!(PermissionPolicy::provider_from_manifests(
            &provider_pack("desktop"),
            &provider_wasm(json!({}))
        )
        .is_err());
    }

    #[test]
    fn origin_rules_reject_unsafe_wildcards_and_shared_suffixes() {
        for raw in [
            "http://api.example.com",
            "https://api.example.com/path",
            "https://api.example.com?x=1",
            "https://user:pass@api.example.com",
            "https://*.example.com:8443",
            "https://*.*.example.com",
            "https://*.github.io",
            "https://*.co.uk",
            "https://localhost",
            "https://127.0.0.1",
            "https://*.com",
        ] {
            assert!(OriginRule::parse(raw).is_err(), "should reject {raw}");
        }
        assert!(OriginRule::parse("https://*.example.com").is_ok());
    }

    #[test]
    fn provider_capabilities_reject_unknown_and_missing_dependencies() {
        let wasm = provider_wasm(json!({"requires": ["http.timeout.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({"requires": ["accounts.identity.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({"requires": ["made.up.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({"requires": ["login.interaction.v1", "login.forms.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
    }

    #[test]
    fn collector_policy_is_zero_network_and_four_capabilities() {
        let pack = json!({
            "id": "demo-collector",
            "version": "0.1.0",
            "category": "local_collector",
            "protocol": 1,
            "collector": {"id": "demo"}
        });
        let wasm = json!({
            "abi": 1,
            "requires": ["collector.fs.v1", "clock.v1", "runtime.platform.v1"],
            "allowed_roots": [
                {"base": "home", "rel": ".demo"},
                {"base": "env_or_home", "env": "DEMO_HOME", "fallbackRel": ".demo"},
                {"base": "app_config", "rel": "Demo/*/state"}
            ]
        });
        let policy = PermissionPolicy::collector_from_manifests(&pack, &wasm).unwrap();
        assert!(policy.allows_capability("collector.fs.v1"));
        assert!(!policy.allows_capability("http.v1"));
        assert!(policy
            .authorize_provider_url("https://example.com")
            .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "origins": ["https://example.com"], "allowed_roots": [{"base": "home"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["http.v1"], "allowed_roots": [{"base": "home"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "allowed_roots": [{"base": "home", "rel": "../escape"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "allowed_roots": [{"base": "home", "rel": "a/*/b/*"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "allowed_roots": []})
        )
        .is_err());
    }

    #[test]
    fn collector_roots_resolve_without_escaping_base() {
        let home = std::env::temp_dir().join(format!("aigx-policy-home-{}", std::process::id()));
        let _ = std::fs::create_dir_all(home.join(".demo"));
        let _ = std::fs::create_dir_all(home.join("nested"));
        let env = RootEnvironment {
            home: Some(home.clone()),
            ..Default::default()
        };
        let policy = PermissionPolicy {
            family: PluginFamily::LocalCollector,
            allowed_roots: vec![RootRule {
                base: RootBase::Home,
                env: None,
                fallback_rel: None,
                rel: ".demo".into(),
            }],
            ..PermissionPolicy::empty(PluginFamily::LocalCollector)
        };
        let roots = policy.resolve_roots(&env, &[]);
        assert_eq!(roots, vec![home.join(".demo")]);
        let extra = std::env::temp_dir().join("aigx-extra-root");
        let roots = policy.resolve_roots(&env, &[extra.clone(), PathBuf::from("relative")]);
        assert!(roots.contains(&home.join(".demo")));
        assert!(roots.contains(&extra));
        assert!(!roots.iter().any(|p| p == &PathBuf::from("relative")));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn task_permissions_enforce_domain_whitelist_and_privacy() {
        let policy = PermissionPolicy::task_from_permissions(&json!({
            "domains": ["api.example.com", "*.example.org", "*"],
            "notify": true,
            "captcha": false
        }))
        .unwrap();
        assert_eq!(policy.family, PluginFamily::QuickJsTask);
        assert!(!policy.allows_capability("any"));
        assert!(policy
            .authorize_task_url("https://api.example.com/a")
            .is_ok());
        assert!(policy.authorize_task_url("https://a.example.org/a").is_ok());
        assert!(policy.authorize_task_url("https://example.org/a").is_ok());
        assert!(policy.authorize_task_url("https://evil.test/a").is_ok()); // "*" allows public
        assert!(policy.authorize_task_url("http://127.0.0.1/a").is_err());
        assert!(policy.authorize_task_url("http://localhost/a").is_err());
        assert!(policy.authorize_task_url("http://10.0.0.1/a").is_err());
        assert!(policy.authorize_task_url("file:///etc/passwd").is_err());
        let narrow =
            PermissionPolicy::task_from_permissions(&json!({"domains": ["api.example.com"]}))
                .unwrap();
        assert!(narrow
            .authorize_task_url("https://api.example.com/a")
            .is_ok());
        assert!(narrow.authorize_task_url("https://evil.test/a").is_err());
        let empty = PermissionPolicy::task_from_permissions(&json!({})).unwrap();
        assert!(empty
            .authorize_task_url("https://api.example.com/a")
            .is_err());
        assert!(PermissionPolicy::task_from_permissions(&json!({"notify": "yes"})).is_err());
        assert!(
            PermissionPolicy::task_from_permissions(&json!({"domains": ["http://x.com"]})).is_err()
        );
        assert!(PermissionPolicy::task_from_permissions(&json!({"files": true})).is_err());
    }

    #[test]
    fn default_policy_denies_everything() {
        let policy = PermissionPolicy::default();
        assert!(!policy.allows_capability("http.v1"));
        assert!(policy
            .authorize_provider_url("https://api.example.com")
            .is_err());
        assert!(policy
            .authorize_task_url("https://api.example.com")
            .is_err());
    }

    fn original_pack(provider: &str) -> serde_json::Value {
        json!({
            "id": format!("agent2api-wasm-{provider}"),
            "version": "0.1.0-beta.1",
            "protocol": 1,
            "provider_category": "agent",
            "providers": [{"id": provider}],
            "entry": {"wasm32-unknown-unknown": "provider.wasm"}
        })
    }

    fn original_wasm(requires: &[&str], helpers: &[&str]) -> serde_json::Value {
        json!({
            "abi": 1,
            "requires": requires,
            "origins": ["https://example.com"],
            "memory_mib": 64,
            "concurrency": 8,
            "helpers": helpers
        })
    }

    #[test]
    fn original_agent2providers_manifests_validate() {
        let cases: Vec<(&str, Vec<&str>, Vec<&str>)> = vec![
            (
                "codearts",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "accounts.identity.v1",
                    "clock.v1",
                    "random.v1",
                    "locks.v1",
                    "state.v1",
                    "catalog.v1",
                    "catalog.accounts.v1",
                    "login.forms.v1",
                    "errors.v1",
                    "credential.codearts-refresh.v1",
                    "chat.stream.v1",
                    "request.context.v1",
                    "sessions.v1",
                    "http.codearts-session.v1",
                    "login.codearts.v1",
                ],
                vec![],
            ),
            (
                "loomy",
                vec![
                    "http.v1",
                    "accounts.cas.v1",
                    "accounts.identity.v1",
                    "locks.v1",
                    "clock.v1",
                    "random.v1",
                    "state.v1",
                    "catalog.v1",
                    "catalog.accounts.v1",
                    "chat.stream.v1",
                    "protocol.convert.v1",
                    "errors.v1",
                    "login.forms.v1",
                    "login.sms.v1",
                    "login.interaction.v1",
                    "images.v1",
                    "resources.v1",
                    "resources.fetch-public.v1",
                    "native.helpers.v1",
                    "desktop.credentials.v1",
                ],
                vec!["desktop.credentials.loomy.v1"],
            ),
            (
                "raccoon",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "accounts.identity.v1",
                    "clock.v1",
                    "random.v1",
                    "locks.v1",
                    "state.v1",
                    "catalog.v1",
                    "settings.v1",
                    "settings.schema.v1",
                    "runtime.platform.v1",
                    "runtime.architecture.v1",
                    "chat.stream.v1",
                    "errors.v1",
                    "login.forms.v1",
                    "login.interaction.v1",
                    "native.helpers.v1",
                    "desktop.credentials.v1",
                    "images.v1",
                    "resources.v1",
                    "resources.fetch-public.v1",
                    "credentials.legacy-import.v1",
                ],
                vec![
                    "desktop.credentials.raccoon.v1",
                    "desktop.refresh.raccoon.v1",
                ],
            ),
            (
                "workbuddy-intl",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "accounts.identity.v1",
                    "clock.v1",
                    "random.v1",
                    "locks.v1",
                    "state.v1",
                    "catalog.v1",
                    "chat.stream.v1",
                    "protocol.convert.v1",
                    "errors.v1",
                    "login.forms.v1",
                    "login.interaction.v1",
                    "native.helpers.v1",
                    "desktop.credentials.v1",
                    "images.v1",
                    "resources.v1",
                    "resources.fetch-public.v1",
                    "credentials.legacy-import.v1",
                ],
                vec!["desktop.credentials.workbuddy-intl.v1"],
            ),
            (
                "workbuddy",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "accounts.identity.v1",
                    "clock.v1",
                    "random.v1",
                    "locks.v1",
                    "state.v1",
                    "catalog.v1",
                    "chat.stream.v1",
                    "protocol.convert.v1",
                    "errors.v1",
                    "tasks.v1",
                    "login.forms.v1",
                    "login.interaction.v1",
                    "native.helpers.v1",
                    "desktop.credentials.v1",
                    "images.v1",
                    "resources.v1",
                    "resources.fetch-public.v1",
                    "credentials.legacy-import.v1",
                ],
                vec!["desktop.credentials.workbuddy.v1"],
            ),
        ];
        for (provider, requires, helpers) in cases {
            let policy = PermissionPolicy::provider_from_manifests(
                &original_pack(provider),
                &original_wasm(&requires, &helpers),
            )
            .unwrap_or_else(|error| panic!("{provider} manifest rejected: {error}"));
            assert_eq!(policy.provider_id(), Some(provider));
            assert_eq!(
                policy.helpers,
                helpers
                    .iter()
                    .map(|item| item.to_string())
                    .collect::<Vec<_>>()
            );
            for capability in requires {
                assert!(
                    policy.allows_capability(capability),
                    "{provider} {capability}"
                );
            }
        }
    }

    #[test]
    fn codearts_and_desktop_capabilities_are_provider_scoped() {
        let codearts_requires = [
            "http.v1",
            "http.timeout.v1",
            "accounts.cas.v1",
            "accounts.identity.v1",
            "chat.stream.v1",
            "credential.codearts-refresh.v1",
            "http.codearts-session.v1",
            "login.forms.v1",
            "sessions.v1",
            "login.codearts.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("codearts"),
            &original_wasm(&codearts_requires, &[])
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &original_wasm(&codearts_requires, &[])
        )
        .is_err());
        let missing_identity: Vec<&str> = codearts_requires
            .iter()
            .copied()
            .filter(|capability| *capability != "accounts.identity.v1")
            .collect();
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("codearts"),
            &original_wasm(&missing_identity, &[])
        )
        .is_err());

        let legacy_requires = [
            "accounts.cas.v1",
            "login.forms.v1",
            "credentials.legacy-import.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("raccoon"),
            &original_wasm(&legacy_requires, &[])
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("loomy"),
            &original_wasm(&legacy_requires, &[])
        )
        .is_err());

        let desktop_requires = [
            "accounts.cas.v1",
            "login.forms.v1",
            "native.helpers.v1",
            "desktop.credentials.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("loomy"),
            &original_wasm(&desktop_requires, &[])
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("loomy"),
            &original_wasm(&desktop_requires, &["desktop.credentials.raccoon.v1"])
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("loomy"),
            &original_wasm(&desktop_requires, &["desktop.credentials.loomy.v1"])
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("loomy"),
            &original_wasm(
                &["accounts.cas.v1", "login.forms.v1"],
                &["desktop.credentials.loomy.v1"]
            )
        )
        .is_err());
    }
}
