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

use super::manifest_declarations;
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

/// Provider (agent/web) capabilities recognized by the A2A v3.7.4 manifest
/// contract (`wasm/manifest.rs::CAPABILITIES`).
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
    "runtime.client-fingerprint.v1",
    "request.context.v1",
    "images.v1",
    "errors.v1",
    "protocol.convert.v1",
    "checkin.rolling.v1",
    "native.helpers.v1",
    "login.desktop.chatglm.v1",
    "http.catpaw-turn.v1",
    "claim.doubao-tasks.v1",
    "http.managed-task.v1",
    "http.codearts-session.v1",
    "login.codearts.v1",
    "desktop.credentials.v1",
    "http.doubao-turn.v1",
    "crypto.deepseek-pow.v1",
    "crypto.monkeycode-cap.v1",
    "crypto.pow.v1",
    "resources.cookie-file.v1",
    "credential.kiro-external-refresh.v1",
    "antigravity.acp.v1",
    // Retired upstream in v3.7.4 (`RETIRED_CAPABILITIES`); still recognized so
    // older packages are diagnosed at host-call time (fail-closed) instead of
    // being misclassified as unknown.
    "credential.codearts-refresh.v1",
    "credentials.legacy-import.v1",
];

/// Known A2A v3.7.6 capabilities (`wasm/manifest.rs::CAPABILITIES`) that require
/// a desktop-only host surface AIGX does not provide. They stay out of
/// `PROVIDER_CAPABILITIES` (never grantable, runtime stays fail-closed) and are
/// still rejected at manifest load — matching upstream's required-capability
/// policy — but diagnosed explicitly instead of reported as "unknown".
const DESKTOP_ONLY_UNSUPPORTED_CAPABILITIES: &[(&str, &str)] = &[
    (
        "login.webview-capture.v1",
        "requires an embedded desktop webview for web login capture, which AIGX's web host does not provide",
    ),
    (
        "desktop.credentials.declarative.v1",
        "requires declarative reading of local desktop client credential files, which AIGX's web host does not provide",
    ),
];

fn desktop_only_capability_error(capability: &str) -> Option<PolicyError> {
    DESKTOP_ONLY_UNSUPPORTED_CAPABILITIES
        .iter()
        .find(|(name, _)| *name == capability)
        .map(|(_, reason)| {
            PolicyError::new(format!(
                "capability {capability} is not supported on this host: {reason}; use a plugin version without this desktop-only capability"
            ))
        })
}

