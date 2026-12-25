//! Admin-only local usage collector runtime inspection and scan endpoints.
//!
//! Dispatches `collector.info`, `collector.preview`, and `collector.scan` to
//! pinned `PluginFamily::LocalCollector` runners already assembled in the
//! global runner registry. No arbitrary filesystem paths are accepted from
//! callers; all access remains constrained by each collector's approved
//! `wasm.json` policy inside `CollectorHost`.

use std::{
    collections::HashSet,
    sync::{LazyLock, Mutex},
    time::Duration,
};

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, HeaderMap, HeaderName, StatusCode},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
use crate::plugin_runtime::{
    global_registry, InvocationRequest, PinnedLease, PluginFamily, RunnerState, RuntimeFailure,
};
use crate::storage::FileStore;

type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), ReplyError>;

const INFO_TIMEOUT: Duration = Duration::from_secs(15);
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(20);
const SCAN_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_PREVIEW_BODY_BYTES: usize = 8 * 1024;
const MAX_SCAN_BODY_BYTES: usize = 64 * 1024;
const MAX_FILE_STATES_BYTES: usize = 256 * 1024;
const DEFAULT_PREVIEW_LIMIT: u32 = 20;
const MAX_PREVIEW_LIMIT: u32 = 200;

static ACTIVE_SCANS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

struct ScanGuard {
    plugin_id: String,
}

impl ScanGuard {
    fn try_acquire(plugin_id: &str) -> Option<Self> {
        let mut active = ACTIVE_SCANS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if active.insert(plugin_id.to_owned()) {
            Some(Self {
                plugin_id: plugin_id.to_owned(),
            })
        } else {
            None
        }
    }
}

impl Drop for ScanGuard {
    fn drop(&mut self) {
        let mut active = ACTIVE_SCANS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active.remove(&self.plugin_id);
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct CollectorRunState {
    last_scan_at_ms: Option<u64>,
    last_item_count: usize,
    total_scans: u64,
    total_items: u64,
    last_has_more: bool,
    last_error: Option<String>,
    last_info: Option<Value>,
    #[serde(default)]
    file_states: Value,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewRequest {
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ScanRequest {
    #[serde(default)]
    reset_cursor: Option<bool>,
    #[serde(default)]
    limit: Option<u32>,
}

fn reply(data: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "success": true, "data": data })),
    )
}

