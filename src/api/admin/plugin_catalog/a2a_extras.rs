//! Admin-only A2A Plugins Page parity endpoints.
//!
//! Covers settings, diagnostics, startup status, reload, per-provider toggles,
//! archive ZIP export, source metadata, missing-plugin account recovery,
//! Cline header overrides, and ZCode captcha pool cadence settings.
//! Every handler checks administrator authorization before accessing state.

use std::collections::BTreeMap;

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
use crate::plugin_runtime::{global_registry, RunnerState};

type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), ReplyError>;

const SETTINGS_KEY: &str = "plugin_settings:v1";
const PROVIDER_TOGGLES_KEY: &str = "plugin_provider_toggles:v1";
const SOURCE_META_KEY: &str = "plugin_source_meta:v1";
const CAPTCHA_POOL_KEY: &str = "zcode_captcha_pool:v1";

const MAX_HEADER_ENTRIES: usize = 64;
const MAX_HEADER_KEY_LEN: usize = 128;
const MAX_HEADER_VAL_LEN: usize = 2048;
const FIXED_CLINE_HEADERS: [&str; 4] = ["Authorization", "Content-Type", "Accept", "X-Task-ID"];

fn reply(data: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

fn valid_plugin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

#[cfg(feature = "sqlite-kv")]
fn now_utc_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn runner_state_str(state: RunnerState) -> &'static str {
    match state {
        RunnerState::NotReady => "not_ready",
        RunnerState::Ready => "ready",
        RunnerState::Draining => "draining",
        RunnerState::Failed => "failed",
        RunnerState::Disabled => "disabled",
    }
}

// ── Plugin settings (`GET/PATCH /api/plugins/settings`) ─────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginSettings {
    #[serde(default = "default_mode")]
    pub(crate) check_mode: String,
    #[serde(default = "default_true")]
    pub(crate) auto_check: bool,
    #[serde(default = "default_interval")]
    pub(crate) interval: u32,
    #[serde(default = "default_mode")]
    pub(crate) channel_mode: String,
    #[serde(default = "default_true")]
    pub(crate) stable: bool,
    #[serde(default)]
    pub(crate) beta: bool,
    #[serde(default)]
    pub(crate) auto_update: bool,
    #[serde(default = "default_proxy_mode")]
    pub(crate) proxy_mode: String,
    #[serde(default)]
    pub(crate) proxy_id: String,
}

fn default_mode() -> String {
    "follow".to_owned()
}

fn default_true() -> bool {
    true
}

fn default_interval() -> u32 {
    60
}

fn default_proxy_mode() -> String {
    "system".to_owned()
}

