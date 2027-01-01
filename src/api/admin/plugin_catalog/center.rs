//! Admin-only plugin center endpoints.
//!
//! Every handler verifies the administrator session before reading input and
//! requires transactional plugin metadata storage (SQLite or PostgreSQL);
//! official-task custody and private install authority still require local
//! SQLite. Source refresh and package verification acquire a single-process
//! permit, enforce size limits and timeouts, and never touch the native model
//! request path.
#[cfg(feature = "sqlite-kv")]
use std::sync::Arc;
use std::{sync::LazyLock, time::Duration};

use axum::{
    extract::{Path, Request, State},
    http::{header, HeaderMap, StatusCode},
    Json,
};
use futures::StreamExt;
use serde_json::{json, Value};

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;

pub(crate) type ReplyError = (StatusCode, Json<Value>);
type Reply = Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), ReplyError>;

const JSON_LIMIT: usize = 16 * 1024;
const VERIFY_LIMIT: usize = 8 * 1024;
const CATALOG_FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const PACKAGE_FETCH_TIMEOUT: Duration = Duration::from_secs(30);

#[cfg(feature = "sqlite-kv")]
static PRIVATE_TASK_INSTALL_INGRESS: LazyLock<bool> = LazyLock::new(|| {
    matches!(
        std::env::var("AIGX_EXPERIMENTAL_PRIVATE_TASK_INSTALL").as_deref(),
        Ok("enabled")
    )
});

#[cfg(feature = "sqlite-kv")]
static WORK: LazyLock<Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(4)));
#[cfg(feature = "sqlite-kv")]
static SOURCE_FETCH: LazyLock<Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(1)));
#[cfg(feature = "sqlite-kv")]
pub(super) static PACKAGE_VERIFY: LazyLock<Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(1)));
/// Source ids with a default-source bootstrap refresh already spawned in this
/// process, so repeated `list_sources` calls collapse to one background fetch.
#[cfg(feature = "sqlite-kv")]
static DEFAULT_SOURCE_REFRESH: LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// Built-in A2A default source seeding + bootstrap refresh are on by default.
/// Set `AIGX_PLUGIN_CENTER_DEFAULT_SOURCES=0` for isolated fixtures/e2e runs
/// that assert an empty source registry and must never contact the public CDN.
#[cfg(feature = "sqlite-kv")]
fn default_sources_enabled() -> bool {
    !matches!(
        std::env::var("AIGX_PLUGIN_CENTER_DEFAULT_SOURCES").as_deref(),
        Ok("0") | Ok("false")
    )
}

fn available(state: &AppState, _config: &crate::config::AppConfig) -> bool {
    #[cfg(feature = "sqlite-kv")]
    {
        state.alert_store.supports_plugin_metadata()
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        false
    }
}

fn unavailable() -> ReplyError {
    error_response(
        "Plugin center requires local SQLite transactional storage",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

async fn authorized(state: &AppState, headers: &HeaderMap) -> Result<String, ReplyError> {
    let (config, actor, _, _) = verify_admin_principal(state, headers).await?;
    if !available(state, &config) {
        return Err(unavailable());
    }
    Ok(actor)
}

fn reply(data: Value) -> ([(axum::http::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"success": true, "data": data})),
    )
}