fn now_utc_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_plugin_id(plugin_id: &str) -> bool {
    !plugin_id.is_empty()
        && plugin_id.len() <= 128
        && plugin_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn check_plugin_id(plugin_id: &str) -> Result<(), ReplyError> {
    if valid_plugin_id(plugin_id) {
        Ok(())
    } else {
        Err(error_response(
            "Invalid collector plugin id",
            StatusCode::BAD_REQUEST,
        ))
    }
}

fn state_key(plugin_id: &str) -> String {
    format!("plugin_local_collector_state:v1:{plugin_id}")
}

fn load_state_sync(store: &FileStore, plugin_id: &str) -> CollectorRunState {
    store
        .get::<CollectorRunState>(&state_key(plugin_id))
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn save_state_sync(store: &FileStore, plugin_id: &str, state: &CollectorRunState) {
    if let Err(error) = store.put(&state_key(plugin_id), state) {
        tracing::warn!(plugin_id = %plugin_id, %error, "failed to persist collector run state");
    }
}

fn parse_optional_json<T: serde::de::DeserializeOwned + Default>(
    body: &Bytes,
    max_bytes: usize,
) -> Result<T, ReplyError> {
    if body.is_empty() {
        return Ok(T::default());
    }
    if body.len() > max_bytes {
        return Err(error_response(
            "Request body exceeds limit",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    serde_json::from_slice(body)
        .map_err(|_| error_response("Invalid JSON request body", StatusCode::BAD_REQUEST))
}

fn acquire_collector_lease(plugin_id: &str) -> Result<PinnedLease, ReplyError> {
    let lease = global_registry().acquire(plugin_id).map_err(|failure| {
        let status = match failure.code.as_str() {
            "not_found" | "not_ready" | "disabled" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::BAD_GATEWAY,
        };
        error_response(&failure.message, status)
    })?;
    if lease.family() != PluginFamily::LocalCollector {
        return Err(error_response(
            "Plugin runner is not a local_collector",
            StatusCode::UNPROCESSABLE_ENTITY,
        ));
    }
    Ok(lease)
}

fn map_runtime_error(failure: &RuntimeFailure) -> ReplyError {
    let status = match failure.code.as_str() {
        "timeout" => StatusCode::GATEWAY_TIMEOUT,
        "forbidden" | "invalid_request" | "unsupported" => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::BAD_GATEWAY,
    };
    error_response(&failure.message, status)
}

fn collector_runner_summary(plugin_id: &str) -> (bool, bool, Option<String>) {
    let descriptors = global_registry().versions(plugin_id);
    let collector_descriptors: Vec<_> = descriptors
        .into_iter()
        .filter(|descriptor| descriptor.family == PluginFamily::LocalCollector)
        .collect();
    let attached = !collector_descriptors.is_empty();
    let ready = collector_descriptors
        .iter()
        .find(|descriptor| descriptor.state == RunnerState::Ready);
    let version = ready
        .or_else(|| collector_descriptors.first())
        .map(|descriptor| descriptor.version.clone());
    (attached, ready.is_some(), version)
}

/// `GET /api/plugins/collectors`
///
/// Lists installed local collector plugins along with pinned runner attachment
/// state and persisted scan summary statistics.
pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::{Category, PluginState, Registry};
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let rows = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Value>> {
            let registry = Registry::with_artifacts(store.as_ref(), data_dir)?;
            let installs = registry.list_installs()?;
            let mut out = Vec::new();
            for record in installs {
                let active_is_collector = record
                    .active_version
                    .as_deref()
                    .and_then(|version| record.versions.get(version))
                    .is_some_and(|version| version.category == Category::LocalCollector);
                let any_collector = record
                    .versions
                    .values()
                    .any(|version| version.category == Category::LocalCollector);
                if !active_is_collector && !any_collector {
                    continue;
                }
                let state_name = match record.state {
                    PluginState::Approved => "approved",
                    PluginState::Enabled => "enabled",
                    PluginState::Disabled => "disabled",
                    PluginState::Uninstalled => "uninstalled",
                };
                let active_meta = record
                    .active_version
                    .as_deref()
                    .and_then(|version| record.versions.get(version))
                    .or_else(|| {
                        record
                            .versions
                            .values()
                            .find(|version| version.category == Category::LocalCollector)
                    });
                let requires: Vec<String> = active_meta
                    .map(|meta| meta.permissions.requires().to_vec())
                    .unwrap_or_default();
                let allowed_roots: Vec<String> = active_meta
                    .map(|meta| meta.permissions.roots().keys().cloned().collect())
                    .unwrap_or_default();
                let installed_version = active_meta.map(|meta| meta.version.clone());
                let (runner_attached, runtime_authorized, runner_version) =
                    collector_runner_summary(&record.plugin_id);
                let run_state = load_state_sync(store.as_ref(), &record.plugin_id);
                out.push(json!({
                    "plugin_id": record.plugin_id,
                    "state": state_name,
                    "active_version": record.active_version,
                    "installed_version": installed_version,
                    "revision": record.revision,
                    "runner_attached": runner_attached,
                    "runtime_authorized": runtime_authorized,
                    "runner_version": runner_version,
                    "requires": requires,
                    "allowed_roots": allowed_roots,
                    "last_scan_at_ms": run_state.last_scan_at_ms,
                    "last_item_count": run_state.last_item_count,
                    "total_scans": run_state.total_scans,
                    "total_items": run_state.total_items,
                    "last_has_more": run_state.last_has_more,
                    "last_error": run_state.last_error,
                    "last_info": run_state.last_info,
                }));
            }
            Ok(out)
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not list local collectors",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|_| {
            error_response(
                "Could not access local collector registry",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
        Ok(reply(json!({
            "storage_available": true,
            "collectors": rows,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Ok(reply(json!({
            "storage_available": false,
            "collectors": [],
        })))
    }
}

/// `POST /api/plugins/collectors/:plugin_id/info`
pub(crate) async fn info(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    check_plugin_id(&plugin_id)?;
    let lease = acquire_collector_lease(&plugin_id)?;
    let result = lease
        .invoke(InvocationRequest::new(
            "collector.info",
            json!({}),
            INFO_TIMEOUT,
        ))
        .await
        .map_err(|failure| map_runtime_error(&failure))?;
    let store = state.alert_store.clone();
    let id_for_save = plugin_id.clone();
    let info_for_save = result.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let mut run_state = load_state_sync(store.as_ref(), &id_for_save);
        run_state.last_info = Some(info_for_save);
        save_state_sync(store.as_ref(), &id_for_save, &run_state);
    })
    .await;
    Ok(reply(json!({
        "plugin_id": plugin_id,
        "version": lease.version(),
        "generation": lease.generation(),
        "info": result,
    })))
}

/// `POST /api/plugins/collectors/:plugin_id/preview`
pub(crate) async fn preview(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    check_plugin_id(&plugin_id)?;
    let input: PreviewRequest = parse_optional_json(&body, MAX_PREVIEW_BODY_BYTES)?;
    let limit = input
        .limit
        .unwrap_or(DEFAULT_PREVIEW_LIMIT)
        .clamp(1, MAX_PREVIEW_LIMIT);
    let lease = acquire_collector_lease(&plugin_id)?;
    let result = lease
        .invoke(InvocationRequest::new(
            "collector.preview",
            json!({ "limit": limit }),
            PREVIEW_TIMEOUT,
        ))
        .await
        .map_err(|failure| map_runtime_error(&failure))?;
    Ok(reply(json!({
        "plugin_id": plugin_id,
        "version": lease.version(),
        "generation": lease.generation(),
        "preview": result,
    })))
}

/// `POST /api/plugins/collectors/:plugin_id/scan`
pub(crate) async fn scan(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Reply {
    verify_admin_principal(&state, &headers).await?;
    check_plugin_id(&plugin_id)?;
    let input: ScanRequest = parse_optional_json(&body, MAX_SCAN_BODY_BYTES)?;
    let _guard = ScanGuard::try_acquire(&plugin_id).ok_or_else(|| {
        error_response(
            "Collector scan is already in progress",
            StatusCode::CONFLICT,
        )
    })?;
    let lease = acquire_collector_lease(&plugin_id)?;
    let store = state.alert_store.clone();
    let id_for_load = plugin_id.clone();
    let prior_state =
        tokio::task::spawn_blocking(move || load_state_sync(store.as_ref(), &id_for_load))
            .await
            .unwrap_or_default();
    let reset_cursor = input.reset_cursor.unwrap_or(false);
    let file_states = if reset_cursor || prior_state.file_states.is_null() {
        json!({})
    } else {
        prior_state.file_states.clone()
    };
    let mut params = serde_json::Map::new();
    params.insert("fileStates".to_owned(), file_states);
    if let Some(limit) = input.limit {
        params.insert("limit".to_owned(), json!(limit.clamp(1, 500)));
    }
    let now_ms = now_utc_ms();
    match lease
        .invoke(InvocationRequest::new(
            "collector.scan",
            Value::Object(params),
            SCAN_TIMEOUT,
        ))
        .await
    {
        Ok(result) => {
            let scanned_items = result
                .get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let has_more = result
                .get("hasMore")
                .or_else(|| result.get("has_more"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let file_updates = result
                .get("fileUpdates")
                .or_else(|| result.get("file_updates"))
                .and_then(Value::as_array);
            let file_updates_count = file_updates.map_or(0, Vec::len);
            let mut next_state = prior_state;
            next_state.last_scan_at_ms = Some(now_ms);
            next_state.last_item_count = scanned_items;
            next_state.total_scans = next_state.total_scans.saturating_add(1);
            next_state.total_items = next_state.total_items.saturating_add(scanned_items as u64);
            next_state.last_has_more = has_more;
            next_state.last_error = None;
            if let Some(updates) = file_updates {
                let mut cursor_map = if reset_cursor {
                    serde_json::Map::new()
                } else {
                    next_state
                        .file_states
                        .as_object()
                        .cloned()
                        .unwrap_or_default()
                };
                for update in updates {
                    let path = update
                        .get("filePath")
                        .or_else(|| update.get("file_path"))
                        .and_then(Value::as_str);
                    if let Some(path) = path {
                        cursor_map.insert(path.to_owned(), update.clone());
                    }
                }
                let candidate = Value::Object(cursor_map);
                match serde_json::to_vec(&candidate) {
                    Ok(bytes) if bytes.len() <= MAX_FILE_STATES_BYTES => {
                        next_state.file_states = candidate;
                    }
                    Ok(bytes) => {
                        tracing::warn!(
                            plugin_id = %plugin_id,
                            size_bytes = bytes.len(),
                            limit_bytes = MAX_FILE_STATES_BYTES,
                            "collector file_states exceeded limit; dropping cursor update"
                        );
                    }
                    Err(e) => {
                        tracing::warn!(
                            plugin_id = %plugin_id,
                            error = %e,
                            "collector file_states serialization failed; dropping cursor update"
                        );
                    }
                }
            } else if reset_cursor {
                next_state.file_states = json!({});
            }
            let summary = json!({
                "last_scan_at_ms": next_state.last_scan_at_ms,
                "last_item_count": next_state.last_item_count,
                "total_scans": next_state.total_scans,
                "total_items": next_state.total_items,
                "last_has_more": next_state.last_has_more,
                "last_error": next_state.last_error,
            });
            let store = state.alert_store.clone();
            let id_for_save = plugin_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                save_state_sync(store.as_ref(), &id_for_save, &next_state);
            })
            .await;
            Ok(reply(json!({
                "plugin_id": plugin_id,
                "version": lease.version(),
                "generation": lease.generation(),
                "scanned_items": scanned_items,
                "has_more": has_more,
                "file_updates_count": file_updates_count,
                "result": result,
                "summary": summary,
            })))
        }
        Err(failure) => {
            let mut next_state = prior_state;
            next_state.last_scan_at_ms = Some(now_ms);
            next_state.last_error = Some(failure.message.clone());
            let store = state.alert_store.clone();
            let id_for_save = plugin_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                save_state_sync(store.as_ref(), &id_for_save, &next_state);
            })
            .await;
            Err(map_runtime_error(&failure))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_plugin_id_enforces_strict_characters_and_bounds() {
        assert!(valid_plugin_id("agent2api-collector-gemini-cli"));
        assert!(valid_plugin_id("my_collector.v1"));
        assert!(!valid_plugin_id(""));
        assert!(!valid_plugin_id("../etc/passwd"));
        assert!(!valid_plugin_id("a/b"));
        assert!(!valid_plugin_id("bad id"));
        assert!(!valid_plugin_id(&"a".repeat(129)));
    }

    #[test]
    fn scan_guard_is_single_flight_and_releases_on_drop() {
        let id = "unit-test-collector-guard";
        let first = ScanGuard::try_acquire(id).expect("first scan acquires guard");
        assert!(ScanGuard::try_acquire(id).is_none());
        drop(first);
        assert!(ScanGuard::try_acquire(id).is_some());
    }

    #[test]
    fn collector_run_state_round_trips_through_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        let id = "collector-roundtrip";
        assert_eq!(load_state_sync(&store, id), CollectorRunState::default());

        let state = CollectorRunState {
            last_scan_at_ms: Some(1_700_000_000_000),
            last_item_count: 12,
            total_scans: 3,
            total_items: 42,
            last_has_more: true,
            last_error: None,
            last_info: Some(json!({ "name": "demo" })),
            file_states: json!({ "a.db": { "lastStepIdx": 5 } }),
        };
        save_state_sync(&store, id, &state);
        assert_eq!(load_state_sync(&store, id), state);
    }

    #[test]
    fn collector_runner_summary_reports_unattached_for_unknown_plugin() {
        let (attached, authorized, version) =
            collector_runner_summary("definitely-missing-collector");
        assert!(!attached);
        assert!(!authorized);
        assert!(version.is_none());
    }
}
