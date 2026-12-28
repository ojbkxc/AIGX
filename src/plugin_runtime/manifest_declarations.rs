//! A2A v3.7.4 `wasm.json` declaration coupling validators.
//!
//! Upstream `plugin_host/wasm/manifest.rs` requires capability declarations to
//! be paired with their structured declarations (`desktop_launch`,
//! `managed_login`, `managed_task`, `account_origin`) and validates every
//! structured declaration before a package can be installed. These helpers
//! port that validation (see Agent2API v3.7.4 `wasm/manifest.rs` plus
//! `desktop_launch/declaration.rs`, `managed_policy.rs`, `account_origin.rs`,
//! `managed_task/declaration.rs` and `sanitize/rules.rs`).
//!
//! They only decide whether a manifest is well-formed; host-side execution of
//! the declared operations is tracked separately in
//! `docs/PLUGIN-COMPAT-RUNTIME.md`.

use std::collections::HashSet;
use std::net::IpAddr;

use serde::Deserialize;
use serde_json::Value;

use super::policy::OriginRule;

/// AWS OIDC origins approved for Kiro (`wasm/aws_oidc.rs`). A Kiro package may
/// declare these plus 8 extra origins.
pub(super) const KIRO_AWS_ORIGINS: &[&str] = &[
    "https://oidc.us-east-1.amazonaws.com",
    "https://oidc.eu-central-1.amazonaws.com",
    "https://oidc.af-south-1.amazonaws.com",
    "https://oidc.ap-east-1.amazonaws.com",
    "https://oidc.ap-east-2.amazonaws.com",
    "https://oidc.ap-northeast-1.amazonaws.com",
    "https://oidc.ap-northeast-2.amazonaws.com",
    "https://oidc.ap-northeast-3.amazonaws.com",
    "https://oidc.ap-south-1.amazonaws.com",
    "https://oidc.ap-south-2.amazonaws.com",
    "https://oidc.ap-southeast-1.amazonaws.com",
    "https://oidc.ap-southeast-2.amazonaws.com",
    "https://oidc.ap-southeast-3.amazonaws.com",
    "https://oidc.ap-southeast-4.amazonaws.com",
    "https://oidc.ap-southeast-5.amazonaws.com",
    "https://oidc.ap-southeast-6.amazonaws.com",
    "https://oidc.ap-southeast-7.amazonaws.com",
    "https://oidc.ca-central-1.amazonaws.com",
    "https://oidc.ca-west-1.amazonaws.com",
    "https://oidc.eu-central-2.amazonaws.com",
    "https://oidc.eu-north-1.amazonaws.com",
    "https://oidc.eu-south-1.amazonaws.com",
    "https://oidc.eu-south-2.amazonaws.com",
    "https://oidc.eu-west-1.amazonaws.com",
    "https://oidc.eu-west-2.amazonaws.com",
    "https://oidc.eu-west-3.amazonaws.com",
    "https://oidc.il-central-1.amazonaws.com",
    "https://oidc.me-central-1.amazonaws.com",
    "https://oidc.me-south-1.amazonaws.com",
    "https://oidc.mx-central-1.amazonaws.com",
    "https://oidc.sa-east-1.amazonaws.com",
    "https://oidc.us-east-2.amazonaws.com",
    "https://oidc.us-west-1.amazonaws.com",
    "https://oidc.us-west-2.amazonaws.com",
];

pub(super) fn origin_limit(provider: &str) -> usize {
    if provider == "kiro" {
        KIRO_AWS_ORIGINS.len() + 8
    } else {
        32
    }
}