fn internal_error() -> ReplyError {
    error_response(
        "Could not complete plugin center operation",
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

async fn read_json<T: serde::de::DeserializeOwned>(
    request: Request,
    limit: usize,
) -> Result<T, ReplyError> {
    let is_json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
    if !is_json {
        return Err(error_response(
            "Expected JSON",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    let body = tokio::time::timeout(
        Duration::from_secs(2),
        axum::body::to_bytes(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Request body timed out", StatusCode::REQUEST_TIMEOUT))?
    .map_err(|_| error_response("Invalid or oversized request body", StatusCode::BAD_REQUEST))?;
    serde_json::from_slice(&body)
        .map_err(|_| error_response("Invalid plugin center input", StatusCode::BAD_REQUEST))
}

#[cfg(feature = "sqlite-kv")]
pub(super) fn acquire(
    semaphore: &LazyLock<Arc<tokio::sync::Semaphore>>,
    message: &'static str,
) -> Result<tokio::sync::OwnedSemaphorePermit, ReplyError> {
    (**semaphore)
        .clone()
        .try_acquire_owned()
        .map_err(|_| error_response(message, StatusCode::TOO_MANY_REQUESTS))
}

#[cfg(feature = "sqlite-kv")]
pub(super) async fn call_registry<T: Send + 'static>(
    state: &AppState,
    held: Option<tokio::sync::OwnedSemaphorePermit>,
    operation: impl FnOnce(crate::plugin_package::center::Registry<'_>) -> anyhow::Result<T>
        + Send
        + 'static,
) -> Result<T, ReplyError> {
    let permit = WORK
        .clone()
        .try_acquire_owned()
        .map_err(|_| error_response("Plugin center is busy", StatusCode::TOO_MANY_REQUESTS))?;
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let _held = held;
        operation(crate::plugin_package::center::Registry::with_artifacts(
            store.as_ref(),
            &data_dir,
        )?)
    })
    .await
    .map_err(|_| internal_error())?
    .map_err(|error| center_error(&error))
}

#[cfg(feature = "sqlite-kv")]
fn center_error(error: &anyhow::Error) -> ReplyError {
    use crate::plugin_package::center::{
        official_task::{
            CustodyApprovalRefusal, CustodyRevocationRefusal, PrivateInstallRefusal, StageRefusal,
        },
        Refusal,
    };

    if let Some(refusal) = error.downcast_ref::<PrivateInstallRefusal>() {
        return match refusal {
            PrivateInstallRefusal::AuthorityUnavailable => error_response(
                "Private installation authority is unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            PrivateInstallRefusal::ReceiptMismatch => error_response(
                "Review and confirm the exact active custody receipt",
                StatusCode::CONFLICT,
            ),
            PrivateInstallRefusal::RevisionConflict => error_response(
                "Private installation revision changed; no record was replaced",
                StatusCode::CONFLICT,
            ),
            PrivateInstallRefusal::LegacyOwner => error_response(
                "The legacy registry already owns this plugin identity",
                StatusCode::CONFLICT,
            ),
        };
    }

    if let Some(refusal) = error.downcast_ref::<CustodyRevocationRefusal>() {
        return match refusal {
            CustodyRevocationRefusal::ReceiptNotFound => {
                error_response("Custody receipt not found", StatusCode::NOT_FOUND)
            }
            CustodyRevocationRefusal::InvalidReceipt => error_response(
                "Custody receipt cannot be confirmed",
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
            CustodyRevocationRefusal::ReceiptMismatch => error_response(
                "Review and confirm the exact custody receipt before revoking",
                StatusCode::CONFLICT,
            ),
            CustodyRevocationRefusal::Revoked => error_response(
                "The custody receipt is revoked and cannot be reused",
                StatusCode::CONFLICT,
            ),
            CustodyRevocationRefusal::RevisionConflict => error_response(
                "Custody revocation revision conflict; no receipt changed",
                StatusCode::CONFLICT,
            ),
        };
    }

    if let Some(refusal) = error.downcast_ref::<CustodyApprovalRefusal>() {
        return match refusal {
            CustodyApprovalRefusal::NotStaged => error_response(
                "Official task has not been staged; no custody approval exists",
                StatusCode::NOT_FOUND,
            ),
            CustodyApprovalRefusal::StaleCustody => error_response(
                "Staged official task evidence is from another source or snapshot epoch",
                StatusCode::CONFLICT,
            ),
            CustodyApprovalRefusal::ReviewMismatch => error_response(
                "Review and explicitly confirm the exact staged evidence and permissions",
                StatusCode::CONFLICT,
            ),
            CustodyApprovalRefusal::RevisionConflict => error_response(
                "Official task custody approval revision conflict; no receipt changed",
                StatusCode::CONFLICT,
            ),
            CustodyApprovalRefusal::InvalidCustody => error_response(
                "Official task custody bytes did not pass re-verification",
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
        };
    }

    if let Some(refusal) = error.downcast_ref::<StageRefusal>() {
        return match refusal {
            StageRefusal::InvalidProof => error_response(
                "Official task did not pass archive and publisher verification; no bytes staged",
                StatusCode::UNPROCESSABLE_ENTITY,
            ),
            StageRefusal::AlreadyStagedAtOtherEpoch => error_response(
                "This release was staged under another source or snapshot; prior evidence preserved",
                StatusCode::CONFLICT,
            ),
            StageRefusal::Capacity => error_response(
                "Official task custody storage is full; prior release pins preserved",
                StatusCode::INSUFFICIENT_STORAGE,
            ),
            StageRefusal::Inconsistent => internal_error(),
        };
    }
    match error.downcast_ref::<Refusal>() {
        // Official-task custody and private install authority use SQLite side
        // tables, so PostgreSQL returns a distinct, truthful 503.
        Some(Refusal::Storage) => error_response(
            "Official task custody requires local SQLite transactional storage",
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        Some(Refusal::Input) => {
            error_response("Invalid plugin center input", StatusCode::BAD_REQUEST)
        }
        Some(Refusal::InvalidUrl) => error_response(
            "Plugin source URL must be an HTTPS domain URL",
            StatusCode::BAD_REQUEST,
        ),
        Some(Refusal::InvalidCatalog) => error_response(
            "Plugin catalog is invalid or exceeds limits",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::NotFound) => {
            error_response("Plugin source or record not found", StatusCode::NOT_FOUND)
        }
        Some(Refusal::Conflict) => error_response(
            "Plugin source, snapshot or approval revision changed",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::SnapshotMissing) => error_response(
            "Plugin catalog snapshot is missing or stale",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::PreviewMissing) => error_response(
            "Verify the exact plugin version before approving installation",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::ReleaseNotFound) => error_response(
            "Exact plugin version not found or disabled",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::NotInstallable) => error_response(
            "Plugin package did not pass verification",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::UnsignedNotAcknowledged) => (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "error": "Unsigned plugin package requires explicit acknowledgement",
                "code": "unsigned_acknowledgement_required"
            })),
        ),
        Some(Refusal::PermissionChangeRequiresApproval) => (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "error": "Plugin permissions changed; explicit re-approval is required",
                "code": "permission_change_requires_approval"
            })),
        ),
        Some(Refusal::VersionEvidenceConflict) => error_response(
            "This plugin version is already approved with different evidence",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::ApprovalStale) => error_response(
            "Plugin approval is stale; re-approval is required",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::InvalidState) => error_response(
            "Plugin state does not permit this operation",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::Capacity) => error_response(
            "Plugin center capacity reached",
            StatusCode::INSUFFICIENT_STORAGE,
        ),
        Some(Refusal::PackageTooLarge) => error_response(
            "Plugin package exceeds size limits",
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
        Some(Refusal::Artifact) => error_response(
            "Could not persist plugin package artifact",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
        Some(Refusal::FeedRefreshRequired) => (
            StatusCode::CONFLICT,
            Json(json!({
                "success": false,
                "error": "Refresh the plugin source to capture feed download metadata",
                "code": "feed_refresh_required"
            })),
        ),
        Some(Refusal::FeedCustodyRequired) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "success": false,
                "error": "Official task packages must use the custody verification path",
                "code": "feed_custody_required"
            })),
        ),
        _ => internal_error(),
    }
}

#[cfg(feature = "sqlite-kv")]
pub(super) async fn sync_plugin_runner(
    state: &AppState,
    plugin_id: String,
) -> Result<(), ReplyError> {
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    let result = tokio::task::spawn_blocking(move || {
        crate::plugin_package::runner_install::sync_plugin_global(&store, &data_dir, &plugin_id)
    })
    .await
    .map_err(|_| internal_error())?;
    match result {
        Ok(_) => Ok(()),
        Err(error) => {
            tracing::warn!("plugin runner synchronization failed: {error}");
            Err(error_response(
                "Plugin runner synchronization failed",
                StatusCode::CONFLICT,
            ))
        }
    }
}

/// Snapshot the install record before a lifecycle mutation so a failed runner
/// synchronization can restore the exact prior metadata state.
#[cfg(feature = "sqlite-kv")]
pub(super) async fn lookup_install_record(
    state: &AppState,
    plugin_id: String,
) -> Result<Option<crate::plugin_package::center::InstallRecord>, ReplyError> {
    call_registry(
        state,
        None,
        move |registry| -> anyhow::Result<Option<crate::plugin_package::center::InstallRecord>> {
            Ok(registry
                .list_installs()?
                .into_iter()
                .find(|record| record.plugin_id == plugin_id))
        },
    )
    .await
}