impl Default for PluginSettings {
    fn default() -> Self {
        Self {
            check_mode: default_mode(),
            auto_check: true,
            interval: default_interval(),
            channel_mode: default_mode(),
            stable: true,
            beta: false,
            auto_update: false,
            proxy_mode: default_proxy_mode(),
            proxy_id: String::new(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginSettingsPatch {
    pub(crate) check_mode: Option<String>,
    pub(crate) auto_check: Option<bool>,
    pub(crate) interval: Option<u32>,
    pub(crate) channel_mode: Option<String>,
    pub(crate) stable: Option<bool>,
    pub(crate) beta: Option<bool>,
    pub(crate) auto_update: Option<bool>,
    pub(crate) proxy_mode: Option<String>,
    pub(crate) proxy_id: Option<String>,
}

fn load_settings(state: &AppState) -> PluginSettings {
    state
        .alert_store
        .get::<PluginSettings>(SETTINGS_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// Effective update-channel policy: whether prerelease releases may be offered
/// as update candidates. `follow` inherits the software update preference
/// (`update.include_prerelease`); `custom` uses the saved stable/beta switches
/// (the patch endpoint refuses a custom mode with both switched off).
pub(crate) fn channel_allows_prerelease(
    settings: &PluginSettings,
    config: &crate::config::AppConfig,
) -> bool {
    if settings.channel_mode == "custom" {
        settings.beta
    } else {
        config.update.include_prerelease
    }
}

/// Resolve the effective update-channel policy from the persisted plugin
/// settings and the current configuration.
pub(crate) fn effective_channel_allows_prerelease(
    state: &AppState,
    config: &crate::config::AppConfig,
) -> bool {
    channel_allows_prerelease(&load_settings(state), config)
}

/// Whether the operator enabled automatic plugin updates in the plugin
/// settings. The scheduled catalog check upgrades only already-approved,
/// permission-unchanged candidates while this is on.
pub(crate) fn auto_update_enabled(state: &AppState) -> bool {
    load_settings(state).auto_update
}

/// Persist the automatic plugin update switch. Shared by the plugin settings
/// dialog and the `pluginCatalogCheck` task-level `autoUpdate` patch so both
/// surfaces read and write one persisted value.
pub(crate) fn set_auto_update(state: &AppState, value: bool) -> Result<(), String> {
    let mut settings = load_settings(state);
    settings.auto_update = value;
    state
        .alert_store
        .put(SETTINGS_KEY, &settings)
        .map(|_| ())
        .map_err(|_| "保存插件自动更新设置失败".to_string())
}

/// Effective outbound proxy policy for plugin source/package downloads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PluginProxyChoice {
    System,
    Direct,
    Pool(String),
}

fn proxy_choice_from(settings: &PluginSettings) -> Result<PluginProxyChoice, String> {
    match settings.proxy_mode.as_str() {
        "system" => Ok(PluginProxyChoice::System),
        "direct" => Ok(PluginProxyChoice::Direct),
        "pool" => {
            let id = settings.proxy_id.trim();
            if id.is_empty() {
                return Err("Proxy pool mode requires selecting a proxy pool node".to_owned());
            }
            match crate::proxy_pool::resolve_proxy(Some(&format!("pool:{id}"))) {
                Ok(Some(url)) if !url.trim().is_empty() => Ok(PluginProxyChoice::Pool(url)),
                _ => Err("Selected proxy pool node is missing, disabled, or invalid".to_owned()),
            }
        }
        _ => Err("Invalid proxyMode".to_owned()),
    }
}

pub(crate) fn outbound_proxy_choice(
    store: &crate::storage::FileStore,
) -> Result<PluginProxyChoice, String> {
    let settings = store
        .get::<PluginSettings>(SETTINGS_KEY)
        .map_err(|err| format!("Could not read plugin proxy settings: {err}"))?
        .unwrap_or_default();
    proxy_choice_from(&settings)
}

/// `GET /api/plugins/settings`
fn effective_settings_json(settings: &PluginSettings, config: &crate::config::AppConfig) -> Value {
    let follow_check = config.scheduled_tasks.plugin_catalog_check_mode
        == crate::scheduled_tasks::types::CHECK_MODE_FOLLOW;
    let effective_check_mode = if follow_check { "follow" } else { "custom" };
    let task = if follow_check {
        config.scheduled_tasks.update_check
    } else {
        config.scheduled_tasks.plugin_catalog_check
    };
    let auto_check = if follow_check {
        task.enabled
    } else {
        settings.auto_check
    };
    let interval = if follow_check {
        u32::try_from(task.interval).unwrap_or(60).clamp(1, 1440)
    } else {
        settings.interval
    };
    let (stable, beta) = if settings.channel_mode == "custom" {
        (settings.stable, settings.beta)
    } else {
        (true, config.update.include_prerelease)
    };
    json!({
        "checkMode": effective_check_mode,
        "autoCheck": auto_check,
        "interval": interval,
        "channelMode": settings.channel_mode,
        "stable": stable,
        "beta": beta,
        "autoUpdate": settings.auto_update,
        "proxyMode": settings.proxy_mode,
        "proxyId": settings.proxy_id,
        "scheduleIntegrated": true,
    })
}

pub(crate) async fn get_settings(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let settings = load_settings(&state);
    let config = state.config_manager.get().await;
    Ok(reply(effective_settings_json(&settings, &config)))
}

/// `PATCH /api/plugins/settings`
pub(crate) async fn patch_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(patch): Json<PluginSettingsPatch>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let mut settings = load_settings(&state);
    if let Some(mode) = patch.check_mode {
        if !matches!(mode.as_str(), "follow" | "custom") {
            return Err(error_response(
                "Invalid checkMode: must be follow or custom",
                StatusCode::BAD_REQUEST,
            ));
        }
        settings.check_mode = mode;
    }
    if let Some(auto_check) = patch.auto_check {
        settings.auto_check = auto_check;
    }
    if let Some(interval) = patch.interval {
        if !(1..=1440).contains(&interval) {
            return Err(error_response(
                "interval must be between 1 and 1440 minutes",
                StatusCode::BAD_REQUEST,
            ));
        }
        settings.interval = interval;
    }
    if let Some(mode) = patch.channel_mode {
        if !matches!(mode.as_str(), "follow" | "custom") {
            return Err(error_response(
                "Invalid channelMode: must be follow or custom",
                StatusCode::BAD_REQUEST,
            ));
        }
        settings.channel_mode = mode;
    }
    if let Some(stable) = patch.stable {
        settings.stable = stable;
    }
    if let Some(beta) = patch.beta {
        settings.beta = beta;
    }
    if settings.channel_mode == "custom" && !settings.stable && !settings.beta {
        return Err(error_response(
            "At least one update channel (stable or beta) must be enabled",
            StatusCode::BAD_REQUEST,
        ));
    }
    if let Some(auto_update) = patch.auto_update {
        // Automatic updates only ever activate candidates that are already
        // approved and verified by the scheduled catalog check; enabling this
        // switch never grants an approval or bypasses permission changes.
        settings.auto_update = auto_update;
    }
    if let Some(proxy_mode) = patch.proxy_mode {
        if !matches!(proxy_mode.as_str(), "system" | "direct" | "pool") {
            return Err(error_response(
                "Invalid proxyMode: must be system, direct, or pool",
                StatusCode::BAD_REQUEST,
            ));
        }
        settings.proxy_mode = proxy_mode;
    }
    if let Some(proxy_id) = patch.proxy_id {
        if proxy_id.len() > 128 {
            return Err(error_response(
                "proxyId is too long",
                StatusCode::BAD_REQUEST,
            ));
        }
        settings.proxy_id = proxy_id;
    }
    if let Err(message) = proxy_choice_from(&settings) {
        return Err(error_response(&message, StatusCode::BAD_REQUEST));
    }
    let saved = state.alert_store.put(SETTINGS_KEY, &settings).is_ok();

    // Wire checkMode / autoCheck / interval into the real scheduler so the
    // background catalog check honors these settings instead of only KV.
    let patch_task = if settings.check_mode == "follow" {
        crate::scheduled_tasks::types::IntervalTaskPatch {
            enabled: None,
            interval: None,
            check_mode: Some(crate::scheduled_tasks::types::CHECK_MODE_FOLLOW.to_owned()),
            auto_update: None,
        }
    } else {
        crate::scheduled_tasks::types::IntervalTaskPatch {
            enabled: Some(settings.auto_check),
            interval: Some(i64::from(settings.interval)),
            check_mode: Some(crate::scheduled_tasks::types::CHECK_MODE_CUSTOM.to_owned()),
            auto_update: None,
        }
    };
    if let Err(message) = crate::scheduled_tasks::configure(
        &state,
        crate::scheduled_tasks::TASK_PLUGIN_CATALOG_CHECK,
        patch_task,
    )
    .await
    {
        return Err(error_response(
            &format!("保存插件检查排期失败: {message}"),
            StatusCode::BAD_REQUEST,
        ));
    }

    let config = state.config_manager.get().await;
    let mut payload = effective_settings_json(&settings, &config);
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("saved".to_owned(), Value::Bool(saved));
    }
    Ok(reply(payload))
}

// ── Diagnostics & startup status ────────────────────────────────────────────

/// `GET /api/plugins/diagnostics`
pub(crate) async fn get_diagnostics(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let descriptors = global_registry().status();
    let runner_count = descriptors.len();
    let active_runners = descriptors
        .iter()
        .filter(|d| d.state == RunnerState::Ready)
        .count();
    let last_error = descriptors.iter().find_map(|d| d.last_error.clone());
    let failed_runners = descriptors
        .iter()
        .filter(|d| d.state == RunnerState::Failed)
        .count();
    #[cfg(feature = "sqlite-kv")]
    let storage_available = state.alert_store.supports_plugin_metadata();
    #[cfg(not(feature = "sqlite-kv"))]
    let storage_available = false;
    let host_ready = storage_available && failed_runners == 0;
    let plugins_dir = state
        .data_dir
        .join("plugin-artifacts")
        .display()
        .to_string();
    let target = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    Ok(reply(json!({
        "pluginsDir": plugins_dir,
        "target": target,
        "protocol": "1",
        "host": {
            "running": storage_available,
            "ready": host_ready,
            "runnerCount": runner_count,
            "activeRunners": active_runners,
            "failedRunners": failed_runners,
            "storageAvailable": storage_available,
            "lastError": last_error,
        },
        "runtime": {
            "supported": false,
            "host": "none",
            "reason": "no_bun_host",
        },
    })))
}

/// `GET /api/plugins/startup`
pub(crate) async fn get_startup(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let items: Vec<Value> = global_registry()
        .status()
        .into_iter()
        .map(|d| {
            json!({
                "id": d.plugin_id,
                "version": d.version,
                "family": d.family.as_str(),
                "state": runner_state_str(d.state),
                "ready": d.state == RunnerState::Ready,
                "error": d.last_error,
                "activeLeases": d.active_leases,
                "consecutiveFailures": d.consecutive_failures,
            })
        })
        .collect();
    Ok(reply(json!({ "items": items })))
}

// ── Reload single plugin runner (`POST /api/plugins/reload`) ────────────────

#[derive(Debug, Deserialize)]
pub(crate) struct ReloadRequest {
    id: String,
}

/// `POST /api/plugins/reload`
pub(crate) async fn reload_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ReloadRequest>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    if !valid_plugin_id(&body.id) {
        return Err(error_response("Invalid plugin id", StatusCode::BAD_REQUEST));
    }
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let data_dir = state.data_dir.clone();
        let plugin_id = body.id.clone();
        let (reloaded, runner_attached, runtime_authorized, message) =
            tokio::task::spawn_blocking(move || {
                let _ = crate::plugin_runtime::assembly::uninstall_runner(
                    global_registry(),
                    &plugin_id,
                );
                let result = crate::plugin_package::runner_install::sync_plugin_global(
                    &store, &data_dir, &plugin_id,
                );
                let status = crate::plugin_package::runner_install::runner_status(
                    global_registry(),
                    &plugin_id,
                );
                match result {
                    Ok(_) => (true, status.attached, status.runtime_authorized, None),
                    Err(err) => (
                        false,
                        status.attached,
                        status.runtime_authorized,
                        Some(err.to_string()),
                    ),
                }
            })
            .await
            .map_err(|_| {
                error_response(
                    "Could not reload plugin runner",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?;
        Ok(reply(json!({
            "id": body.id,
            "reloaded": reloaded,
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "error": message,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(error_response(
            "Plugin reload requires local SQLite transactional storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

// ── Per-provider enable/disable toggles ─────────────────────────────────────

type ProviderToggleMap = BTreeMap<String, BTreeMap<String, bool>>;

fn load_provider_toggles(state: &AppState) -> ProviderToggleMap {
    state
        .alert_store
        .get::<ProviderToggleMap>(PROVIDER_TOGGLES_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// `GET /api/plugins/providers-state`
pub(crate) async fn get_providers_state(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let providers = load_provider_toggles(&state);
    Ok(reply(json!({ "providers": providers })))
}

#[derive(Debug, Deserialize)]
pub(crate) struct ProviderToggleRequest {
    id: String,
    provider: String,
    enabled: bool,
}

/// `POST /api/plugins/provider`
pub(crate) async fn set_provider_toggle(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ProviderToggleRequest>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    if !valid_plugin_id(&body.id) || !valid_plugin_id(&body.provider) {
        return Err(error_response(
            "Invalid plugin or provider id",
            StatusCode::BAD_REQUEST,
        ));
    }
    let mut providers = load_provider_toggles(&state);
    providers
        .entry(body.id.clone())
        .or_default()
        .insert(body.provider.clone(), body.enabled);
    if let Err(err) = state.alert_store.put(PROVIDER_TOGGLES_KEY, &providers) {
        tracing::warn!(%err, "failed to persist plugin provider toggles");
        return Err(error_response(
            "Failed to persist provider toggle",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    Ok(reply(json!({
        "id": body.id,
        "provider": body.provider,
        "enabled": body.enabled,
        "providers": providers,
    })))
}

// ── Export installed plugin archive (`GET /api/plugins/:id/export`) ─────────

/// `GET /api/plugins/:id/export`
pub(crate) async fn export_plugin(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    if !valid_plugin_id(&plugin_id) {
        return Err(error_response("Invalid plugin id", StatusCode::BAD_REQUEST));
    }
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::artifacts::ArtifactStore;
        use crate::plugin_package::center::{Category, Registry};
        use crate::plugin_package::PackageKind;
        use base64::Engine as _;

        let store = state.alert_store.clone();
        let data_dir = state.data_dir.clone();
        let id_owned = plugin_id.clone();
        let exported = tokio::task::spawn_blocking(move || {
            let registry = Registry::with_artifacts(store.as_ref(), &data_dir).map_err(|_| {
                error_response("Registry unavailable", StatusCode::SERVICE_UNAVAILABLE)
            })?;
            let installs = registry.list_installs().map_err(|_| {
                error_response("Could not read installs", StatusCode::INTERNAL_SERVER_ERROR)
            })?;
            let record = installs
                .into_iter()
                .find(|r| r.plugin_id == id_owned)
                .ok_or_else(|| error_response("Plugin is not installed", StatusCode::NOT_FOUND))?;
            let version = record
                .active_version
                .as_deref()
                .and_then(|v| record.versions.get(v))
                .or_else(|| record.versions.values().find(|v| v.installed))
                .ok_or_else(|| {
                    error_response("No installed version artifact found", StatusCode::NOT_FOUND)
                })?;
            let kind = match version.category {
                Category::Agent | Category::Web => PackageKind::ProviderWasm,
                Category::ScheduledTask => PackageKind::ScheduledTask,
                Category::LocalCollector => PackageKind::LocalCollector,
            };
            let artifacts = ArtifactStore::new(&data_dir);
            let bytes = artifacts
                .read_archive(&version.archive_sha256, kind)
                .map_err(|_| {
                    error_response("Plugin archive artifact not found", StatusCode::NOT_FOUND)
                })?;
            let zip_base64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
            Ok::<Value, ReplyError>(json!({
                "filename": format!("{id_owned}-v{}.zip", version.version),
                "zipBase64": zip_base64,
                "sha256": version.archive_sha256,
                "bytes": bytes.len(),
                "version": version.version,
            }))
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not export plugin archive",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })??;
        Ok(reply(exported))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(error_response(
            "Plugin archive export requires local SQLite transactional storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

// ── Source display metadata (`GET /api/plugins/sources/meta`, `PATCH /api/plugins/sources/:id`)

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) display_name: Option<String>,
    #[serde(default = "default_true")]
    pub(crate) enabled: bool,
}

impl Default for SourceMeta {
    fn default() -> Self {
        Self {
            display_name: None,
            enabled: true,
        }
    }
}

pub(crate) type SourceMetaMap = BTreeMap<String, SourceMeta>;

pub(crate) fn load_source_meta_map(store: &crate::storage::FileStore) -> SourceMetaMap {
    store
        .get::<SourceMetaMap>(SOURCE_META_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn load_source_meta(state: &AppState) -> SourceMetaMap {
    load_source_meta_map(state.alert_store.as_ref())
}

/// `GET /api/plugins/sources/meta`
pub(crate) async fn get_sources_meta(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let sources = load_source_meta(&state);
    Ok(reply(json!({ "sources": sources })))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceMetaPatch {
    pub(crate) display_name: Option<String>,
    pub(crate) enabled: Option<bool>,
}

/// `PATCH /api/plugins/sources/:id`
pub(crate) async fn patch_source_meta(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    headers: HeaderMap,
    Json(patch): Json<SourceMetaPatch>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    if !valid_plugin_id(&source_id) {
        return Err(error_response("Invalid source id", StatusCode::BAD_REQUEST));
    }
    let mut map = load_source_meta(&state);
    let entry = map.entry(source_id.clone()).or_default();
    if let Some(name) = patch.display_name {
        let trimmed = name.trim();
        if trimmed.len() > 128 {
            return Err(error_response(
                "displayName is too long",
                StatusCode::BAD_REQUEST,
            ));
        }
        entry.display_name = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        };
    }
    if let Some(enabled) = patch.enabled {
        entry.enabled = enabled;
    }
    let updated = entry.clone();
    if let Err(err) = state.alert_store.put(SOURCE_META_KEY, &map) {
        tracing::warn!(%err, "failed to persist plugin source metadata");
        return Err(error_response(
            "Failed to persist source metadata",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    Ok(reply(json!({
        "id": source_id,
        "meta": updated,
    })))
}

// ── Missing-plugin accounts recovery ────────────────────────────────────────

/// `GET /api/plugins/missing`
pub(crate) async fn get_missing_plugins(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::{PluginState, Registry};
        use crate::plugin_package::provider_accounts::{ProviderAccounts, Status};
        use std::collections::BTreeSet;

        let store = state.alert_store.clone();
        let data_dir = state.data_dir.clone();
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
            let registry = Registry::with_artifacts(store.as_ref(), &data_dir)?;
            let installs = registry.list_installs()?;
            let install_states: BTreeMap<String, PluginState> = installs
                .into_iter()
                .map(|r| (r.plugin_id, r.state))
                .collect();
            let accounts = ProviderAccounts::new(store.as_ref(), data_dir)?;
            let list = accounts.list(now_utc_ms())?;

            let mut groups: BTreeMap<String, (BTreeSet<String>, Vec<String>, &'static str)> =
                BTreeMap::new();
            let mut total_accounts = 0usize;
            for acc in list {
                if acc.status() == Status::Revoked {
                    continue;
                }
                let plugin_id = acc.source_lock().id().to_owned();
                if plugin_id.is_empty() {
                    continue;
                }
                let reason = match install_states.get(&plugin_id) {
                    Some(PluginState::Enabled) => continue,
                    Some(PluginState::Disabled) | Some(PluginState::Approved) => "disabled",
                    Some(PluginState::Uninstalled) | None => "uninstalled",
                };
                total_accounts += 1;
                let entry = groups
                    .entry(plugin_id)
                    .or_insert_with(|| (BTreeSet::new(), Vec::new(), reason));
                entry.0.insert(acc.provider().to_owned());
                entry.1.push(acc.id().to_owned());
            }
            let items: Vec<Value> = groups
                .into_iter()
                .map(|(plugin_id, (providers, account_ids, reason))| {
                    json!({
                        "pluginId": plugin_id,
                        "providerIds": providers.into_iter().collect::<Vec<_>>(),
                        "accountCount": account_ids.len(),
                        "accountIds": account_ids,
                        "reason": reason,
                    })
                })
                .collect();
            Ok(json!({
                "items": items,
                "totalAccounts": total_accounts,
            }))
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not inspect missing plugins",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not inspect missing plugins",
                StatusCode::SERVICE_UNAVAILABLE,
            )
        })?;
        Ok(reply(result))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Ok(reply(json!({
            "items": [],
            "totalAccounts": 0,
        })))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoveMissingRequest {
    plugin_id: String,
    #[serde(default)]
    confirm: bool,
}

/// `POST /api/plugins/missing/remove-accounts`
pub(crate) async fn remove_missing_plugin_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RemoveMissingRequest>,
) -> Reply {
    let (_, actor, _, _) = verify_admin_principal(&state, &headers).await?;
    if !body.confirm {
        return Err(error_response(
            "Explicit confirm=true is required",
            StatusCode::BAD_REQUEST,
        ));
    }
    if !valid_plugin_id(&body.plugin_id) {
        return Err(error_response("Invalid pluginId", StatusCode::BAD_REQUEST));
    }
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::{PluginState, Registry};
        use crate::plugin_package::provider_accounts::{ActionInput, ProviderAccounts, Status};

        let store = state.alert_store.clone();
        let data_dir = state.data_dir.clone();
        let plugin_id = body.plugin_id.clone();
        let removed = tokio::task::spawn_blocking(move || -> Result<usize, ReplyError> {
            let registry = Registry::with_artifacts(store.as_ref(), &data_dir).map_err(|_| {
                error_response("Registry unavailable", StatusCode::SERVICE_UNAVAILABLE)
            })?;
            let installed_enabled = registry
                .list_installs()
                .map_err(|_| {
                    error_response("Could not read installs", StatusCode::INTERNAL_SERVER_ERROR)
                })?
                .into_iter()
                .any(|r| r.plugin_id == plugin_id && r.state == PluginState::Enabled);
            if installed_enabled {
                return Err(error_response(
                    "Plugin is currently installed and enabled",
                    StatusCode::CONFLICT,
                ));
            }
            let accounts = ProviderAccounts::new(store.as_ref(), data_dir).map_err(|_| {
                error_response("Account store unavailable", StatusCode::SERVICE_UNAVAILABLE)
            })?;
            let now = now_utc_ms();
            let list = accounts.list(now).map_err(|_| {
                error_response("Could not list accounts", StatusCode::INTERNAL_SERVER_ERROR)
            })?;
            let mut count = 0usize;
            for acc in list {
                if acc.status() == Status::Revoked || acc.source_lock().id() != plugin_id {
                    continue;
                }
                if accounts
                    .remove(
                        acc.tenant_id(),
                        acc.id(),
                        ActionInput {
                            expected_revision: acc.usage_revision(),
                            actor: actor.clone(),
                        },
                        now,
                    )
                    .is_ok()
                {
                    count += 1;
                }
            }
            Ok(count)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not remove missing-plugin accounts",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })??;
        Ok(reply(json!({
            "pluginId": body.plugin_id,
            "removed": removed,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = actor;
        Err(error_response(
            "Removing missing-plugin accounts requires local SQLite transactional storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

// ── Cline headers (`GET/PUT /api/cline/headers`) ────────────────────────────

/// Merge base headers with overrides case-insensitively. Empty override values
/// remove the header; Authorization / Content-Type are never overridden.
fn merge_cline_header_maps(
    defaults: &BTreeMap<String, String>,
    overrides: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut out = defaults.clone();
    for (raw_key, value) in overrides {
        let lower = raw_key.to_ascii_lowercase();
        if lower == "authorization" || lower == "content-type" {
            continue;
        }
        let existing_key = out
            .keys()
            .find(|k| k.to_ascii_lowercase() == lower)
            .cloned();
        if let Some(key) = existing_key {
            out.remove(&key);
        }
        if !value.is_empty() {
            out.insert(raw_key.clone(), value.clone());
        }
    }
    out
}

/// Defaults come from real static `quirks.headers` of configured Cline channels
/// (AIGX has no built-in Cline header preview RPC). Also returns matched channel
/// count so callers never report green "effective" on channels that do not exist.
fn cline_defaults_and_count(state: &AppState) -> (BTreeMap<String, String>, usize) {
    let mut defaults = BTreeMap::new();
    let mut count = 0usize;
    for ch in state.channel_store.list() {
        if crate::config::is_cline_channel(&ch.name, &ch.base_url) {
            count += 1;
            for (k, v) in &ch.quirks.headers {
                defaults.insert(k.clone(), v.clone());
            }
        }
    }
    (defaults, count)
}

/// `GET /api/cline/headers`
pub(crate) async fn get_cline_headers(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let cfg = state.config_manager.get().await;
    let overrides: BTreeMap<String, String> =
        cfg.usage.cline_headers.overrides.into_iter().collect();
    let (defaults, matched) = cline_defaults_and_count(&state);
    let effective = merge_cline_header_maps(&defaults, &overrides);
    Ok(reply(json!({
        "overrides": overrides,
        "defaults": defaults,
        "effective": effective,
        "matchedChannels": matched,
    })))
}

#[derive(Debug, Deserialize)]
pub(crate) struct ClineHeadersPut {
    overrides: BTreeMap<String, String>,
}

/// `PUT /api/cline/headers`
pub(crate) async fn put_cline_headers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ClineHeadersPut>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    if body.overrides.len() > MAX_HEADER_ENTRIES {
        return Err(error_response(
            "Too many header overrides (max 64)",
            StatusCode::BAD_REQUEST,
        ));
    }
    let mut cleaned = std::collections::HashMap::new();
    for (raw_key, val) in body.overrides {
        let key = raw_key.trim();
        if key.is_empty() || key.len() > MAX_HEADER_KEY_LEN {
            return Err(error_response(
                "Invalid or oversized header name",
                StatusCode::BAD_REQUEST,
            ));
        }
        if HeaderName::try_from(key).is_err() {
            return Err(error_response(
                "Header name contains invalid characters",
                StatusCode::BAD_REQUEST,
            ));
        }
        if FIXED_CLINE_HEADERS
            .iter()
            .any(|fixed| fixed.eq_ignore_ascii_case(key))
        {
            return Err(error_response(
                "Fixed protocol headers cannot be overridden",
                StatusCode::BAD_REQUEST,
            ));
        }
        if val.len() > MAX_HEADER_VAL_LEN {
            return Err(error_response(
                "Header value is too long",
                StatusCode::BAD_REQUEST,
            ));
        }
        if !val.is_empty() && HeaderValue::try_from(val.as_str()).is_err() {
            return Err(error_response(
                "Header value contains invalid characters",
                StatusCode::BAD_REQUEST,
            ));
        }
        cleaned.insert(key.to_owned(), val);
    }
    let response_map: BTreeMap<String, String> = cleaned.clone().into_iter().collect();
    let snapshot_pairs: Vec<(String, String)> = response_map
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    state
        .config_manager
        .try_update::<(), ()>(move |cfg| {
            cfg.usage.cline_headers.overrides = cleaned;
            Ok(())
        })
        .await
        .map_err(|_| {
            error_response(
                "Failed to persist Cline headers",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    crate::config::set_cline_header_overrides(snapshot_pairs);
    let (defaults, matched) = cline_defaults_and_count(&state);
    let effective = merge_cline_header_maps(&defaults, &response_map);
    Ok(reply(json!({
        "overrides": response_map,
        "defaults": defaults,
        "effective": effective,
        "matchedChannels": matched,
    })))
}

// ── ZCode captcha pool (`GET/PUT /api/zcode/captcha-pool`) ──────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptchaPoolConfig {
    #[serde(default = "default_pool_target")]
    pub(crate) zcode_captcha_pool_target: u32,
    #[serde(default = "default_pool_poll_ms")]
    pub(crate) zcode_captcha_pool_poll_ms: u32,
    #[serde(default = "default_pool_max_per_round")]
    pub(crate) zcode_captcha_pool_max_per_round: u32,
}

fn default_pool_target() -> u32 {
    3
}

fn default_pool_poll_ms() -> u32 {
    2500
}

fn default_pool_max_per_round() -> u32 {
    1
}

impl Default for CaptchaPoolConfig {
    fn default() -> Self {
        Self {
            zcode_captcha_pool_target: default_pool_target(),
            zcode_captcha_pool_poll_ms: default_pool_poll_ms(),
            zcode_captcha_pool_max_per_round: default_pool_max_per_round(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaptchaPoolPatch {
    pub(crate) zcode_captcha_pool_target: Option<u32>,
    pub(crate) zcode_captcha_pool_poll_ms: Option<u32>,
    pub(crate) zcode_captcha_pool_max_per_round: Option<u32>,
}

fn load_captcha_pool(state: &AppState) -> CaptchaPoolConfig {
    state
        .alert_store
        .get::<CaptchaPoolConfig>(CAPTCHA_POOL_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// `GET /api/zcode/captcha-pool`
pub(crate) async fn get_captcha_pool(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let cfg = load_captcha_pool(&state);
    Ok(reply(json!({
        "zcodeCaptchaPoolTarget": cfg.zcode_captcha_pool_target,
        "zcodeCaptchaPoolPollMs": cfg.zcode_captcha_pool_poll_ms,
        "zcodeCaptchaPoolMaxPerRound": cfg.zcode_captcha_pool_max_per_round,
        "poolIntegrated": false,
    })))
}

/// `PUT /api/zcode/captcha-pool`
pub(crate) async fn put_captcha_pool(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(patch): Json<CaptchaPoolPatch>,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    let mut cfg = load_captcha_pool(&state);
    if let Some(target) = patch.zcode_captcha_pool_target {
        if !(1..=10).contains(&target) {
            return Err(error_response(
                "zcodeCaptchaPoolTarget must be between 1 and 10",
                StatusCode::BAD_REQUEST,
            ));
        }
        cfg.zcode_captcha_pool_target = target;
    }
    if let Some(poll_ms) = patch.zcode_captcha_pool_poll_ms {
        if !(500..=60_000).contains(&poll_ms) {
            return Err(error_response(
                "zcodeCaptchaPoolPollMs must be between 500 and 60000",
                StatusCode::BAD_REQUEST,
            ));
        }
        cfg.zcode_captcha_pool_poll_ms = poll_ms;
    }
    if let Some(max_per_round) = patch.zcode_captcha_pool_max_per_round {
        if !(1..=5).contains(&max_per_round) {
            return Err(error_response(
                "zcodeCaptchaPoolMaxPerRound must be between 1 and 5",
                StatusCode::BAD_REQUEST,
            ));
        }
        cfg.zcode_captcha_pool_max_per_round = max_per_round;
    }
    if let Err(err) = state.alert_store.put(CAPTCHA_POOL_KEY, &cfg) {
        tracing::warn!(%err, "failed to persist zcode captcha pool settings");
        return Err(error_response(
            "Failed to persist captcha pool settings",
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    Ok(reply(json!({
        "zcodeCaptchaPoolTarget": cfg.zcode_captcha_pool_target,
        "zcodeCaptchaPoolPollMs": cfg.zcode_captcha_pool_poll_ms,
        "zcodeCaptchaPoolMaxPerRound": cfg.zcode_captcha_pool_max_per_round,
        "poolIntegrated": false,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cline_header_maps_merge_override_remove_and_fixed_protection() {
        let mut defaults = BTreeMap::new();
        defaults.insert("X-Client-Type".to_owned(), "cline-sdk".to_owned());
        defaults.insert("X-Keep".to_owned(), "yes".to_owned());
        defaults.insert("Authorization".to_owned(), "Bearer original".to_owned());
        let mut overrides = BTreeMap::new();
        overrides.insert("x-client-type".to_owned(), "custom-client".to_owned());
        overrides.insert("X-Keep".to_owned(), String::new());
        overrides.insert("authorization".to_owned(), "Bearer forged".to_owned());

        let effective = merge_cline_header_maps(&defaults, &overrides);
        assert!(effective.contains_key("x-client-type"));
        assert_eq!(
            effective.get("x-client-type").map(String::as_str),
            Some("custom-client")
        );
        assert!(!effective.keys().any(|k| k.eq_ignore_ascii_case("X-Keep")));
        assert_eq!(
            effective.get("Authorization").map(String::as_str),
            Some("Bearer original")
        );
        assert_eq!(effective.get("authorization"), None);
    }

    #[test]
    fn proxy_choice_system_direct_and_invalid_pool_validation() {
        let mut settings = PluginSettings::default();
        assert_eq!(proxy_choice_from(&settings), Ok(PluginProxyChoice::System));
        settings.proxy_mode = "direct".to_owned();
        assert_eq!(proxy_choice_from(&settings), Ok(PluginProxyChoice::Direct));
        settings.proxy_mode = "pool".to_owned();
        settings.proxy_id = "  ".to_owned();
        assert!(proxy_choice_from(&settings).is_err());
    }
}