// ─── desktop.launch.v1 ─────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopLaunchDeclaration {
    version: u32,
    clients: Vec<DesktopLaunchClient>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopLaunchClient {
    id: String,
    label: String,
    platform: String,
    executables: Vec<String>,
    locations: Vec<DesktopLocation>,
    identity: DesktopIdentity,
    #[serde(default)]
    switch_only: bool,
    #[serde(default)]
    hot_switch: Option<DesktopHotSwitch>,
    #[serde(default)]
    proxy_launch: Option<DesktopProxyLaunch>,
    resources: Vec<DesktopResource>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopProxyLaunch {
    #[allow(dead_code)]
    kind: DesktopProxyLaunchKind,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum DesktopProxyLaunchKind {
    ChromiumEnv,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopHotSwitch {
    service_executables: Vec<String>,
    #[serde(default = "default_respawn_timeout_ms")]
    respawn_timeout_ms: u64,
}

fn default_respawn_timeout_ms() -> u64 {
    15_000
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopLocation {
    root: DesktopRoot,
    path: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum DesktopRoot {
    Home,
    AppData,
    LocalAppData,
    ProgramFiles,
    ProgramFilesX86,
    Installation,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum DesktopIdentity {
    JsonProduct {
        path: String,
        field: String,
        values: Vec<String>,
    },
    PeProduct {
        values: Vec<String>,
        minimum_version: [u16; 3],
        absent: Vec<String>,
    },
    Authenticode {
        signers: Vec<String>,
    },
    ElfExecutable,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopResource {
    id: String,
    label: String,
    storage: DesktopStorage,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopBaseLocation {
    location: DesktopLocation,
    field: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum DesktopStorage {
    JsonFile {
        location: DesktopLocation,
        #[serde(default)]
        base_from: Option<DesktopBaseLocation>,
        fields: Vec<String>,
        #[serde(default)]
        prefixes: Vec<String>,
        #[serde(default)]
        create: bool,
    },
    Sqlite {
        location: DesktopLocation,
        #[serde(default)]
        variants: Vec<DesktopLocation>,
        table: String,
        key_column: String,
        value_column: String,
        keys: Vec<String>,
    },
    Keyring {
        target: String,
        username: String,
    },
    PresenceFile {
        location: DesktopLocation,
    },
}

fn desktop_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

fn desktop_json_field(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && !value.chars().any(char::is_control)
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

fn desktop_json_prefix(value: &str) -> bool {
    desktop_json_field(value) && value.len() >= 2 && value.ends_with(':')
}

fn desktop_text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
}

fn desktop_relative(value: &str) -> bool {
    !(value.is_empty()
        || value.len() > 1024
        || value.contains(['\\', ':', '\0', '<', '>', '"', '|', '?', '*']))
        && !value.chars().any(char::is_control)
        && value.split('/').all(|part| {
            let base = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.ends_with(['.', ' '])
                && !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                && !((base.starts_with("COM") || base.starts_with("LPT"))
                    && base.len() == 4
                    && matches!(base.as_bytes()[3], b'1'..=b'9'))
        })
}

fn desktop_names(values: &[String], maximum: usize) -> bool {
    !values.is_empty()
        && values.len() <= maximum
        && values.iter().all(|value| desktop_text(value, 256))
        && values.iter().collect::<HashSet<_>>().len() == values.len()
}

fn desktop_resource_location(location: &DesktopLocation) -> bool {
    if !desktop_relative(&location.path)
        || matches!(
            location.root,
            DesktopRoot::ProgramFiles | DesktopRoot::ProgramFilesX86
        )
    {
        return false;
    }
    let mut parts = location.path.split('/');
    let first = parts.next().unwrap_or("").to_ascii_lowercase();
    if first == ".zcode" {
        return parts
            .next()
            .is_some_and(|second| second.eq_ignore_ascii_case("v2"))
            && parts.next().is_some();
    }
    !matches!(
        first.as_str(),
        "microsoft"
            | "windows"
            | "programs"
            | "temp"
            | ".ssh"
            | ".aws"
            | ".azure"
            | ".gnupg"
            | ".agent2api"
            | "google"
            | "mozilla"
    ) && location.path.split('/').count() >= 2
}

fn desktop_linux_root_allowed(root: DesktopRoot, allow_installation: bool) -> bool {
    matches!(root, DesktopRoot::Home)
        || (allow_installation && matches!(root, DesktopRoot::Installation))
}

/// Validate a `wasm.json` `desktop_launch` declaration (`desktop.launch.v1`).
pub(super) fn validate_desktop_launch(value: &Value) -> Result<(), String> {
    let declaration: DesktopLaunchDeclaration = serde_json::from_value(value.clone())
        .map_err(|_| "desktop_launch declaration has an invalid shape".to_string())?;
    if declaration.version != 1 || declaration.clients.is_empty() || declaration.clients.len() > 8 {
        return Err("desktop_launch version or client count is invalid".into());
    }
    let mut clients = HashSet::new();
    for client in &declaration.clients {
        let is_windows = client.platform == "windows";
        let is_linux = client.platform == "linux";
        if !desktop_identifier(&client.id)
            || !clients.insert(&client.id)
            || !desktop_text(&client.label, 128)
            || (!is_windows && !is_linux)
            || !desktop_names(&client.executables, 8)
            || client.executables.iter().any(|name| {
                !desktop_relative(name)
                    || name.contains('/')
                    || (is_windows && !name.to_ascii_lowercase().ends_with(".exe"))
            })
            || client.locations.is_empty()
            || client.locations.len() > 16
            || client.locations.iter().any(|location| {
                !desktop_relative(&location.path)
                    || matches!(location.root, DesktopRoot::Installation)
                    || (is_linux && !desktop_linux_root_allowed(location.root, false))
            })
        {
            return Err("desktop_launch client name, platform or program scope is invalid".into());
        }
        if is_linux && !client.switch_only {
            return Err("linux desktop_launch clients must be switch_only".into());
        }
        match &client.identity {
            DesktopIdentity::JsonProduct {
                path,
                field,
                values,
            } if desktop_relative(path)
                && desktop_identifier(field)
                && desktop_names(values, 8) => {}
            DesktopIdentity::PeProduct { values, absent, .. }
                if is_windows
                    && desktop_names(values, 8)
                    && !absent.is_empty()
                    && absent.len() <= 8
                    && absent.iter().all(|path| desktop_relative(path)) => {}
            DesktopIdentity::Authenticode { signers }
                if is_windows && desktop_names(signers, 8) => {}
            DesktopIdentity::ElfExecutable if is_linux => {}
            _ => return Err("desktop_launch client identity declaration is invalid".into()),
        }
        if client.switch_only && (client.hot_switch.is_some() || client.proxy_launch.is_some()) {
            return Err(
                "switch_only desktop_launch clients cannot declare hot_switch or proxy_launch"
                    .into(),
            );
        }
        if let Some(hot_switch) = &client.hot_switch {
            if !desktop_names(&hot_switch.service_executables, 8)
                || hot_switch.service_executables.iter().any(|name| {
                    !desktop_relative(name)
                        || name.contains('/')
                        || !name.to_ascii_lowercase().ends_with(".exe")
                        || client
                            .executables
                            .iter()
                            .any(|main_name| main_name.eq_ignore_ascii_case(name))
                })
                || !(1_000..=30_000).contains(&hot_switch.respawn_timeout_ms)
            {
                return Err("desktop_launch hot_switch declaration is invalid".into());
            }
        }
        let mut resources = HashSet::new();
        if client.resources.is_empty() || client.resources.len() > 8 {
            return Err("desktop_launch resource count is invalid".into());
        }
        for resource in &client.resources {
            if !desktop_identifier(&resource.id)
                || !resources.insert(&resource.id)
                || !desktop_text(&resource.label, 128)
            {
                return Err("desktop_launch resource identifier is invalid".into());
            }
            match &resource.storage {
                DesktopStorage::JsonFile {
                    location,
                    base_from,
                    fields,
                    prefixes,
                    ..
                } if desktop_resource_location(location)
                    && (!is_linux || desktop_linux_root_allowed(location.root, true))
                    && base_from.as_ref().is_none_or(|base| {
                        desktop_resource_location(&base.location)
                            && (!is_linux || desktop_linux_root_allowed(base.location.root, true))
                            && desktop_identifier(&base.field)
                    })
                    && desktop_names(fields, 32)
                    && fields.iter().all(|field| desktop_json_field(field))
                    && prefixes.len() <= 16
                    && prefixes.iter().all(|prefix| desktop_json_prefix(prefix))
                    && prefixes.iter().collect::<HashSet<_>>().len() == prefixes.len()
                    && fields
                        .iter()
                        .all(|field| !prefixes.iter().any(|prefix| field.starts_with(prefix))) => {}
                DesktopStorage::Sqlite {
                    location,
                    variants,
                    table,
                    key_column,
                    value_column,
                    keys,
                } if desktop_resource_location(location)
                    && (!is_linux || desktop_linux_root_allowed(location.root, true))
                    && variants.len() <= 8
                    && variants.iter().all(|loc| {
                        desktop_resource_location(loc)
                            && (!is_linux || desktop_linux_root_allowed(loc.root, true))
                    })
                    && [table, key_column, value_column]
                        .iter()
                        .all(|value| desktop_identifier(value))
                    && desktop_names(keys, 32) => {}
                DesktopStorage::Keyring { target, username }
                    if is_windows
                        && desktop_text(target, 256)
                        && target.contains(':')
                        && desktop_text(username, 128) => {}
                DesktopStorage::PresenceFile { location }
                    if desktop_resource_location(location)
                        && (!is_linux || desktop_linux_root_allowed(location.root, true)) => {}
                _ => return Err("desktop_launch resource storage scope is invalid".into()),
            }
        }
    }
    Ok(())
}

// ─── login.managed.v1 / login.loopback.v1 ──────────────────────────────────

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ManagedLoginDeclaration {
    methods: Vec<u64>,
    #[serde(default)]
    loopback_profiles: Vec<String>,
    #[serde(default)]
    custom_loopback_profiles: Vec<CustomLoopbackProfile>,
    #[serde(default)]
    authorization_origins: Vec<String>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum CallbackMethod {
    #[default]
    Get,
    PostForm,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CustomLoopbackProfile {
    id: String,
    method: u64,
    host: String,
    path: String,
    ports: Vec<u16>,
    authorization_origins: Vec<String>,
    #[serde(default)]
    callback_method: CallbackMethod,
    #[serde(default = "default_true")]
    require_state: bool,
    #[serde(default)]
    state_param: Option<String>,
    #[serde(default)]
    code_param: Option<String>,
    #[serde(default = "default_true")]
    redirect_in_query: bool,
    #[serde(default)]
    redirect_param: Option<String>,
    #[serde(default)]
    allow_poll_completion: bool,
}

fn default_true() -> bool {
    true
}

/// Approved built-in loopback profiles (`managed_policy::approved`). Returns
/// the origins each profile requires in `authorization_origins`.
fn approved_loopback_profile(
    provider: &str,
    method: u64,
    id: &str,
) -> Option<&'static [&'static str]> {
    match (provider, method, id) {
        ("autoclaw-intl", 0, "autoclaw-intl.zai.v1") => Some(&[]),
        ("autoclaw-intl", 1, "autoclaw-intl.google.v1") => Some(&["https://accounts.google.com"]),
        ("catpaw", 0, "catpaw.passport.v1") => Some(&["https://catpaw.meituan.com"]),
        ("kiro", 0, "kiro.portal.v1") => Some(&["https://app.kiro.dev"]),
        ("kiro", 0, "kiro.aws.v1") => Some(KIRO_AWS_ORIGINS),
        ("trae", 0, "trae.pkce.v1") => Some(&["https://www.trae.cn"]),
        _ => None,
    }
}

/// Built-in profile ids that custom loopback profiles may not reuse
/// (`managed_policy::LEGACY_BUILTIN_PROFILE_IDS` in A2A v3.7.6). Only exact
/// collisions are rejected — migrated ids such as `trae.pkce.v2` or
/// `kiro.aws.v2` remain valid custom ids.
const LEGACY_BUILTIN_PROFILE_IDS: &[&str] = &[
    "autoclaw-intl.zai.v1",
    "autoclaw-intl.google.v1",
    "catpaw.passport.v1",
    "kiro.portal.v1",
    "kiro.aws.v1",
    "trae.pkce.v1",
];
/// `managed_policy::MAX_CUSTOM_PORTS` (A2A v3.7.6).
const MAX_CUSTOM_PORTS: usize = 16;
/// `managed_policy::MAX_AUTHORIZATION_ORIGINS` (A2A v3.7.6).
const MAX_AUTHORIZATION_ORIGINS: usize = 48;

fn valid_custom_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || matches!(*byte, b'.' | b'_' | b'-')
        })
        && !LEGACY_BUILTIN_PROFILE_IDS.contains(&id)
}

fn valid_custom_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 256
        && !path.contains("//")
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/-._~".contains(&byte))
        && (path == "/"
            || path[1..]
                .split('/')
                .all(|part| !matches!(part, "" | "." | "..")))
}

fn valid_param_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        && !matches!(name, "__proto__" | "prototype" | "constructor")
}

fn valid_public_https_origin(origin: &str) -> bool {
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.port_or_known_default() == Some(443)
        && parsed.path() == "/"
        && parsed.query().is_none()
        && parsed.fragment().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.origin().ascii_serialization() == origin
        && host != "localhost"
        && !host.ends_with(".localhost")
        && !host.ends_with(".local")
        && !host.ends_with(".internal")
        && !host.ends_with(".home.arpa")
        && host.parse::<IpAddr>().is_err()
        && host.contains('.')
}

/// Validate a `wasm.json` `managed_login` declaration.
pub(super) fn validate_managed_login(provider: &str, value: &Value) -> Result<(), String> {
    let declaration: ManagedLoginDeclaration = serde_json::from_value(value.clone())
        .map_err(|_| "managed_login declaration has an invalid shape".to_string())?;
    if declaration.methods.is_empty()
        || declaration.methods.len() > 16
        || declaration
            .methods
            .iter()
            .any(|index| *index > 9_007_199_254_740_991)
        || declaration.methods.iter().collect::<HashSet<_>>().len() != declaration.methods.len()
        || declaration.loopback_profiles.len() > 8
        || declaration.custom_loopback_profiles.len() > 8
        || declaration.authorization_origins.len() > MAX_AUTHORIZATION_ORIGINS
    {
        return Err("managed_login declaration is invalid".into());
    }
    let mut approved_origins: HashSet<String> = HashSet::new();
    let mut required_origins: HashSet<String> = HashSet::new();
    let mut profiles: HashSet<String> = HashSet::new();
    for id in &declaration.loopback_profiles {
        if !profiles.insert(id.clone()) {
            return Err("managed_login loopback profile is duplicated".into());
        }
        let origins = declaration
            .methods
            .iter()
            .find_map(|index| approved_loopback_profile(provider, *index, id))
            .ok_or_else(|| "managed_login loopback profile is not approved".to_string())?;
        required_origins.extend(origins.iter().map(|origin| (*origin).to_string()));
        approved_origins.extend(origins.iter().map(|origin| (*origin).to_string()));
    }
    for custom in &declaration.custom_loopback_profiles {
        if !valid_custom_id(&custom.id) || !profiles.insert(custom.id.clone()) {
            return Err("managed_login custom loopback profile id is invalid or duplicated".into());
        }
        if !declaration.methods.contains(&custom.method) {
            return Err(
                "managed_login custom loopback profile must bind a declared method index".into(),
            );
        }
        if !matches!(custom.host.as_str(), "127.0.0.1" | "localhost")
            || !valid_custom_path(&custom.path)
        {
            return Err(
                "managed_login custom loopback only allows 127.0.0.1/localhost and canonical paths"
                    .into(),
            );
        }
        if custom.ports.is_empty() || custom.ports.len() > MAX_CUSTOM_PORTS {
            return Err("managed_login custom loopback requires 1..=16 ports".into());
        }
        let mut seen_ports = HashSet::new();
        for port in &custom.ports {
            if (*port != 0 && *port < 1024) || !seen_ports.insert(*port) {
                return Err(
                    "managed_login custom loopback ports must be 0 or 1024..=65535 and unique"
                        .into(),
                );
            }
        }
        if custom.authorization_origins.is_empty()
            || custom.authorization_origins.len() > MAX_AUTHORIZATION_ORIGINS
        {
            return Err(
                "managed_login custom loopback requires 1..=48 exact HTTPS authorization origins"
                    .into(),
            );
        }
        for origin in &custom.authorization_origins {
            if !valid_public_https_origin(origin) {
                return Err(
                    "managed_login custom loopback authorization origin must be public HTTPS"
                        .into(),
                );
            }
            approved_origins.insert(origin.clone());
        }
        if !custom.require_state {
            if custom.state_param.is_some() {
                return Err(
                    "managed_login custom loopback cannot declare state_param without state check"
                        .into(),
                );
            }
            if custom.ports != [0] {
                return Err(
                    "managed_login custom loopback without state check must use random port [0]"
                        .into(),
                );
            }
        }
        let state_param = custom.state_param.as_deref().unwrap_or("state");
        if custom.require_state && (!valid_param_name(state_param) || state_param == "error") {
            return Err("managed_login custom loopback state_param is invalid".into());
        }
        let code_param = custom.code_param.as_deref().unwrap_or("code");
        if !valid_param_name(code_param) || code_param == "error" {
            return Err("managed_login custom loopback code_param is invalid".into());
        }
        if custom.require_state && code_param == state_param {
            return Err("managed_login custom loopback code_param equals state_param".into());
        }
        if !custom.redirect_in_query && custom.redirect_param.is_some() {
            return Err(
                "managed_login custom loopback cannot declare redirect_param without redirect check"
                    .into(),
            );
        }
        if custom.redirect_in_query {
            let redirect_param = custom.redirect_param.as_deref().unwrap_or("redirect_uri");
            if !valid_param_name(redirect_param) {
                return Err("managed_login custom loopback redirect_param is invalid".into());
            }
            if custom.require_state && redirect_param == state_param {
                return Err(
                    "managed_login custom loopback redirect_param equals state_param".into(),
                );
            }
        }
        let _ = custom.callback_method;
        let _ = custom.allow_poll_completion;
    }
    let mut origins = HashSet::new();
    for origin in &declaration.authorization_origins {
        let Ok(parsed) = url::Url::parse(origin) else {
            return Err("managed_login authorization origin is malformed".into());
        };
        if parsed.scheme() != "https"
            || parsed.port_or_known_default() != Some(443)
            || parsed.path() != "/"
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.origin().ascii_serialization() != *origin
            || !approved_origins.contains(origin.as_str())
            || !origins.insert(origin.clone())
        {
            return Err(
                "managed_login authorization origins must be approved exact HTTPS origins".into(),
            );
        }
    }
    if !required_origins.is_subset(&origins) {
        return Err(
            "managed_login authorization origins must include every loopback profile origin".into(),
        );
    }
    for custom in &declaration.custom_loopback_profiles {
        if !origins.is_empty()
            && !custom
                .authorization_origins
                .iter()
                .all(|origin| origins.contains(origin))
        {
            return Err(
                "managed_login authorization origins must include every custom loopback origin"
                    .into(),
            );
        }
    }
    Ok(())
}

// ─── http.account-origin.v1 ────────────────────────────────────────────────

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountOriginDeclaration {
    secret_field: String,
    base_path: String,
    host_suffix: String,
    routes: Vec<AccountOriginRoute>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountOriginRoute {
    method: String,
    path: String,
}

fn account_origin_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

fn account_origin_path(value: &str) -> bool {
    value.starts_with('/')
        && value.len() <= 512
        && (value == "/" || !value.ends_with('/'))
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/-._~".contains(&byte))
        && (value == "/"
            || value[1..]
                .split('/')
                .all(|part| !matches!(part, "" | "." | "..")))
}

/// Parsed `account_origin` declaration.
pub(super) struct AccountOrigin(AccountOriginDeclaration);

impl AccountOrigin {
    pub(super) fn contains_host(&self, host: &str) -> bool {
        let declaration = &self.0;
        host.ends_with(&declaration.host_suffix) && host.len() > declaration.host_suffix.len()
    }

    /// Mirrors `origin_policy::overlaps_account_origin`: static origins must
    /// not overlap the delegated account-origin suffix.
    pub(super) fn overlaps_origin(&self, rule: &OriginRule) -> bool {
        match rule {
            OriginRule::SingleLevelWildcard { suffix } => {
                let dotted = format!(".{suffix}");
                self.0.host_suffix == dotted
                    || self.contains_host(suffix)
                    || self.0.host_suffix.ends_with(&dotted)
            }
            OriginRule::Exact { host, .. } => self.contains_host(host),
        }
    }
}

/// Validate and parse a `wasm.json` `account_origin` declaration.
pub(super) fn parse_account_origin(value: &Value) -> Result<AccountOrigin, String> {
    let declaration: AccountOriginDeclaration = serde_json::from_value(value.clone())
        .map_err(|_| "account_origin declaration has an invalid shape".to_string())?;
    let suffix = declaration
        .host_suffix
        .strip_prefix('.')
        .ok_or_else(|| "account_origin host_suffix must start with '.'".to_string())?;
    let labels: Vec<_> = suffix.split('.').collect();
    if !account_origin_identifier(&declaration.secret_field)
        || !account_origin_path(&declaration.base_path)
        || suffix.len() > 252
        || labels.len() < 4
        || labels.iter().any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
        || labels.last().is_none_or(|label| {
            label.len() < 2 || !label.bytes().all(|byte| byte.is_ascii_lowercase())
        })
        || matches!(
            labels.last().copied(),
            Some("local" | "localhost" | "internal" | "invalid" | "test" | "example" | "onion")
        )
        || suffix.ends_with(".home.arpa")
        || suffix.parse::<IpAddr>().is_ok()
        || declaration.routes.is_empty()
        || declaration.routes.len() > 16
    {
        return Err("account_origin secret_field, base_path or delegated suffix is invalid".into());
    }
    let mut routes = HashSet::new();
    if declaration.routes.iter().any(|route| {
        !matches!(route.method.as_str(), "GET" | "POST")
            || !account_origin_path(&route.path)
            || !routes.insert((&route.method, &route.path))
    }) {
        return Err("account_origin routes must be unique exact GET/POST paths".into());
    }
    Ok(AccountOrigin(declaration))
}

// ─── http.managed-task.v1 ──────────────────────────────────────────────────

fn managed_task_profile_name(provider: &str) -> Option<&'static str> {
    match provider {
        "monkeycode" => Some("monkeycode.cn.task.v1"),
        "monkeycode-intl" => Some("monkeycode.intl.task.v1"),
        _ => None,
    }
}

/// Validate a `wasm.json` `managed_task` declaration and return its selected
/// fixed profile (if any). Upstream allows at most one profile.
pub(super) fn parse_managed_task(value: &Value) -> Result<Option<String>, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "managed_task declaration must be an object".to_string())?;
    if obj.len() != 1 || !obj.contains_key("profiles") {
        return Err("managed_task declaration only allows the profiles field".into());
    }
    let profiles = obj
        .get("profiles")
        .and_then(Value::as_array)
        .ok_or_else(|| "managed_task profiles must be an array".to_string())?;
    if profiles.len() > 1 {
        return Err("managed_task allows at most one fixed profile".into());
    }
    let mut selected = None;
    for item in profiles {
        let entry = item
            .as_object()
            .ok_or_else(|| "managed_task profile entry must be an object".to_string())?;
        if entry.len() != 1 || !entry.contains_key("profile") {
            return Err("managed_task profile entry only allows the profile field".into());
        }
        let profile = entry
            .get("profile")
            .and_then(Value::as_str)
            .ok_or_else(|| "managed_task profile must be a string".to_string())?;
        if !matches!(profile, "monkeycode.cn.task.v1" | "monkeycode.intl.task.v1") {
            return Err("managed_task profile is not an approved fixed profile".into());
        }
        selected = Some(profile.to_string());
    }
    let encoded =
        serde_json::to_vec(value).map_err(|_| "managed_task declaration is invalid".to_string())?;
    if encoded.len() > 1024 {
        return Err("managed_task declaration exceeds 1024 bytes".into());
    }
    if let Some(profile) = &selected {
        if !matches!(
            profile.as_str(),
            "monkeycode.cn.task.v1" | "monkeycode.intl.task.v1"
        ) {
            return Err("managed_task profile is not approved".into());
        }
    }
    Ok(selected)
}

/// Check that a declared managed-task profile matches the provider region.
pub(super) fn managed_task_matches_provider(
    provider: &str,
    selected: Option<&str>,
) -> Result<(), String> {
    if let Some(profile) = selected {
        if managed_task_profile_name(provider) != Some(profile) {
            return Err("managed_task profile does not match the provider region".into());
        }
    }
    Ok(())
}

// ─── sanitize_rules ────────────────────────────────────────────────────────

const MAX_PLUGIN_SANITIZE_RULES: usize = 32;
const MAX_PLUGIN_SANITIZE_PATTERN_CHARS: usize = 1024;
const MAX_PLUGIN_SANITIZE_REPLACEMENT_CHARS: usize = 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SanitizeRuleDeclaration {
    id: String,
    name: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    match_type: SanitizeMatchType,
    pattern: String,
    #[serde(default)]
    replacement: String,
    #[serde(default)]
    repeat: bool,
    #[serde(default)]
    roles: Vec<SanitizeRoleName>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum SanitizeMatchType {
    #[default]
    Literal,
    Regex,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum SanitizeRoleName {
    System,
    Developer,
    User,
    Assistant,
    Tool,
    Function,
}

/// Validate a `wasm.json` `sanitize_rules` declaration against the upstream
/// plugin rule limits. Runtime application of plugin-declared rules is not
/// wired yet and is recorded in `docs/PLUGIN-COMPAT-RUNTIME.md`.
pub(super) fn validate_sanitize_rules(value: &Value) -> Result<(), String> {
    if value.is_null() {
        return Ok(());
    }
    let rows = value
        .as_array()
        .ok_or_else(|| "sanitize_rules must be an array".to_string())?;
    if rows.len() > MAX_PLUGIN_SANITIZE_RULES {
        return Err(format!(
            "sanitize_rules allows at most {MAX_PLUGIN_SANITIZE_RULES} entries"
        ));
    }
    let mut ids = HashSet::new();
    for (index, row) in rows.iter().enumerate() {
        let rule: SanitizeRuleDeclaration = serde_json::from_value(row.clone())
            .map_err(|_| format!("sanitize_rules entry {} has an invalid shape", index + 1))?;
        if rule.id.is_empty()
            || rule.id.len() > 64
            || !rule
                .id
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
        {
            return Err(format!(
                "sanitize_rules entry {} id must be 1..=64 alphanumerics, '-' or '_'",
                index + 1
            ));
        }
        if !ids.insert(rule.id.clone()) {
            return Err(format!("duplicate sanitize_rules id: {}", rule.id));
        }
        let name = rule.name.trim();
        if name.is_empty() || name.chars().count() > 128 {
            return Err(format!(
                "sanitize_rules entry {} name must be 1..=128 characters",
                index + 1
            ));
        }
        if rule.pattern.trim().is_empty()
            || rule.pattern.chars().count() > MAX_PLUGIN_SANITIZE_PATTERN_CHARS
        {
            return Err(format!(
                "sanitize_rules entry {} pattern must be non-empty and at most {} characters",
                index + 1,
                MAX_PLUGIN_SANITIZE_PATTERN_CHARS
            ));
        }
        if rule.replacement.chars().count() > MAX_PLUGIN_SANITIZE_REPLACEMENT_CHARS {
            return Err(format!(
                "sanitize_rules entry {} replacement exceeds {} characters",
                index + 1,
                MAX_PLUGIN_SANITIZE_REPLACEMENT_CHARS
            ));
        }
        if rule.repeat
            && (rule.match_type != SanitizeMatchType::Regex || !rule.replacement.is_empty())
        {
            return Err(format!(
                "sanitize_rules entry {} only regex deletion rules can set repeat",
                index + 1
            ));
        }
        if rule.match_type == SanitizeMatchType::Regex {
            regex::RegexBuilder::new(&rule.pattern)
                .size_limit(1024 * 1024)
                .build()
                .map_err(|_| {
                    format!(
                        "sanitize_rules entry {} regex pattern is invalid",
                        index + 1
                    )
                })?;
        }
        let _ = rule.enabled;
        let _ = rule.roles;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn custom_login(custom: Value, top_origins: Option<Vec<String>>) -> Value {
        let mut obj = json!({
            "methods": [0],
            "custom_loopback_profiles": [custom],
        });
        if let Some(origins) = top_origins {
            obj["authorization_origins"] = json!(origins);
        }
        obj
    }

    #[test]
    fn custom_loopback_allows_migrated_v2_ids_ten_ports_and_blocks_legacy_collisions() {
        // Mirrors A2A v3.7.6 managed_policy.rs
        // `custom_loopback_allows_migrated_v2_ids_ten_ports_and_blocks_legacy_collisions`.
        let valid = json!({
            "methods": [0],
            "custom_loopback_profiles": [
                {
                    "id": "trae.pkce.v2",
                    "method": 0,
                    "host": "127.0.0.1",
                    "path": "/authorize",
                    "ports": [0],
                    "authorization_origins": ["https://www.trae.cn"]
                },
                {
                    "id": "kiro.aws.v2",
                    "method": 0,
                    "host": "127.0.0.1",
                    "path": "/oauth/callback",
                    "ports": [3128, 4649, 6588, 8008, 9091, 49153, 50153, 51153, 52153, 53153],
                    "authorization_origins": [
                        "https://oidc.us-east-1.amazonaws.com",
                        "https://oidc.eu-central-1.amazonaws.com",
                        "https://oidc.ap-northeast-1.amazonaws.com",
                        "https://oidc.ap-southeast-1.amazonaws.com",
                        "https://oidc.us-west-2.amazonaws.com"
                    ]
                }
            ]
        });
        validate_managed_login("any-provider", &valid).expect("v2 ids and 10 ports must validate");

        for legacy in LEGACY_BUILTIN_PROFILE_IDS {
            let collides = custom_login(
                json!({
                    "id": legacy,
                    "method": 0,
                    "host": "127.0.0.1",
                    "path": "/cb",
                    "ports": [0],
                    "authorization_origins": ["https://auth.example.com"]
                }),
                None,
            );
            assert!(
                validate_managed_login("any-provider", &collides).is_err(),
                "{legacy} must be rejected as exact legacy id collision"
            );
        }

        // Non-legacy ids sharing the old prefixes stay allowed.
        for id in [
            "trae.custom.v2",
            "kiro.custom.v2",
            "catpaw.custom",
            "autoclaw-intl.custom",
        ] {
            let value = custom_login(
                json!({
                    "id": id,
                    "method": 0,
                    "host": "127.0.0.1",
                    "path": "/cb",
                    "ports": [18432],
                    "authorization_origins": ["https://auth.example.com"]
                }),
                None,
            );
            assert!(
                validate_managed_login("any-provider", &value).is_ok(),
                "{id} should pass"
            );
        }
    }

    #[test]
    fn custom_loopback_enforces_16_ports_and_48_origins_limits() {
        let sixteen_ports: Vec<u16> = (18432..18448).collect();
        let origins_48: Vec<String> = (0..48)
            .map(|i| format!("https://a{i}.example.com"))
            .collect();
        let ok_value = custom_login(
            json!({
                "id": "demo.oauth.v2",
                "method": 0,
                "host": "localhost",
                "path": "/oauth/callback",
                "ports": sixteen_ports,
                "authorization_origins": origins_48.clone(),
            }),
            Some(origins_48),
        );
        validate_managed_login("demo", &ok_value).expect("16 ports and 48 origins must validate");

        let seventeen_ports: Vec<u16> = (18432..18449).collect();
        let too_many_ports = custom_login(
            json!({
                "id": "demo.oauth.v2",
                "method": 0,
                "host": "127.0.0.1",
                "path": "/cb",
                "ports": seventeen_ports,
                "authorization_origins": ["https://a0.example.com"],
            }),
            None,
        );
        assert!(validate_managed_login("demo", &too_many_ports).is_err());

        let origins_49: Vec<String> = (0..49)
            .map(|i| format!("https://a{i}.example.com"))
            .collect();
        let too_many_custom_origins = custom_login(
            json!({
                "id": "demo.oauth.v2",
                "method": 0,
                "host": "127.0.0.1",
                "path": "/cb",
                "ports": [0],
                "authorization_origins": origins_49.clone(),
            }),
            None,
        );
        assert!(validate_managed_login("demo", &too_many_custom_origins).is_err());

        // Top-level authorization_origins cap also aligns with upstream 48.
        let too_many_top_origins = json!({
            "methods": [0],
            "custom_loopback_profiles": [{
                "id": "demo.oauth.v2",
                "method": 0,
                "host": "127.0.0.1",
                "path": "/cb",
                "ports": [0],
                "authorization_origins": ["https://a0.example.com"]
            }],
            "authorization_origins": (0..49).map(|i| format!("https://a{i}.example.com")).collect::<Vec<_>>(),
        });
        assert!(validate_managed_login("demo", &too_many_top_origins).is_err());
    }
}