/// Restore the captured install record after `sync_plugin_runner` failed for
/// the mutation that produced `failed_revision`, then re-align the runtime
/// registry with the restored state. Errors are logged: the caller still
/// returns the original synchronization failure.
#[cfg(feature = "sqlite-kv")]
pub(super) async fn restore_after_runner_sync_failure(
    state: &AppState,
    plugin_id: String,
    prior: Option<crate::plugin_package::center::InstallRecord>,
    failed_revision: u64,
    actor: String,
) {
    let store = state.alert_store.clone();
    let data_dir = state.data_dir.clone();
    let restore_id = plugin_id.clone();
    let outcome = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let registry =
            crate::plugin_package::center::Registry::with_artifacts(store.as_ref(), &data_dir)?;
        registry.restore_install_after_runner_failure(
            plugin_id.clone(),
            prior,
            failed_revision,
            actor,
        )?;
        if let Err(error) =
            crate::plugin_package::runner_install::sync_plugin_global(&store, &data_dir, &plugin_id)
        {
            tracing::warn!(
                plugin_id = %plugin_id,
                "plugin runner synchronization after rollback failed: {error}"
            );
        }
        Ok(())
    })
    .await;
    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!(
            plugin_id = %restore_id,
            "plugin install rollback after runner sync failure was not applied: {error}"
        ),
        Err(_) => tracing::warn!(
            plugin_id = %restore_id,
            "plugin install rollback task did not complete"
        ),
    }
}

#[cfg(feature = "sqlite-kv")]
pub(super) fn runner_flags(plugin_id: &str) -> (bool, bool) {
    let status = crate::plugin_package::runner_install::runner_status(
        crate::plugin_runtime::global_registry(),
        plugin_id,
    );
    (status.attached, status.runtime_authorized)
}

#[cfg(feature = "sqlite-kv")]
fn global_runner_flags() -> (bool, bool) {
    let status = crate::plugin_package::runner_install::global_runner_status();
    (status.attached, status.runtime_authorized)
}

#[cfg(feature = "sqlite-kv")]
fn runtime_authorized_for_version(plugin_id: &str, version: &str) -> bool {
    crate::plugin_package::runner_install::runner_ready_for_version(
        crate::plugin_runtime::global_registry(),
        plugin_id,
        version,
    )
}

#[cfg(any(test, feature = "sqlite-kv"))]
fn plugin_client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .user_agent("AIGX-PluginCenter/1.0")
            .build()
            .expect("plugin center HTTPS client")
    });
    LazyLock::force(&CLIENT)
}

/// Test-only direct HTTP client for the explicit loopback e2e source override.
/// It is only used after `classify_fetch_url` accepts `http://127.0.0.1:<port>`
/// or `http://localhost:<port>` under the debug + env gate; production paths
/// always use the strict HTTPS client above.
#[cfg(any(test, feature = "sqlite-kv"))]
fn plugin_loopback_client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .user_agent("AIGX-PluginCenter/1.0")
            .build()
            .expect("plugin center loopback client")
    });
    LazyLock::force(&CLIENT)
}

/// Classify a source URL as strict HTTPS-domain (`Some(false)`) or the
/// test-only loopback HTTP override (`Some(true)`). Everything else stays
/// rejected with the same fixed error message so no host detail leaks.
#[cfg(any(test, feature = "sqlite-kv"))]
fn classify_fetch_url(parsed: &url::Url, allow_loopback: bool) -> Option<bool> {
    if allow_loopback && crate::plugin_package::is_e2e_loopback_http_url(parsed) {
        return Some(true);
    }
    if parsed.scheme() == "https"
        && matches!(parsed.host(), Some(url::Host::Domain(_)))
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.fragment().is_none()
    {
        Some(false)
    } else {
        None
    }
}

#[cfg(any(test, feature = "sqlite-kv"))]
async fn fetch_https_bounded(
    url: String,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, ReplyError> {
    fetch_https_bounded_mode(
        url,
        max_bytes,
        timeout,
        crate::plugin_package::e2e_loopback_source_enabled(),
    )
    .await
}

#[cfg(any(test, feature = "sqlite-kv"))]
async fn fetch_https_bounded_mode(
    url: String,
    max_bytes: usize,
    timeout: Duration,
    allow_loopback: bool,
) -> Result<Vec<u8>, ReplyError> {
    fetch_https_bounded_inner(url, max_bytes, timeout, allow_loopback, None).await
}

/// Fetch an HTTPS URL honoring the administrator's plugin proxy setting
/// (`GET/PATCH /api/plugins/settings`): system proxy, direct connection, or a
/// resolved proxy-pool node. Pool resolution failures fail closed (never fall
/// back to direct silently).
#[cfg(feature = "sqlite-kv")]
pub(super) async fn fetch_https_bounded_for_state(
    state: &AppState,
    url: String,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, ReplyError> {
    use super::a2a_extras::PluginProxyChoice;
    let choice = super::a2a_extras::outbound_proxy_choice(state.alert_store.as_ref())
        .map_err(|message| error_response(&message, StatusCode::BAD_GATEWAY))?;
    let parsed_host_is_loopback = url::Url::parse(&url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|host| host == "127.0.0.1" || host == "localhost" || host == "::1");
    if crate::plugin_package::e2e_loopback_source_enabled() && parsed_host_is_loopback {
        return fetch_https_bounded(url, max_bytes, timeout).await;
    }
    match choice {
        PluginProxyChoice::System => fetch_https_bounded(url, max_bytes, timeout).await,
        PluginProxyChoice::Direct => {
            fetch_https_bounded_inner(
                url,
                max_bytes,
                timeout,
                crate::plugin_package::e2e_loopback_source_enabled(),
                Some(direct_plugin_client()),
            )
            .await
        }
        PluginProxyChoice::Pool(proxy_url) => {
            let client = pooled_plugin_client(&proxy_url)?;
            fetch_https_bounded_inner(
                url,
                max_bytes,
                timeout,
                crate::plugin_package::e2e_loopback_source_enabled(),
                Some(client),
            )
            .await
        }
    }
}

#[cfg(feature = "sqlite-kv")]
fn direct_plugin_client() -> reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .user_agent("AIGX-PluginCenter/1.0")
            .build()
            .expect("direct plugin HTTPS client")
    });
    LazyLock::force(&CLIENT).clone()
}