/// Top-level `wasm.json` fields accepted by A2A v3.7.4 `wasm/manifest.rs`.
const PROVIDER_WASM_FIELDS: &[&str] = &[
    "abi",
    "requires",
    "origins",
    "account_origin",
    "desktop_launch",
    "managed_login",
    "managed_task",
    "helpers",
    "memory_mib",
    "concurrency",
    "concurrency_hard_limit",
    "sanitize_rules",
    "verified",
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
        // Exact origins pin one concrete host, so registrable domains under a
        // shared suffix (e.g. api.trae.com.cn) are safe; only the bare shared
        // suffix itself stays rejected. Wildcard suffixes keep the strict
        // `is_wildcard_shared_suffix` check below.
        if SHARED_HOST_SUFFIXES.contains(&host.as_str()) {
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
        let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let label = obj.get("label").and_then(|v| v.as_str()).unwrap_or("");
        if kind.trim().is_empty() || label.trim().is_empty() {
            return Err(PolicyError::new(
                "allowed_roots entries require non-empty kind and label",
            ));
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
        if let Some(error) = wasm_obj
            .get("requires")
            .and_then(|value| value.as_array())
            .into_iter()
            .flatten()
            .filter_map(|item| item.as_str())
            .find_map(desktop_only_capability_error)
        {
            // Report the real host incompatibility before the generic
            // `PROVIDER_WASM_FIELDS` check rejects structured keys such as
            // `webview_capture` / `desktop_credentials` as unknown fields.
            return Err(error);
        }
        if wasm_obj
            .keys()
            .any(|key| !PROVIDER_WASM_FIELDS.contains(&key.as_str()))
        {
            return Err(PolicyError::new(
                "wasm.json contains an unknown permission field",
            ));
        }
        if wasm_obj.get("abi").and_then(|v| v.as_u64()) != Some(1) {
            return Err(PolicyError::new("wasm.json abi must be 1"));
        }
        let requires = string_array(
            wasm_obj.get("requires"),
            PROVIDER_CAPABILITIES.len(),
            "requires",
        )?;
        validate_provider_capabilities(&requires)?;
        let helpers = string_array(wasm_obj.get("helpers"), 8, "helpers")?;
        validate_provider_helpers(&provider_id, &requires, &helpers)?;
        let has = |name: &str| requires.iter().any(|capability| capability == name);

        // Structured declaration coupling (A2A v3.7.4 `wasm/manifest.rs`).
        let present = |key: &str| wasm_obj.get(key).filter(|value| !value.is_null()).is_some();
        let desktop_launch = present("desktop_launch");
        if has("desktop.launch.v1") != desktop_launch {
            return Err(PolicyError::new(
                "desktop.launch.v1 requires a matching desktop_launch declaration and vice versa",
            ));
        }
        if let Some(value) = wasm_obj.get("desktop_launch").filter(|v| !v.is_null()) {
            manifest_declarations::validate_desktop_launch(value)
                .map_err(|error| PolicyError::new(format!("invalid desktop_launch: {error}")))?;
        }
        let managed_login = present("managed_login");
        if has("login.managed.v1") != managed_login {
            return Err(PolicyError::new(
                "login.managed.v1 requires a matching managed_login declaration and vice versa",
            ));
        }
        if let Some(value) = wasm_obj.get("managed_login").filter(|v| !v.is_null()) {
            manifest_declarations::validate_managed_login(&provider_id, value)
                .map_err(|error| PolicyError::new(format!("invalid managed_login: {error}")))?;
            let loopback_declared = value
                .get("loopback_profiles")
                .and_then(|v| v.as_array())
                .is_some_and(|rows| !rows.is_empty())
                || value
                    .get("custom_loopback_profiles")
                    .and_then(|v| v.as_array())
                    .is_some_and(|rows| !rows.is_empty());
            if loopback_declared && !has("login.loopback.v1") {
                return Err(PolicyError::new(
                    "managed_login loopback profiles require login.loopback.v1",
                ));
            }
        }
        let account_origin =
            match wasm_obj.get("account_origin").filter(|v| !v.is_null()) {
                Some(value) => Some(manifest_declarations::parse_account_origin(value).map_err(
                    |error| PolicyError::new(format!("invalid account_origin: {error}")),
                )?),
                None => None,
            };
        if has("http.account-origin.v1") != account_origin.is_some() {
            return Err(PolicyError::new(
                "http.account-origin.v1 requires a matching account_origin declaration and vice versa",
            ));
        }
        // `managed_task` rejects explicit null (upstream custom deserializer).
        if wasm_obj.get("managed_task") == Some(&serde_json::Value::Null) {
            return Err(PolicyError::new(
                "managed_task declaration must not be null",
            ));
        }
        let managed_task_profile = match wasm_obj.get("managed_task") {
            Some(value) => {
                let profile = manifest_declarations::parse_managed_task(value)
                    .map_err(|error| PolicyError::new(format!("invalid managed_task: {error}")))?;
                manifest_declarations::managed_task_matches_provider(
                    &provider_id,
                    profile.as_deref(),
                )
                .map_err(|error| PolicyError::new(format!("invalid managed_task: {error}")))?;
                Some(profile)
            }
            None => None,
        };
        if has("http.managed-task.v1") {
            let region_ok = matches!(provider_id.as_str(), "monkeycode" | "monkeycode-intl");
            let has_profile = managed_task_profile
                .as_ref()
                .is_some_and(|profile| profile.is_some());
            if !region_ok || !has_profile {
                return Err(PolicyError::new(
                    "http.managed-task.v1 requires a matching managed_task profile declaration",
                ));
            }
        }
        if let Some(value) = wasm_obj.get("sanitize_rules") {
            manifest_declarations::validate_sanitize_rules(value)
                .map_err(|error| PolicyError::new(format!("invalid sanitize_rules: {error}")))?;
        }
        let origin_strings = string_array(
            wasm_obj.get("origins"),
            manifest_declarations::origin_limit(&provider_id),
            "origins",
        )?;
        let mut origins = Vec::with_capacity(origin_strings.len());
        for raw in &origin_strings {
            let rule = OriginRule::parse(raw)?;
            if let Some(declaration) = &account_origin {
                if declaration.overlaps_origin(&rule) {
                    return Err(PolicyError::new(
                        "account_origin suffix cannot overlap a static origin declaration",
                    ));
                }
            }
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
        if wasm_obj.get("concurrency").is_some_and(|value| {
            !value.is_null()
                && value
                    .as_u64()
                    .is_none_or(|value| !(1..=4096).contains(&value))
        }) {
            return Err(PolicyError::new("concurrency must be within 1..=4096"));
        }
        if wasm_obj.get("concurrency_hard_limit").is_some_and(|value| {
            !value.is_null()
                && value
                    .as_u64()
                    .is_none_or(|value| !(1..=4096).contains(&value))
        }) {
            return Err(PolicyError::new(
                "concurrency_hard_limit must be within 1..=4096",
            ));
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
        if !requires.iter().any(|capability| {
            matches!(
                capability.as_str(),
                "collector.fs.v1" | "collector.sqlite.v1"
            )
        }) {
            return Err(PolicyError::new(
                "collector requires at least collector.fs.v1 or collector.sqlite.v1",
            ));
        }
        let roots = wasm_obj
            .get("allowed_roots")
            .and_then(|v| v.as_array())
            .ok_or_else(|| PolicyError::new("collector wasm.json misses allowed_roots"))?;
        if roots.is_empty() || roots.len() > 32 {
            return Err(PolicyError::new(
                "collector allowed_roots must contain 1..=32 entries",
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
        if let Some(error) = desktop_only_capability_error(capability) {
            return Err(error);
        }
        if !PROVIDER_CAPABILITIES.contains(&capability.as_str()) {
            return Err(PolicyError::new(format!(
                "unknown or unsupported capability: {capability}"
            )));
        }
    }
    let has = |name: &str| set.contains(name);
    for (capability, dependencies) in [
        ("request.context.v1", &["chat.stream.v1"][..]),
        ("http.timeout.v1", &["http.v1"][..]),
        (
            "http.doubao-turn.v1",
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "chat.stream.v1",
                "request.context.v1",
            ][..],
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
        ("desktop.launch.v1", &["accounts.cas.v1"][..]),
        (
            "antigravity.acp.v1",
            &[
                "accounts.cas.v1",
                "chat.stream.v1",
                "catalog.v1",
                "login.forms.v1",
            ][..],
        ),
        (
            "desktop.credentials.v1",
            &["accounts.cas.v1", "login.forms.v1", "native.helpers.v1"][..],
        ),
        (
            "http.managed-task.v1",
            &[
                "http.v1",
                "accounts.cas.v1",
                "chat.stream.v1",
                "request.context.v1",
            ][..],
        ),
        (
            "crypto.deepseek-pow.v1",
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "chat.stream.v1",
                "clock.v1",
            ][..],
        ),
        (
            "crypto.monkeycode-cap.v1",
            &["http.v1", "http.timeout.v1", "accounts.cas.v1", "clock.v1"][..],
        ),
        (
            "http.catpaw-turn.v1",
            &[
                "http.v1",
                "http.timeout.v1",
                "accounts.cas.v1",
                "chat.stream.v1",
                "request.context.v1",
            ][..],
        ),
        (
            "http.account-origin.v1",
            &["http.v1", "accounts.cas.v1"][..],
        ),
        ("settings.schema.v1", &["settings.v1"][..]),
        ("resources.fetch-public.v1", &["resources.v1"][..]),
        (
            "credential.kiro-external-refresh.v1",
            &["accounts.cas.v1", "accounts.identity.v1", "locks.v1"][..],
        ),
        (
            "resources.cookie-file.v1",
            &["accounts.cas.v1", "login.forms.v1"][..],
        ),
        (
            "resources.inbound-images.v1",
            &["resources.v1", "chat.stream.v1"][..],
        ),
        (
            "login.desktop.chatglm.v1",
            &["login.forms.v1", "accounts.cas.v1"][..],
        ),
        (
            "catalog.accounts.v1",
            &["catalog.v1", "accounts.cas.v1"][..],
        ),
        ("accounts.identity.v1", &["accounts.cas.v1"][..]),
        (
            "claim.doubao-tasks.v1",
            &[
                "accounts.cas.v1",
                "accounts.identity.v1",
                "http.v1",
                "http.timeout.v1",
            ][..],
        ),
        (
            "verification.account.v1",
            &["accounts.cas.v1", "state.v1"][..],
        ),
        ("verification.claim.v1", &["verification.account.v1"][..]),
        ("login.interaction.v1", &["login.forms.v1", "state.v1"][..]),
        ("login.sms.v1", &["login.forms.v1", "http.v1"][..]),
        ("login.sms.alicom4.v1", &["login.sms.v1"][..]),
        ("login.device.v1", &["login.sms.v1"][..]),
        ("login.captcha.geetest.v1", &["login.interaction.v1"][..]),
        ("login.captcha.alicom4.v1", &["login.interaction.v1"][..]),
        ("login.managed.v1", &["login.forms.v1", "state.v1"][..]),
        ("login.loopback.v1", &["login.managed.v1"][..]),
        // Retired legacy capabilities retained for older packages.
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

/// Provider-id, capability and native-helper restrictions from the A2A
/// v3.7.4 manifest contract (`wasm/manifest.rs`).
fn desktop_credentials_helper_matches_provider(helper_provider: &str, provider_id: &str) -> bool {
    helper_provider == provider_id
        || provider_id
            .strip_prefix(helper_provider)
            .is_some_and(|rest| rest.starts_with('-'))
}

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
            || helper.len() > 80
            || helper.chars().any(char::is_control)
            || !helper
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_'))
        {
            return Err(PolicyError::new("wasm.json helper id is invalid"));
        }
        if let Some(rest) = helper.strip_prefix("desktop.credentials.") {
            let helper_provider = rest.strip_suffix(".v1").unwrap_or("");
            if helper_provider.is_empty()
                || !desktop_credentials_helper_matches_provider(helper_provider, provider_id)
            {
                return Err(PolicyError::new(
                    "desktop.credentials helper does not match the provider",
                ));
            }
        }
    }
    for (capability, allowed) in [
        ("http.codearts-session.v1", &["codearts"][..]),
        ("login.codearts.v1", &["codearts"][..]),
        ("credential.codearts-refresh.v1", &["codearts"][..]),
        ("crypto.deepseek-pow.v1", &["deepseek-web"][..]),
        (
            "crypto.monkeycode-cap.v1",
            &["monkeycode", "monkeycode-intl"][..],
        ),
        ("credential.kiro-external-refresh.v1", &["kiro"][..]),
        ("antigravity.acp.v1", &["antigravity"][..]),
        ("resources.cookie-file.v1", &["kuku"][..]),
        ("login.desktop.chatglm.v1", &["chatglm"][..]),
        ("http.doubao-turn.v1", &["doubaowork"][..]),
        ("http.catpaw-turn.v1", &["catpaw"][..]),
        ("claim.doubao-tasks.v1", &["doubaowork"][..]),
    ] {
        if has(capability) && !allowed.contains(&provider_id) {
            return Err(PolicyError::new(format!(
                "capability {capability} is only allowed for provider {}",
                allowed.join(" or ")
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
        // Provider matching is checked for every declared helper above. The
        // host only implements readers for a subset of providers; unsupported
        // helpers stay declared (so the plugin can install and use non-desktop
        // login methods) and fail closed at call time.
        let matching = helpers.iter().any(|helper| {
            helper
                .strip_prefix("desktop.credentials.")
                .and_then(|rest| rest.strip_suffix(".v1"))
                .is_some_and(|helper_provider| {
                    desktop_credentials_helper_matches_provider(helper_provider, provider_id)
                })
        });
        if !matching {
            return Err(PolicyError::new(
                "desktop.credentials.v1 requires a provider-matching desktop.credentials helper",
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
    for provider in ["kiro", "autoclaw", "autoclaw-intl", "cline-free"] {
        let expected = format!("desktop.refresh.{provider}.v1");
        if helpers.iter().any(|helper| helper == &expected)
            && (provider_id != provider || !has("desktop.credentials.v1"))
        {
            return Err(PolicyError::new(
                "desktop refresh helper is only allowed for its provider with desktop.credentials.v1",
            ));
        }
    }
    if helpers
        .iter()
        .any(|helper| helper == "desktop.qoder-umid.v1")
        && provider_id != "qoder-intl"
    {
        return Err(PolicyError::new(
            "desktop.qoder-umid.v1 is only allowed for provider qoder-intl",
        ));
    }
    for (provider, helper) in [
        ("qwenwork", "desktop.device.qwenwork.v1"),
        ("qwenwork-intl", "desktop.device.qwenwork-intl.v1"),
        ("qoder", "desktop.device.qoder.v1"),
        ("qoder-intl", "desktop.device.qoder-intl.v1"),
    ] {
        if helpers.iter().any(|item| item == helper) && provider_id != provider {
            return Err(PolicyError::new(
                "desktop client device helper is only allowed for its provider",
            ));
        }
    }
    if helpers
        .iter()
        .any(|helper| helper == "desktop.device.quwork.v1")
        && provider_id != "quwork"
    {
        return Err(PolicyError::new(
            "desktop.device.quwork.v1 is only allowed for provider quwork",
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
    use serde_json::{json, Value};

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
        // Official A2A manifests pin exact hosts under a shared suffix
        // (e.g. api.trae.com.cn); exact origins stay allowed while wildcard
        // suffixes and the bare suffix remain rejected.
        assert!(OriginRule::parse("https://api.trae.com.cn").is_ok());
        assert!(OriginRule::parse("https://*.trae.com.cn").is_err());
        assert!(OriginRule::parse("https://com.cn").is_err());
    }

    #[test]
    fn provider_capabilities_reject_unknown_and_missing_dependencies() {
        let wasm = provider_wasm(json!({"requires": ["http.timeout.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({"requires": ["accounts.identity.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({"requires": ["made.up.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        let wasm = provider_wasm(json!({
            "requires": ["login.interaction.v1", "login.forms.v1", "state.v1"]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        // v3.7.4: login.interaction.v1 requires state.v1.
        let wasm = provider_wasm(json!({"requires": ["login.interaction.v1", "login.forms.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        // v3.7.4: tasks.v1 has no chat.stream.v1 dependency.
        let wasm =
            provider_wasm(json!({"requires": ["tasks.v1", "clock.v1", "runtime.platform.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        // v3.7.4: resources.inbound-images.v1 requires resources.v1 + chat.stream.v1.
        let wasm = provider_wasm(json!({
            "requires": ["resources.inbound-images.v1", "resources.v1", "chat.stream.v1"]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        let wasm = provider_wasm(json!({
            "requires": ["resources.inbound-images.v1", "resources.v1"]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        // v3.7.4: login.sms.alicom4.v1 only requires login.sms.v1.
        let wasm = provider_wasm(json!({
            "requires": ["login.sms.alicom4.v1", "login.sms.v1", "login.forms.v1", "http.v1"]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        // v3.7.4: geetest/alicom4 captcha require login.interaction.v1.
        let wasm = provider_wasm(json!({
            "requires": [
                "login.captcha.geetest.v1", "login.captcha.alicom4.v1",
                "login.interaction.v1", "login.forms.v1", "state.v1"
            ]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        let wasm = provider_wasm(json!({
            "requires": ["login.captcha.geetest.v1", "login.forms.v1"]
        }));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_err());
        // v3.7.6: crypto.pow.v1 is a generic capability with no provider
        // restriction and no extra dependency; any agent provider may declare it.
        let wasm = provider_wasm(json!({"requires": ["crypto.pow.v1"]}));
        assert!(PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm).is_ok());
        let wasm = provider_wasm(json!({"requires": ["crypto.pow.v1"]}));
        assert!(
            PermissionPolicy::provider_from_manifests(&provider_pack("web"), &wasm).is_ok(),
            "crypto.pow.v1 must not be provider-restricted"
        );
    }

    #[test]
    fn desktop_only_v376_capabilities_report_host_incompatibility_not_unknown() {
        for (capability, extra_field) in [
            ("login.webview-capture.v1", "webview_capture"),
            ("desktop.credentials.declarative.v1", "desktop_credentials"),
        ] {
            // Requires also declared so we exercise the capability check itself.
            let wasm = provider_wasm(json!({
                "requires": ["login.forms.v1", "accounts.cas.v1", capability]
            }));
            let err = PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm)
                .expect_err("desktop-only capability must be rejected");
            assert!(err.0.contains(capability), "{}", err.0);
            assert!(err.0.contains("is not supported on this host"), "{}", err.0);
            assert!(!err.0.contains("unknown"), "{}", err.0);

            // With its structured declaration field present, the error must still
            // name the capability rather than the generic unknown-field message.
            let mut extra = serde_json::Map::new();
            extra.insert(extra_field.to_string(), json!({"version": 1}));
            let with_field = wasm.clone().clone_with(Value::Object(extra));
            let err =
                PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &with_field)
                    .expect_err("desktop-only capability with structured field must be rejected");
            assert!(err.0.contains(capability), "{}", err.0);
            assert!(err.0.contains("is not supported on this host"), "{}", err.0);
        }
        // Truly unknown capabilities still use the unknown-capability error.
        let wasm = provider_wasm(json!({"requires": ["made.up.v1"]}));
        let err = PermissionPolicy::provider_from_manifests(&provider_pack("agent"), &wasm)
            .expect_err("unknown capability rejected");
        assert!(
            err.0.contains("unknown or unsupported capability"),
            "{}",
            err.0
        );
    }

    #[test]
    fn v374_manifest_limits_and_unknown_fields_are_enforced() {
        let pack = provider_pack("agent");
        // concurrency range is 1..=4096 upstream.
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"concurrency": 4096}))
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"concurrency": 4097}))
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"concurrency_hard_limit": 4096}))
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"concurrency_hard_limit": 0}))
        )
        .is_err());
        // helpers: at most 8 ids, each <= 80 bytes, requires native.helpers.v1.
        let requires = [
            "native.helpers.v1",
            "http.v1",
            "clock.v1",
            "runtime.platform.v1",
        ];
        let many: Vec<String> = (0..9).map(|index| format!("helper.{index}.v1")).collect();
        let many_refs: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"requires": requires, "helpers": many_refs}))
        )
        .is_err());
        let long_helper = format!("h{}", "a".repeat(80));
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"requires": requires, "helpers": [long_helper]}))
        )
        .is_err());
        // origins: at most 32 upstream.
        let many_origins: Vec<String> = (0..33)
            .map(|index| format!("https://host{index}.example.com"))
            .collect();
        let many_origins_refs: Vec<&str> = many_origins.iter().map(String::as_str).collect();
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"origins": many_origins_refs}))
        )
        .is_err());
        let thirty_two: Vec<String> = many_origins[..32].to_vec();
        let thirty_two_refs: Vec<&str> = thirty_two.iter().map(String::as_str).collect();
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"origins": thirty_two_refs}))
        )
        .is_ok());
        // unknown top-level wasm.json fields are rejected.
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"mystery_permission": true}))
        )
        .is_err());
        // upstream-only capabilities that AIGX used to accept are gone.
        for capability in [
            "runtime.install_root.v1",
            "runtime.version.v1",
            "client_headers.v1",
        ] {
            assert!(PermissionPolicy::provider_from_manifests(
                &pack,
                &provider_wasm(json!({"requires": [capability]}))
            )
            .is_err());
        }
    }

    #[test]
    fn v374_capabilities_are_provider_scoped() {
        let cases: Vec<(&str, &str, Vec<&str>, Vec<&str>)> = vec![
            (
                "antigravity",
                "antigravity.acp.v1",
                vec![
                    "accounts.cas.v1",
                    "chat.stream.v1",
                    "catalog.v1",
                    "login.forms.v1",
                ],
                vec![],
            ),
            (
                "deepseek-web",
                "crypto.deepseek-pow.v1",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "chat.stream.v1",
                    "clock.v1",
                ],
                vec![],
            ),
            (
                "monkeycode-intl",
                "crypto.monkeycode-cap.v1",
                vec!["http.v1", "http.timeout.v1", "accounts.cas.v1", "clock.v1"],
                vec![],
            ),
            (
                "kuku",
                "resources.cookie-file.v1",
                vec!["accounts.cas.v1", "login.forms.v1"],
                vec![],
            ),
            (
                "chatglm",
                "login.desktop.chatglm.v1",
                vec!["login.forms.v1", "accounts.cas.v1"],
                vec![],
            ),
            (
                "doubaowork",
                "http.doubao-turn.v1",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "chat.stream.v1",
                    "request.context.v1",
                ],
                vec![],
            ),
            (
                "catpaw",
                "http.catpaw-turn.v1",
                vec![
                    "http.v1",
                    "http.timeout.v1",
                    "accounts.cas.v1",
                    "chat.stream.v1",
                    "request.context.v1",
                ],
                vec![],
            ),
            (
                "kiro",
                "credential.kiro-external-refresh.v1",
                vec!["accounts.cas.v1", "accounts.identity.v1", "locks.v1"],
                vec![],
            ),
        ];
        for (provider, capability, mut requires, _) in cases {
            requires.push(capability);
            assert!(
                PermissionPolicy::provider_from_manifests(
                    &original_pack(provider),
                    &original_wasm(&requires, &[])
                )
                .is_ok(),
                "{provider} should accept {capability}"
            );
            assert!(
                PermissionPolicy::provider_from_manifests(
                    &original_pack("demo"),
                    &original_wasm(&requires, &[])
                )
                .is_err(),
                "{capability} must reject other providers"
            );
        }
        // antigravity.acp.v1 requires its full dependency set.
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("antigravity"),
            &original_wasm(&["accounts.cas.v1", "antigravity.acp.v1"], &[])
        )
        .is_err());
        // claim.doubao-tasks.v1 is doubaowork-only.
        let claim = [
            "accounts.cas.v1",
            "accounts.identity.v1",
            "http.v1",
            "http.timeout.v1",
            "claim.doubao-tasks.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("doubaowork"),
            &original_wasm(&claim, &[])
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("catpaw"),
            &original_wasm(&claim, &[])
        )
        .is_err());
        // helper scoping (qoder umid / client device / quwork / refresh).
        let native = [
            "native.helpers.v1",
            "clock.v1",
            "http.v1",
            "runtime.platform.v1",
        ];
        for (provider, helper) in [
            ("qoder-intl", "desktop.qoder-umid.v1"),
            ("qwenwork", "desktop.device.qwenwork.v1"),
            ("qwenwork-intl", "desktop.device.qwenwork-intl.v1"),
            ("qoder", "desktop.device.qoder.v1"),
            ("qoder-intl", "desktop.device.qoder-intl.v1"),
            ("quwork", "desktop.device.quwork.v1"),
        ] {
            assert!(PermissionPolicy::provider_from_manifests(
                &original_pack(provider),
                &original_wasm(&native, &[helper])
            )
            .is_ok());
            assert!(PermissionPolicy::provider_from_manifests(
                &original_pack("demo"),
                &original_wasm(&native, &[helper])
            )
            .is_err());
        }
        // desktop.refresh.<provider>.v1 needs the provider and desktop.credentials.v1.
        let refresh = [
            "native.helpers.v1",
            "accounts.cas.v1",
            "login.forms.v1",
            "desktop.credentials.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("kiro"),
            &original_wasm(
                &refresh,
                &["desktop.credentials.kiro.v1", "desktop.refresh.kiro.v1"]
            )
        )
        .is_ok());
        // Providers without a host desktop credential reader keep installing;
        // the helper fails closed at call time.
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("commandcode"),
            &original_wasm(&refresh, &["desktop.credentials.commandcode.v1"])
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("cline-free"),
            &original_wasm(
                &refresh,
                &[
                    "desktop.credentials.cline.v1",
                    "desktop.refresh.cline-free.v1"
                ]
            )
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("commandcode"),
            &original_wasm(&refresh, &["desktop.credentials.other.v1"])
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("autoclaw"),
            &original_wasm(&native, &["desktop.refresh.autoclaw.v1"])
        )
        .is_err());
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
                {"base": "home", "rel": ".demo", "kind": "cli", "label": "Demo CLI"},
                {"base": "env_or_home", "env": "DEMO_HOME", "fallbackRel": ".demo", "kind": "cli", "label": "Demo CLI"},
                {"base": "app_config", "rel": "Demo/*/state", "kind": "desktop", "label": "Demo Desktop"}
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
            &json!({"abi": 1, "origins": ["https://example.com"], "allowed_roots": [{"base": "home", "kind": "cli", "label": "Demo"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["http.v1"], "allowed_roots": [{"base": "home", "kind": "cli", "label": "Demo"}]})
        )
        .is_err());
        // v3.7.4: must declare collector.fs.v1 or collector.sqlite.v1.
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["clock.v1"], "allowed_roots": [{"base": "home", "kind": "cli", "label": "Demo"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.sqlite.v1"], "allowed_roots": [{"base": "home", "kind": "cli", "label": "Demo"}]})
        )
        .is_ok());
        // v3.7.4: allowed_roots at most 32 entries.
        let thirty_two: Vec<Value> = (0..32)
            .map(|_| json!({"base": "home", "kind": "cli", "label": "Demo"}))
            .collect();
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.fs.v1"], "allowed_roots": thirty_two.clone()})
        )
        .is_ok());
        let mut thirty_three = thirty_two;
        thirty_three.push(json!({"base": "home", "kind": "cli", "label": "Demo"}));
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.fs.v1"], "allowed_roots": thirty_three})
        )
        .is_err());
        // v3.7.4: kind/label must be non-empty.
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.fs.v1"], "allowed_roots": [{"base": "home"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.fs.v1"], "allowed_roots": [{"base": "home", "rel": "../escape", "kind": "cli", "label": "Demo"}]})
        )
        .is_err());
        assert!(PermissionPolicy::collector_from_manifests(
            &pack,
            &json!({"abi": 1, "requires": ["collector.fs.v1"], "allowed_roots": [{"base": "home", "rel": "a/*/b/*", "kind": "cli", "label": "Demo"}]})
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

    #[test]
    fn newer_agent2providers_manifests_validate() {
        // Agent2Providers main (post-v3.7.2): CodeArts 0.1.3 no longer declares
        // the retired `credential.codearts-refresh.v1`; refresh now uses
        // http.v1 + account.update, and the sts origin was added.
        let codearts = PermissionPolicy::provider_from_manifests(
            &json!({
                "id": "agent2api-wasm-codearts",
                "version": "0.1.3",
                "protocol": 1,
                "provider_category": "agent",
                "providers": [{"id": "codearts"}],
                "entry": {"wasm32-unknown-unknown": "codearts.wasm"}
            }),
            &json!({
                "abi": 1,
                "verified": false,
                "requires": [
                    "http.v1", "resources.v1", "http.timeout.v1", "accounts.cas.v1",
                    "accounts.identity.v1", "clock.v1", "random.v1", "locks.v1", "state.v1",
                    "catalog.v1", "catalog.accounts.v1", "login.forms.v1", "errors.v1",
                    "chat.stream.v1", "request.context.v1", "sessions.v1",
                    "http.codearts-session.v1", "login.codearts.v1"
                ],
                "origins": [
                    "https://snap-access.cn-north-4.myhuaweicloud.com",
                    "https://opengw.developer.huaweicloud.com",
                    "https://sts.cn-north-4.myhuaweicloud.com"
                ],
                "helpers": [],
                "memory_mib": 128,
                "concurrency": 8
            }),
        )
        .unwrap();
        assert!(codearts.allows_capability("http.codearts-session.v1"));
        assert!(codearts
            .authorize_provider_url("https://sts.cn-north-4.myhuaweicloud.com/v3/auth/tokens")
            .is_ok());
        // New raccoon manifest adds sessions.v1 and drops credentials.legacy-import.v1.
        let raccoon = PermissionPolicy::provider_from_manifests(
            &original_pack("raccoon"),
            &json!({
                "abi": 1,
                "verified": false,
                "requires": [
                    "http.v1", "http.timeout.v1", "accounts.cas.v1", "accounts.identity.v1",
                    "clock.v1", "random.v1", "locks.v1", "state.v1", "sessions.v1",
                    "catalog.v1", "settings.v1", "settings.schema.v1",
                    "runtime.platform.v1", "runtime.architecture.v1", "chat.stream.v1",
                    "errors.v1", "login.forms.v1", "login.interaction.v1",
                    "native.helpers.v1", "desktop.credentials.v1", "images.v1",
                    "resources.v1", "resources.fetch-public.v1"
                ],
                "origins": ["https://xiaohuanxiong.com"],
                "helpers": [
                    "desktop.credentials.raccoon.v1",
                    "desktop.refresh.raccoon.v1"
                ],
                "memory_mib": 128,
                "concurrency": 8
            }),
        )
        .unwrap();
        assert!(raccoon.allows_capability("sessions.v1"));
        assert!(!raccoon.allows_capability("credentials.legacy-import.v1"));
    }

    fn desktop_launch_declaration() -> serde_json::Value {
        json!({
            "version": 1,
            "clients": [
                {
                    "id": "cli",
                    "label": "Demo CLI",
                    "platform": "windows",
                    "switch_only": true,
                    "executables": ["demo.exe"],
                    "locations": [{"root": "local_app_data", "path": "Demo/bin/demo.exe"}],
                    "identity": {"kind": "authenticode", "signers": ["Demo Inc"]},
                    "resources": [{
                        "id": "oauth",
                        "label": "Demo credential",
                        "storage": {"kind": "keyring", "target": "demo:oauth", "username": "demo"}
                    }]
                },
                {
                    "id": "cli-linux",
                    "label": "Demo CLI Linux",
                    "platform": "linux",
                    "switch_only": true,
                    "executables": ["demo"],
                    "locations": [{"root": "home", "path": ".local/bin/demo"}],
                    "identity": {"kind": "elf_executable"},
                    "resources": [
                        {
                            "id": "oauth",
                            "label": "Demo credential",
                            "storage": {
                                "kind": "json_file",
                                "location": {"root": "home", "path": ".demo/oauth-token"},
                                "create": true,
                                "fields": ["token"]
                            }
                        },
                        {
                            "id": "unified_session",
                            "label": "Unified session presence",
                            "storage": {
                                "kind": "presence_file",
                                "location": {"root": "home", "path": ".demo/unified-session"}
                            }
                        }
                    ]
                }
            ]
        })
    }

    #[test]
    fn v374_desktop_launch_declarations_are_validated() {
        let pack = original_pack("demo");
        let requires = ["accounts.cas.v1", "desktop.launch.v1"];
        let ok = PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&requires, &[])
                .clone_with(json!({"desktop_launch": desktop_launch_declaration()})),
        )
        .unwrap();
        assert!(ok.allows_capability("desktop.launch.v1"));
        // presence_file was added in v3.7.4: unsafe locations are rejected.
        let mut unsafe_decl = desktop_launch_declaration();
        unsafe_decl["clients"][1]["resources"][1]["storage"]["location"]["path"] =
            json!(".ssh/authorized_keys");
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&requires, &[]).clone_with(json!({"desktop_launch": unsafe_decl}))
        )
        .is_err());
        // keyring is Windows-only; declaring it on a Linux client is rejected.
        let mut linux_keyring = desktop_launch_declaration();
        linux_keyring["clients"][1]["resources"][1]["storage"] =
            json!({"kind": "keyring", "target": "demo:linux", "username": "demo"});
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&requires, &[]).clone_with(json!({"desktop_launch": linux_keyring}))
        )
        .is_err());
        // Capability and declaration must be paired.
        assert!(
            PermissionPolicy::provider_from_manifests(&pack, &original_wasm(&requires, &[]))
                .is_err()
        );
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&["accounts.cas.v1"], &[])
                .clone_with(json!({"desktop_launch": desktop_launch_declaration()}))
        )
        .is_err());
        // switch_only clients cannot declare proxy_launch.
        let mut conflict = desktop_launch_declaration();
        conflict["clients"][0]["proxy_launch"] = json!({"kind": "chromium_env"});
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&requires, &[]).clone_with(json!({"desktop_launch": conflict}))
        )
        .is_err());
    }

    #[test]
    fn v374_managed_login_and_loopback_declarations_are_validated() {
        let pack = original_pack("catpaw");
        let base_requires = [
            "accounts.cas.v1",
            "login.forms.v1",
            "state.v1",
            "login.managed.v1",
            "login.loopback.v1",
        ];
        let login = json!({
            "methods": [0],
            "loopback_profiles": ["catpaw.passport.v1"],
            "authorization_origins": ["https://catpaw.meituan.com"]
        });
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[]).clone_with(json!({"managed_login": login.clone()}))
        )
        .is_ok());
        // Loopback profiles require login.loopback.v1.
        let without_loopback = [
            "accounts.cas.v1",
            "login.forms.v1",
            "state.v1",
            "login.managed.v1",
        ];
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&without_loopback, &[])
                .clone_with(json!({"managed_login": login.clone()}))
        )
        .is_err());
        // Unapproved profile id.
        let unapproved = json!({
            "methods": [0],
            "loopback_profiles": ["catpaw.unknown.v1"],
            "authorization_origins": []
        });
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[]).clone_with(json!({"managed_login": unapproved}))
        )
        .is_err());
        // Authorization origins must include the approved profile origin.
        let missing_origin = json!({
            "methods": [0],
            "loopback_profiles": ["catpaw.passport.v1"],
            "authorization_origins": []
        });
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[])
                .clone_with(json!({"managed_login": missing_origin}))
        )
        .is_err());
        // Custom loopback profile (v3.7.x generic OAuth callback).
        let custom = json!({
            "methods": [1],
            "custom_loopback_profiles": [{
                "id": "demo.oauth",
                "method": 1,
                "host": "127.0.0.1",
                "path": "/callback",
                "ports": [18432],
                "authorization_origins": ["https://login.example.com"]
            }],
            "authorization_origins": ["https://login.example.com"]
        });
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[]).clone_with(json!({"managed_login": custom}))
        )
        .is_ok());
        // require_state=false forces random port [0].
        let custom_bad = json!({
            "methods": [1],
            "custom_loopback_profiles": [{
                "id": "demo.oauth",
                "method": 1,
                "host": "127.0.0.1",
                "path": "/callback",
                "ports": [18432],
                "authorization_origins": ["https://login.example.com"],
                "require_state": false
            }]
        });
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[]).clone_with(json!({"managed_login": custom_bad}))
        )
        .is_err());
        // Capability and declaration must be paired.
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(&base_requires, &[])
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &original_wasm(
                &[
                    "accounts.cas.v1",
                    "login.forms.v1",
                    "state.v1",
                    "login.managed.v1",
                    "login.loopback.v1"
                ],
                &[]
            )
            .clone_with(json!({"managed_login": json!({"methods": []})}))
        )
        .is_err());
    }

    #[test]
    fn v374_account_origin_and_managed_task_declarations_are_validated() {
        let account_origin = json!({
            "secret_field": "baseUrl",
            "base_path": "/v2",
            "host_suffix": ".officeace.cn-southwest-2.huaweicloud-agentarts.com",
            "routes": [{"method": "GET", "path": "/me"}]
        });
        let requires = ["http.v1", "accounts.cas.v1", "http.account-origin.v1"];
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &original_wasm(&requires, &[])
                .clone_with(json!({"account_origin": account_origin.clone()}))
        )
        .is_ok());
        // Static origins must not overlap the delegated account origin suffix.
        let overlap = json!({
            "abi": 1,
            "requires": requires,
            "origins": ["https://*.officeace.cn-southwest-2.huaweicloud-agentarts.com"],
            "memory_mib": 64,
            "concurrency": 8,
            "account_origin": account_origin.clone()
        });
        assert!(
            PermissionPolicy::provider_from_manifests(&original_pack("demo"), &overlap).is_err()
        );
        let mut overlapping_exact =
            original_wasm(&requires, &[]).clone_with(json!({"account_origin": account_origin}));
        overlapping_exact["origins"] =
            json!(["https://api.officeace.cn-southwest-2.huaweicloud-agentarts.com"]);
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &overlapping_exact
        )
        .is_err());
        // Capability and declaration must be paired.
        let mut without_declaration = original_wasm(&requires, &[]);
        without_declaration
            .as_object_mut()
            .unwrap()
            .remove("account_origin");
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &without_declaration
        )
        .is_err());
        let mut bad_suffix = account_origin.clone();
        bad_suffix["host_suffix"] = json!(".example.com");
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &original_wasm(&requires, &[]).clone_with(json!({"account_origin": bad_suffix}))
        )
        .is_err());
        let mut bad_method = account_origin;
        bad_method["routes"] = json!([{"method": "DELETE", "path": "/me"}]);
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("demo"),
            &original_wasm(&requires, &[]).clone_with(json!({"account_origin": bad_method}))
        )
        .is_err());

        // http.managed-task.v1 needs a provider-matching monkeycode profile.
        let managed_requires = [
            "http.v1",
            "accounts.cas.v1",
            "chat.stream.v1",
            "request.context.v1",
            "http.managed-task.v1",
        ];
        let declaration = json!({"profiles": [{"profile": "monkeycode.cn.task.v1"}]});
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode"),
            &original_wasm(&managed_requires, &[])
                .clone_with(json!({"managed_task": declaration.clone()}))
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode-intl"),
            &original_wasm(&managed_requires, &[])
                .clone_with(json!({"managed_task": declaration.clone()}))
        )
        .is_err());
        let intl = json!({"profiles": [{"profile": "monkeycode.intl.task.v1"}]});
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode-intl"),
            &original_wasm(&managed_requires, &[])
                .clone_with(json!({"managed_task": intl.clone()}))
        )
        .is_ok());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode"),
            &original_wasm(&managed_requires, &[])
        )
        .is_err());
        let empty = json!({"profiles": []});
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode"),
            &original_wasm(&managed_requires, &[]).clone_with(json!({"managed_task": empty}))
        )
        .is_err());
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode"),
            &original_wasm(&managed_requires, &[]).clone_with(json!({"managed_task": null}))
        )
        .is_err());
        let unknown = json!({"profiles": [{"profile": "monkeycode.us.task.v1"}]});
        assert!(PermissionPolicy::provider_from_manifests(
            &original_pack("monkeycode"),
            &original_wasm(&managed_requires, &[]).clone_with(json!({"managed_task": unknown}))
        )
        .is_err());
    }

    #[test]
    fn v374_sanitize_rules_are_validated() {
        let pack = original_pack("demo");
        let valid = json!([
            {"id": "rule-one", "name": "Rule One", "pattern": "secret", "replacement": "x"},
            {
                "id": "rule-two",
                "name": "Regex deletion",
                "matchType": "regex",
                "pattern": "\\[\\d+\\]",
                "repeat": true,
                "roles": ["user", "assistant"]
            }
        ]);
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"sanitize_rules": valid}))
        )
        .is_ok());
        // Invalid regex, repeat on literal, and repeat with non-empty replacement.
        for bad in [
            json!([{"id": "a", "name": "n", "matchType": "regex", "pattern": "("}]),
            json!([{"id": "a", "name": "n", "pattern": "x", "repeat": true}]),
            json!([{
                "id": "a", "name": "n", "matchType": "regex",
                "pattern": "x", "replacement": "y", "repeat": true
            }]),
            json!([{"id": "a", "name": "n", "pattern": "x", "unknown": 1}]),
            json!([{"id": "a", "name": "n", "pattern": "x", "roles": ["bogus"]}]),
            json!([{"id": "bad id", "name": "n", "pattern": "x"}]),
            json!([{"id": "a", "name": "n", "pattern": "   "}]),
        ] {
            assert!(
                PermissionPolicy::provider_from_manifests(
                    &pack,
                    &provider_wasm(json!({"sanitize_rules": bad}))
                )
                .is_err(),
                "should reject {bad}"
            );
        }
        // At most 32 plugin rules.
        let rows: Vec<Value> = (0..33)
            .map(|index| {
                json!({
                    "id": format!("r{index}"),
                    "name": "Rule",
                    "pattern": format!("p{index}")
                })
            })
            .collect();
        assert!(PermissionPolicy::provider_from_manifests(
            &pack,
            &provider_wasm(json!({"sanitize_rules": rows}))
        )
        .is_err());
    }

    trait CloneWith {
        fn clone_with(self, extra: serde_json::Value) -> Self;
    }

    impl CloneWith for serde_json::Value {
        fn clone_with(mut self, extra: serde_json::Value) -> Self {
            if let (Some(target), Some(extra)) = (self.as_object_mut(), extra.as_object()) {
                for (key, value) in extra {
                    target.insert(key.clone(), value.clone());
                }
            }
            self
        }
    }
}