#[cfg(feature = "sqlite-kv")]
fn pooled_plugin_client(proxy_url: &str) -> Result<reqwest::Client, ReplyError> {
    static CLIENTS: LazyLock<std::sync::Mutex<std::collections::HashMap<String, reqwest::Client>>> =
        LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = CLIENTS.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = guard.get(proxy_url) {
        return Ok(existing.clone());
    }
    let proxy = reqwest::Proxy::all(proxy_url)
        .map_err(|_| error_response("Proxy pool URL is not supported", StatusCode::BAD_GATEWAY))?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .no_proxy()
        .proxy(proxy)
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .user_agent("AIGX-PluginCenter/1.0")
        .build()
        .map_err(|_| {
            error_response("Could not build proxy HTTP client", StatusCode::BAD_GATEWAY)
        })?;
    if guard.len() >= 16 {
        guard.clear();
    }
    guard.insert(proxy_url.to_owned(), client.clone());
    Ok(client)
}

#[cfg(any(test, feature = "sqlite-kv"))]
async fn fetch_https_bounded_inner(
    url: String,
    max_bytes: usize,
    timeout: Duration,
    allow_loopback: bool,
    client_override: Option<reqwest::Client>,
) -> Result<Vec<u8>, ReplyError> {
    let parsed = url::Url::parse(&url)
        .map_err(|_| error_response("Plugin source URL is invalid", StatusCode::BAD_REQUEST))?;
    let loopback = classify_fetch_url(&parsed, allow_loopback).ok_or_else(|| {
        error_response(
            "Plugin source URL must be an HTTPS domain URL",
            StatusCode::BAD_REQUEST,
        )
    })?;
    if !loopback {
        let check_url = url.clone();
        tokio::task::spawn_blocking(move || {
            crate::net_guard::validate_outbound_url(&check_url, false)
        })
        .await
        .map_err(|_| internal_error())?
        .map_err(|_| {
            error_response(
                "Plugin source address is not allowed",
                StatusCode::UNPROCESSABLE_ENTITY,
            )
        })?;
    }
    let client = if let Some(custom) = client_override.as_ref() {
        custom
    } else if loopback {
        plugin_loopback_client()
    } else {
        plugin_client()
    };
    tokio::time::timeout(timeout, async {
        let response = client
            .get(&url)
            .header(
                header::ACCEPT,
                "application/json, application/zip, application/octet-stream;q=0.9, */*;q=0.1",
            )
            .send()
            .await
            .map_err(|_| error_response("Plugin source request failed", StatusCode::BAD_GATEWAY))?;
        let status = response.status();
        if status.is_redirection() {
            return Err(error_response(
                "Plugin source redirects are not allowed",
                StatusCode::BAD_GATEWAY,
            ));
        }
        if !status.is_success() {
            return Err(error_response(
                "Plugin source responded with an error",
                StatusCode::BAD_GATEWAY,
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > max_bytes as u64)
        {
            return Err(error_response(
                "Plugin source response is too large",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| {
                error_response("Plugin source response failed", StatusCode::BAD_GATEWAY)
            })?;
            if chunk.len() > max_bytes.saturating_sub(bytes.len()) {
                return Err(error_response(
                    "Plugin source response is too large",
                    StatusCode::PAYLOAD_TOO_LARGE,
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    })
    .await
    .map_err(|_| {
        error_response(
            "Plugin source request timed out",
            StatusCode::GATEWAY_TIMEOUT,
        )
    })?
}

#[cfg(feature = "sqlite-kv")]
fn source_row_value(
    source: &crate::plugin_package::center::SourceView,
    meta: Option<&super::a2a_extras::SourceMeta>,
) -> Value {
    let mut value = serde_json::to_value(source).unwrap_or(Value::Null);
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "enabled".to_owned(),
            Value::Bool(meta.map(|m| m.enabled).unwrap_or(true)),
        );
        if let Some(name) = meta.and_then(|m| m.display_name.as_ref()) {
            obj.insert("display_name".to_owned(), json!(name));
        }
    }
    value
}

pub(crate) async fn list_sources(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let sources = call_registry(&state, None, |registry| {
            if default_sources_enabled() {
                registry.ensure_default_sources()?;
            }
            registry.list_sources()
        })
        .await?;
        let meta_map = super::a2a_extras::load_source_meta_map(state.alert_store.as_ref());
        if default_sources_enabled() {
            let enabled_sources: Vec<crate::plugin_package::center::SourceView> = sources
                .iter()
                .filter(|s| meta_map.get(&s.id).map(|m| m.enabled).unwrap_or(true))
                .cloned()
                .collect();
            schedule_default_source_refresh(&state, &enabled_sources);
        }
        let rows: Vec<Value> = sources
            .iter()
            .map(|source| source_row_value(source, meta_map.get(&source.id)))
            .collect();
        let (_, runtime_authorized) = global_runner_flags();
        Ok(reply(json!({
            "mode": "plugin_source_configuration",
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "sources": rows,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// Best-effort, non-blocking snapshot capture for default sources that were
/// just seeded (or whose snapshot is still absent). Failures are logged only:
/// no placeholder snapshot is ever written and administrators can refresh
/// manually. Each refresh still goes through `refresh_source_now`, which keeps
/// the HTTPS/size/timeout guards and the single-flight permit.
#[cfg(feature = "sqlite-kv")]
fn schedule_default_source_refresh(
    state: &AppState,
    sources: &[crate::plugin_package::center::SourceView],
) {
    struct RefreshGuard(String);
    impl Drop for RefreshGuard {
        fn drop(&mut self) {
            DEFAULT_SOURCE_REFRESH
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&self.0);
        }
    }

    for source in sources {
        if !crate::plugin_package::center::default_source_needs_refresh(source) {
            continue;
        }
        let mut in_flight = DEFAULT_SOURCE_REFRESH
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if !in_flight.insert(source.id.clone()) {
            continue;
        }
        drop(in_flight);
        let state = state.clone();
        let guard = RefreshGuard(source.id.clone());
        let expected_revision = source.revision;
        tokio::spawn(async move {
            let id = guard.0.clone();
            let outcome = refresh_source_now(
                &state,
                id.clone(),
                crate::plugin_package::center::RefreshInput { expected_revision },
                crate::plugin_package::center::DEFAULT_SOURCE_ACTOR.to_owned(),
            )
            .await;
            drop(guard);
            if let Err((status, Json(body))) = outcome {
                tracing::warn!(
                    source_id = %id,
                    status = status.as_u16(),
                    error = body
                        .get("error")
                        .and_then(|value| value.as_str())
                        .unwrap_or("unknown"),
                    "default plugin source bootstrap refresh failed"
                );
            }
        });
    }
}

pub(crate) async fn save_source(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::SourceInput =
            read_json(request, JSON_LIMIT).await?;
        let source = call_registry(&state, None, move |registry| {
            registry.save_source(id, input, actor)
        })
        .await?;
        let (_, runtime_authorized) = global_runner_flags();
        let meta_map = super::a2a_extras::load_source_meta_map(state.alert_store.as_ref());
        let source_value = source_row_value(&source, meta_map.get(&source.id));
        Ok(reply(json!({
            "mode": "plugin_source_configuration",
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "source": source_value,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn remove_source(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::RevisionInput =
            read_json(request, JSON_LIMIT).await?;
        let source = call_registry(&state, None, move |registry| {
            registry.remove_source(id, input, actor)
        })
        .await?;
        let (_, runtime_authorized) = global_runner_flags();
        Ok(reply(json!({
            "mode": "plugin_source_configuration",
            "removed": true,
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "source": source,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

/// Shared "receive catalog bytes → record snapshot" refresh step.
///
/// Used by both the admin refresh endpoint and the `pluginCatalogCheck`
/// maintenance task so both paths share the same single-flight permit, URL
/// guard, size bound and official-task transport rules.
#[cfg(feature = "sqlite-kv")]
pub(crate) async fn refresh_source_now(
    state: &AppState,
    id: String,
    input: crate::plugin_package::center::RefreshInput,
    actor: String,
) -> Result<crate::plugin_package::center::SourceView, ReplyError> {
    let permit = acquire(
        &SOURCE_FETCH,
        "Another plugin source refresh is in progress",
    )?;
    let prepare_id = id.clone();
    let target = call_registry(state, None, move |registry| {
        registry.prepare_refresh(&prepare_id, input)
    })
    .await?;
    if target.needs_official_task_transport() {
        let catalog = crate::plugin_package::center::official_task::download_catalog()
            .await
            .map_err(official_fetch_error)?;
        call_registry(state, Some(permit), move |registry| {
            registry.record_official_task_refresh(target, catalog, actor)
        })
        .await
    } else {
        let url = target.source_url().to_owned();
        let bytes = fetch_https_bounded_for_state(
            state,
            url,
            crate::plugin_package::center::MAX_CATALOG_BYTES,
            CATALOG_FETCH_TIMEOUT,
        )
        .await?;
        call_registry(state, Some(permit), move |registry| {
            registry.record_refresh(target, &bytes, actor)
        })
        .await
    }
}

pub(crate) async fn refresh_source(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::RefreshInput =
            read_json(request, JSON_LIMIT).await?;
        if super::a2a_extras::load_source_meta_map(state.alert_store.as_ref())
            .get(&id)
            .is_some_and(|meta| !meta.enabled)
        {
            return Err(error_response(
                "Plugin source is disabled; enable it before refreshing",
                StatusCode::CONFLICT,
            ));
        }
        let source = refresh_source_now(&state, id, input, actor).await?;
        let (_, runtime_authorized) = global_runner_flags();
        Ok(reply(json!({
            "mode": "plugin_source_catalog_snapshot",
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "source": source,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn official_fetch_error(
    error: crate::plugin_package::center::official_task::FetchError,
) -> ReplyError {
    use crate::plugin_package::center::official_task::FetchError;
    let (text, status) = match error {
        FetchError::Address => (
            "Official plugin address did not pass direct connection policy",
            StatusCode::BAD_GATEWAY,
        ),
        FetchError::Transport | FetchError::RejectedResponse => (
            "Official plugin source did not return a direct response",
            StatusCode::BAD_GATEWAY,
        ),
        FetchError::Size => (
            "Official plugin response did not match the required size",
            StatusCode::BAD_GATEWAY,
        ),
        FetchError::Timeout => (
            "Official plugin request timed out",
            StatusCode::GATEWAY_TIMEOUT,
        ),
    };
    error_response(text, status)
}

pub(crate) async fn verify_official_task_read_only(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let _ = actor;
        use crate::plugin_package::center::official_task::VerifyOfficialTaskInput;

        let input: VerifyOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let target = call_registry(&state, None, move |registry| {
            registry.prepare_official_task(&id, input)
        })
        .await?;
        let bytes = target.download().await.map_err(official_fetch_error)?;
        let evidence = call_registry(&state, Some(permit), move |registry| {
            registry.verify_official_task_read_only(target, &bytes)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_verification_read_only",
            "evidence": evidence,
            "preview_saved": false,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn stage_official_task(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::VerifyOfficialTaskInput;

        let input: VerifyOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let target = call_registry(&state, None, move |registry| {
            registry.prepare_official_task(&id, input)
        })
        .await?;
        let bytes = target.download().await.map_err(official_fetch_error)?;
        let staged = call_registry(&state, Some(permit), move |registry| {
            registry.stage_official_task(target, &bytes, &actor)
        })
        .await?;
        let stage_sha256 = staged.evidence_sha256().map_err(|_| internal_error())?;
        Ok(reply(json!({
            "mode": "official_a2a_task_staged_only",
            "staged": staged,
            "stage_sha256": stage_sha256,
            "artifact_staged": true,
            "preview_saved": false,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn review_official_task_custody(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::VerifyOfficialTaskInput;

        let input: VerifyOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let review = call_registry(&state, Some(permit), move |registry| {
            registry.review_official_task_custody(&id, input)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_custody_review_read_only",
            "review": review,
            "approval_issued": false,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
        Err(unavailable())
    }
}

pub(crate) async fn approve_official_task_custody(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::ApproveOfficialTaskInput;

        let input: ApproveOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let approval = call_registry(&state, Some(permit), move |registry| {
            registry.approve_official_task_custody(&id, input, &actor)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_custody_approved_only",
            "approval": approval,
            "custody_approved": true,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn review_official_task_revocation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::CustodyReceiptInput;

        let input: CustodyReceiptInput = read_json(request, VERIFY_LIMIT).await?;
        let review = call_registry(&state, None, move |registry| {
            registry.review_official_task_revocation(&id, input)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_revocation_review_read_only",
            "review": review,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
        Err(unavailable())
    }
}

pub(crate) async fn revoke_official_task_custody(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::RevokeOfficialTaskInput;

        let input: RevokeOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let revocation = call_registry(&state, None, move |registry| {
            registry.revoke_official_task_custody(&id, input, &actor)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_custody_revoked_only",
            "revocation": revocation,
            "custody_revoked": true,
            "install_approved": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn private_install_ingress() -> Result<(), ReplyError> {
    if *PRIVATE_TASK_INSTALL_INGRESS {
        Ok(())
    } else {
        Err(error_response(
            "Private official task installation is disabled",
            StatusCode::SERVICE_UNAVAILABLE,
        ))
    }
}

pub(crate) async fn review_private_official_task_install(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::VerifyOfficialTaskInput;

        private_install_ingress()?;
        let input: VerifyOfficialTaskInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let review = call_registry(&state, Some(permit), move |registry| {
            registry.review_private_official_task_install(&id, input)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_private_install_review_read_only",
            "review": review,
            "install_enabled": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
        Err(unavailable())
    }
}

pub(crate) async fn install_official_task_privately(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::center::official_task::PrivateInstallInput;

        private_install_ingress()?;
        let input: PrivateInstallInput = read_json(request, VERIFY_LIMIT).await?;
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let installation = call_registry(&state, Some(permit), move |registry| {
            registry.install_official_task_privately(&id, input, &actor)
        })
        .await?;
        Ok(reply(json!({
            "mode": "official_a2a_task_private_install_disabled",
            "installation": installation,
            "install_recorded": true,
            "install_enabled": false,
            "runtime_authorized": false,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn verify_release(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::VerifyInput =
            read_json(request, VERIFY_LIMIT).await?;
        let verify_plugin_id = input.plugin_id.clone();
        let verify_version = input.version.clone();
        let permit = acquire(
            &PACKAGE_VERIFY,
            "Another plugin package verification is in progress",
        )?;
        let prepare_id = id.clone();
        let target = call_registry(&state, None, move |registry| {
            registry.prepare_verify(prepare_id, input)
        })
        .await?;
        let url = target.asset_url().to_owned();
        let max_bytes = target.max_download_bytes();
        let bytes =
            fetch_https_bounded_for_state(&state, url, max_bytes, PACKAGE_FETCH_TIMEOUT).await?;
        let preview = call_registry(&state, Some(permit), move |registry| {
            registry.record_verify(target, &bytes, actor)
        })
        .await?;
        let runtime_authorized = runtime_authorized_for_version(&verify_plugin_id, &verify_version);
        Ok(reply(json!({
            "mode": "package_verification_preview",
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "preview": preview,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn list_installs(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let config = state.config_manager.get().await;
        let allow_prerelease =
            super::a2a_extras::effective_channel_allows_prerelease(&state, &config);
        let installs = call_registry(&state, None, move |registry| {
            registry.list_installs_with_updates_with_channel(allow_prerelease)
        })
        .await?;
        let (runner_attached, runtime_authorized) = global_runner_flags();
        // Additive per-install runner flags: the top-level flags cover the
        // whole process-wide registry and cannot prove a single install's
        // active version is attached/authorized. Existing fields stay intact.
        let installs: Vec<Value> = installs
            .into_iter()
            .map(|row| {
                let (attached, authorized) = runner_flags(&row.install.plugin_id);
                let mut value = serde_json::to_value(&row).unwrap_or(Value::Null);
                if let Some(object) = value.as_object_mut() {
                    object.insert("runner_attached".to_string(), Value::Bool(attached));
                    object.insert("runtime_authorized".to_string(), Value::Bool(authorized));
                }
                value
            })
            .collect();
        Ok(reply(json!({
            "mode": "plugin_install_state",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "installs": installs,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// `GET /api/plugins/update` — aggregate update check over the current install
/// book and source snapshots. Read-only: it never fetches a source, never
/// approves and never installs anything. Callers that want a fresh assessment
/// first `POST /api/plugins/sources/refresh`.
pub(crate) async fn check_update(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let config = state.config_manager.get().await;
        let allow_prerelease =
            super::a2a_extras::effective_channel_allows_prerelease(&state, &config);
        let installs = call_registry(&state, None, move |registry| {
            registry.list_installs_with_updates_with_channel(allow_prerelease)
        })
        .await?;
        let rows: Vec<Value> = installs
            .iter()
            .filter_map(|row| serde_json::to_value(row).ok())
            .collect();
        let (updates, assessments) = summarize_update_rows(&rows);
        let (_, runtime_authorized) = global_runner_flags();
        let checked_at = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0);
        Ok(reply(json!({
            "mode": "plugin_update_check",
            "refreshed": false,
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "checked_at_utc_ms": checked_at,
            "error": false,
            "updates": updates,
            "assessments": assessments,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// Flatten install rows into A2A-shaped `updates` (`id/current/latest`) plus a
/// per-install status table. Pure so it can be tested without `AppState`.
#[cfg(feature = "sqlite-kv")]
fn summarize_update_rows(rows: &[Value]) -> (Vec<Value>, Vec<Value>) {
    let mut updates = Vec::new();
    let mut assessments = Vec::new();
    for row in rows {
        let Some(id) = row.get("plugin_id").and_then(Value::as_str) else {
            continue;
        };
        let status = row
            .get("update_status")
            .and_then(Value::as_str)
            .unwrap_or("undetermined");
        assessments.push(json!({ "id": id, "status": status }));
        if row.get("updatable").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let Some(update) = row.get("update").filter(|value| value.is_object()) else {
            continue;
        };
        let Some(current) = update.get("current_version").and_then(Value::as_str) else {
            continue;
        };
        let Some(latest) = update.get("candidate_version").and_then(Value::as_str) else {
            continue;
        };
        updates.push(json!({
            "id": id,
            "name": id,
            "current": current,
            "latest": latest,
            "source_id": update.get("source_id").cloned().unwrap_or(Value::Null),
            "archive_sha256": update.get("archive_sha256").cloned().unwrap_or(Value::Null),
            "archive_bytes": update.get("archive_bytes").cloned().unwrap_or(Value::Null),
            "already_approved": update.get("already_approved").cloned().unwrap_or(Value::Bool(false)),
        }));
    }
    (updates, assessments)
}

/// Summarize one bulk-refresh outcome into a JSON row. Success carries the
/// new revision/snapshot revision; failure keeps the real HTTP status and
/// error message so the caller never reports a failed source as refreshed.
#[cfg(feature = "sqlite-kv")]
fn refresh_outcome_row(
    id: &str,
    outcome: Result<crate::plugin_package::center::SourceView, ReplyError>,
) -> Value {
    match outcome {
        Ok(view) => json!({
            "id": id,
            "ok": true,
            "revision": view.revision,
            "snapshot_revision": view.snapshot.as_ref().map(|snapshot| snapshot.revision),
        }),
        Err((status, Json(body))) => json!({
            "id": id,
            "ok": false,
            "status": status.as_u16(),
            "error": body.get("error").cloned().unwrap_or(Value::Null),
            "code": body.get("code").cloned().unwrap_or(Value::Null),
        }),
    }
}

#[cfg(feature = "sqlite-kv")]
fn count_refresh_failures(results: &[Value]) -> usize {
    results
        .iter()
        .filter(|row| row.get("ok").and_then(Value::as_bool) != Some(true))
        .count()
}

/// `POST /api/plugins/sources/refresh` — refresh every configured source once.
/// Failures are reported per source and never abort the remaining sources;
/// nothing is approved or installed by this call.
pub(crate) async fn refresh_all_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let sources = call_registry(&state, None, |registry| {
            if default_sources_enabled() {
                registry.ensure_default_sources()?;
            }
            registry.list_sources()
        })
        .await?;
        let meta_map = super::a2a_extras::load_source_meta_map(state.alert_store.as_ref());
        let mut results = Vec::with_capacity(sources.len());
        for source in sources {
            let id = source.id.clone();
            if meta_map.get(&id).is_some_and(|meta| !meta.enabled) {
                results.push(json!({
                    "id": id,
                    "ok": true,
                    "skipped": true,
                    "reason": "source_disabled",
                }));
                continue;
            }
            let input = crate::plugin_package::center::RefreshInput {
                expected_revision: source.revision,
            };
            let outcome = refresh_source_now(&state, id.clone(), input, actor.clone()).await;
            results.push(refresh_outcome_row(&id, outcome));
        }
        let failed = count_refresh_failures(&results);
        let skipped = results
            .iter()
            .filter(|row| row.get("skipped").and_then(Value::as_bool) == Some(true))
            .count();
        let (_, runtime_authorized) = global_runner_flags();
        Ok(reply(json!({
            "mode": "plugin_source_catalog_snapshot",
            "install_approved": false,
            "runtime_authorized": runtime_authorized,
            "refreshed": results.len() - failed - skipped,
            "failed": failed,
            "skipped": skipped,
            "results": results,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = actor;
        Err(unavailable())
    }
}

pub(crate) async fn approve_install(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::ApproveInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.approve(plugin_id, input, actor)
        })
        .await?;
        let enabled = install.enabled();
        sync_plugin_runner(&state, sync_id.clone()).await?;
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_approval",
            "install_approved": true,
            "enabled": enabled,
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

pub(crate) async fn enable_install(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::VersionActionInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let prior = lookup_install_record(&state, sync_id.clone()).await?;
        let rollback_actor = actor.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.enable(plugin_id, input, actor)
        })
        .await?;
        let failed_revision = install.revision;
        if let Err(error) = sync_plugin_runner(&state, sync_id.clone()).await {
            restore_after_runner_sync_failure(
                &state,
                sync_id.clone(),
                prior,
                failed_revision,
                rollback_actor,
            )
            .await;
            return Err(error);
        }
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_lifecycle",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

pub(crate) async fn disable_install(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::RevisionInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.disable(plugin_id, input, actor)
        })
        .await?;
        sync_plugin_runner(&state, sync_id.clone()).await?;
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_lifecycle",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

pub(crate) async fn upgrade_install(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::VersionActionInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let prior = lookup_install_record(&state, sync_id.clone()).await?;
        let rollback_actor = actor.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.upgrade(plugin_id, input, actor)
        })
        .await?;
        let failed_revision = install.revision;
        if let Err(error) = sync_plugin_runner(&state, sync_id.clone()).await {
            restore_after_runner_sync_failure(
                &state,
                sync_id.clone(),
                prior,
                failed_revision,
                rollback_actor,
            )
            .await;
            return Err(error);
        }
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_lifecycle",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

/// Automatic upgrade used by the scheduled catalog check while the operator
/// enabled `autoUpdate` in the plugin settings. Callers only pass candidates
/// the update assessment already proved approved and permission-unchanged;
/// this function never approves a version. It reuses the interactive upgrade
/// path (revision CAS, runner re-sync, rollback on runner failure) and returns
/// the error message for the maintenance detail row.
#[cfg(feature = "sqlite-kv")]
pub(crate) async fn auto_upgrade_install(
    state: &AppState,
    plugin_id: String,
    expected_revision: u64,
    version: String,
    actor: String,
) -> Result<crate::plugin_package::center::InstallRecord, String> {
    let prior = lookup_install_record(state, plugin_id.clone())
        .await
        .map_err(|(status, Json(body))| reply_error_message(status, &body))?;
    let rollback_actor = actor.clone();
    let upgrade_id = plugin_id.clone();
    let input = crate::plugin_package::center::VersionActionInput {
        version,
        expected_revision,
    };
    let install = call_registry(state, None, move |registry| {
        registry.upgrade(upgrade_id, input, actor)
    })
    .await
    .map_err(|(status, Json(body))| reply_error_message(status, &body))?;
    let failed_revision = install.revision;
    if let Err((status, Json(body))) = sync_plugin_runner(state, plugin_id.clone()).await {
        restore_after_runner_sync_failure(state, plugin_id, prior, failed_revision, rollback_actor)
            .await;
        return Err(reply_error_message(status, &body));
    }
    Ok(install)
}

#[cfg(feature = "sqlite-kv")]
fn reply_error_message(status: StatusCode, body: &Value) -> String {
    let detail = body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("未知错误");
    format!("HTTP {}：{detail}", status.as_u16())
}

pub(crate) async fn rollback_install(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::VersionActionInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let prior = lookup_install_record(&state, sync_id.clone()).await?;
        let rollback_actor = actor.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.rollback(plugin_id, input, actor)
        })
        .await?;
        let failed_revision = install.revision;
        if let Err(error) = sync_plugin_runner(&state, sync_id.clone()).await {
            restore_after_runner_sync_failure(
                &state,
                sync_id.clone(),
                prior,
                failed_revision,
                rollback_actor,
            )
            .await;
            return Err(error);
        }
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_lifecycle",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

pub(crate) async fn uninstall_plugin(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: crate::plugin_package::center::RevisionInput =
            read_json(request, VERIFY_LIMIT).await?;
        let sync_id = plugin_id.clone();
        let install = call_registry(&state, None, move |registry| {
            registry.uninstall(plugin_id, input, actor)
        })
        .await?;
        sync_plugin_runner(&state, sync_id.clone()).await?;
        let (runner_attached, runtime_authorized) = runner_flags(&sync_id);
        Ok(reply(json!({
            "mode": "plugin_install_lifecycle",
            "runner_attached": runner_attached,
            "runtime_authorized": runtime_authorized,
            "install": install,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, plugin_id, request);
        Err(unavailable())
    }
}

pub(crate) async fn list_audit(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let events = call_registry(&state, None, |registry| registry.audit()).await?;
        Ok(reply(json!({
            "mode": "plugin_center_audit",
            "events": events,
        })))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fetch_requires_https_domain_and_net_guard_rejects_loopback() {
        for url in [
            "http://plugins.example.test/catalog.json",
            "https://127.0.0.1/catalog.json",
            "https://user:secret@plugins.example.test/catalog.json",
        ] {
            let error = fetch_https_bounded(url.into(), 64, Duration::from_secs(1))
                .await
                .unwrap_err();
            assert_eq!(error.0, StatusCode::BAD_REQUEST);
        }
        for url in [
            "http://127.0.0.1:8080/catalog.json",
            "http://localhost:18080/package.zip",
        ] {
            let error = fetch_https_bounded_mode(url.into(), 64, Duration::from_secs(1), false)
                .await
                .unwrap_err();
            assert_eq!(error.0, StatusCode::BAD_REQUEST);
        }
        let error = fetch_https_bounded(
            "https://localhost/catalog.json".into(),
            64,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::UNPROCESSABLE_ENTITY);
        let (_, Json(body)) = error;
        assert_eq!(body["success"], false);
        assert!(!body.to_string().contains("localhost"));
    }

    #[test]
    fn loopback_fetch_override_is_limited_to_explicit_local_http_ports() {
        for raw in [
            "http://127.0.0.1:8080/catalog.json",
            "http://localhost:18080/package.zip",
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert_eq!(classify_fetch_url(&parsed, true), Some(true), "{raw}");
            assert_eq!(classify_fetch_url(&parsed, false), None, "{raw}");
        }
        for raw in [
            "http://127.0.0.1/catalog.json",
            "http://localhost/catalog.json",
            "http://127.0.0.2:8080/catalog.json",
            "https://127.0.0.1:8080/catalog.json",
            "http://user@127.0.0.1:8080/catalog.json",
            "http://127.0.0.1:8080/catalog.json#fragment",
            "http://localhost.evil.test:8080/catalog.json",
            "http://[::1]:8080/catalog.json",
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert_eq!(classify_fetch_url(&parsed, true), None, "{raw}");
        }
        assert_eq!(
            classify_fetch_url(
                &url::Url::parse("https://plugins.example.test/catalog.json").unwrap(),
                true
            ),
            Some(false)
        );
    }

    #[tokio::test]
    async fn loopback_fetch_override_serves_direct_http_only_when_enabled() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        crate::install_rustls_provider_for_tests();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 1024];
            let _ = socket.read(&mut request).await;
            let body = b"{\"ok\":true}";
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
        });
        let url = format!("http://127.0.0.1:{port}/catalog.json");
        let bytes = fetch_https_bounded_mode(url, 64, Duration::from_secs(5), true)
            .await
            .unwrap();
        assert_eq!(bytes, b"{\"ok\":true}");
        server.await.unwrap();
    }

    #[test]
    fn internal_error_does_not_leak_storage_details() {
        let (status, Json(body)) = internal_error();
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["success"], false);
        assert!(!body.to_string().contains("private"));
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn summarize_update_rows_flattens_only_real_candidates() {
        let rows = vec![
            json!({
                "plugin_id": "alpha",
                "updatable": true,
                "update_status": "updatable",
                "update": {
                    "current_version": "1.0.0",
                    "candidate_version": "1.1.0",
                    "source_id": "a2a-official",
                    "archive_sha256": "a".repeat(64),
                    "archive_bytes": 10,
                    "already_approved": false
                }
            }),
            json!({ "plugin_id": "beta", "updatable": false, "update_status": "up_to_date" }),
            json!({ "plugin_id": "gamma", "updatable": false, "update_status": "not_enabled" }),
            // Malformed candidate (missing candidate_version) must not be reported as an update.
            json!({
                "plugin_id": "delta",
                "updatable": true,
                "update_status": "updatable",
                "update": { "current_version": "2.0.0" }
            }),
            json!({ "updatable": true, "update_status": "updatable" }),
        ];
        let (updates, assessments) = summarize_update_rows(&rows);
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["id"], "alpha");
        assert_eq!(updates[0]["current"], "1.0.0");
        assert_eq!(updates[0]["latest"], "1.1.0");
        assert_eq!(updates[0]["source_id"], "a2a-official");
        assert_eq!(updates[0]["already_approved"], false);
        assert_eq!(assessments.len(), 4);
        assert_eq!(assessments[1]["status"], "up_to_date");
        assert_eq!(assessments[2]["status"], "not_enabled");
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn refresh_outcome_rows_keep_real_failure_status() {
        let view = crate::plugin_package::center::SourceView {
            id: "ok-source".into(),
            url: "https://plugins.example.test/catalog.json".into(),
            revision: 3,
            trusted_keys: Vec::new(),
            signature_format: crate::plugin_package::center::SourceSignatureFormat::default(),
            snapshot: None,
        };
        let success = refresh_outcome_row("ok-source", Ok(view));
        assert_eq!(success["ok"], true);
        assert_eq!(success["revision"], 3);
        assert!(success["snapshot_revision"].is_null());

        let failure = refresh_outcome_row(
            "bad-source",
            Err(error_response(
                "Source revision conflict",
                StatusCode::CONFLICT,
            )),
        );
        assert_eq!(failure["ok"], false);
        assert_eq!(failure["status"], 409);
        assert_eq!(failure["error"], "Source revision conflict");

        let results = vec![success, failure];
        assert_eq!(count_refresh_failures(&results), 1);
        assert_eq!(results.len() - count_refresh_failures(&results), 1);
    }
}
