//! Admin-only preview. A submitted catalog remains local bytes; its URLs are
//! never resolved and its entries are never registered or executed.
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Multipart, Request, State},
    http::{header, HeaderMap, StatusCode},
    Json,
};
use futures::StreamExt;
use serde_json::{json, Value};

use super::common::{error_response, verify_admin};
use crate::{
    api::openai::AppState,
    plugin_catalog::{self, Error},
    plugin_package,
};

pub(crate) mod a2a_extras;
pub(crate) mod account_registry;
pub(crate) mod center;
pub(crate) mod checkin;
pub(crate) mod local_collectors;
pub(crate) mod local_install;
pub(crate) mod magpie_catalog;
pub(crate) mod plugin_tasks;
pub(crate) mod provider_accounts;
mod script_manifest;
pub(crate) mod scripts;
pub(crate) mod task_jobs;

pub(crate) async fn handle_preview_script_manifest(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, request.headers()).await?;
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(script_manifest::MAX_MANIFEST);
    let bytes = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        read_plugin_body(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Plugin upload timed out", StatusCode::REQUEST_TIMEOUT))??;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| error_response("Invalid package.json", StatusCode::BAD_REQUEST))?;
    let preview = script_manifest::parse(&value).map_err(|error| {
        let message = match error {
            script_manifest::Error::Invalid => "Expected a valid npm package name and version",
            script_manifest::Error::UnsafeEntry => "Package entry must be a safe relative path",
        };
        error_response(message, StatusCode::BAD_REQUEST)
    })?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "mode": "script_manifest_metadata_only",
            "entry_existence": "not_checked",
            "runtime_compatibility": "not_checked",
            "preview": preview,
        }
    })))
}

pub(crate) async fn handle_preview(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Run the standard active-admin/expiry/revocation gate before reading.
    verify_admin(&state, request.headers()).await?;
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(plugin_catalog::MAX_CATALOG_BYTES);
    let bytes = read_plugin_body(request.into_body(), limit).await?;
    let catalog = plugin_catalog::preview(&bytes).map_err(|error| {
        let (code, message) = match error {
            Error::Oversized => (StatusCode::PAYLOAD_TOO_LARGE, "Plugin catalog is too large"),
            Error::InvalidJson => (StatusCode::BAD_REQUEST, "Invalid plugin catalog JSON"),
            Error::UnsupportedSchema => (
                StatusCode::BAD_REQUEST,
                "Plugin catalog format must be schema 1 or 2",
            ),
            Error::MissingPluginArray => (StatusCode::BAD_REQUEST, "Missing plugins array"),
        };
        error_response(message, code)
    })?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "mode": "metadata_only",
            "runtime_supported": false,
            "catalog": catalog,
        },
    })))
}

type CalendarResult = Result<Json<Value>, (StatusCode, Json<Value>)>;
static CALENDAR_PREVIEW: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub(crate) async fn handle_preview_task_calendar(
    State(state): State<AppState>,
    request: Request,
) -> CalendarResult {
    let access = verify_admin(&state, request.headers()).await.map(|_| ());
    preview_task_calendar_request(
        access,
        request,
        state.config_manager.max_request_body_bytes(),
    )
    .await
}

async fn preview_task_calendar_request(
    access: Result<(), (StatusCode, Json<Value>)>,
    request: Request,
    configured_body_limit: usize,
) -> CalendarResult {
    use crate::plugin_package::task_calendar::{self, Refusal};
    access?; // Authorize before holding any resources or reading the body.
    let is_json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("application/json")
        });
    if !is_json {
        return Err(error_response(
            "Expected a JSON calendar query",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ));
    }
    let permit = CALENDAR_PREVIEW.try_acquire().map_err(|_| {
        error_response(
            "Task calendar preview is busy",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })?;
    let limit = configured_body_limit.min(task_calendar::MAX_BODY_BYTES);
    let bytes = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        read_plugin_body(request.into_body(), limit),
    )
    .await
    .map_err(|_| {
        error_response(
            "Task calendar request timed out",
            StatusCode::REQUEST_TIMEOUT,
        )
    })??;
    let query: task_calendar::Query = serde_json::from_slice(&bytes)
        .map_err(|_| error_response("Invalid task calendar query", StatusCode::BAD_REQUEST))?;
    let preview = tokio::task::spawn_blocking(move || {
        // Keep the permit until the bounded worker exits, even on client disconnect.
        let _permit = permit;
        task_calendar::preview(query)
    })
    .await
    .map_err(|_| {
        error_response(
            "Task calendar worker failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
    .map_err(|refusal| match refusal {
        Refusal::Invalid => error_response("Invalid task calendar query", StatusCode::BAD_REQUEST),
        Refusal::WindowOffsetChange => error_response(
            "Calendar windows with an offset transition are not supported",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Refusal::UnsupportedMatch => error_response(
            "Calendar pattern could not be evaluated",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    })?;
    Ok(Json(
        json!({"success":true,"data":{"mode":"calendar_preview_only","scheduled":false,"preview":preview}}),
    ))
}

// Only one administrator upload or inspection per process. Hold the permit
// in the blocking task too, including if the client disconnects after upload.
static PACKAGE_INSPECTION: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub(crate) async fn handle_inspect_package(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, request.headers()).await?;
    let kind = package_kind(request.headers(), true)?;
    let (inspection, member) =
        inspect_package_upload(&state, request, kind, |inspection, bytes| {
            let member = plugin_package::provider_member::evidence(&inspection, bytes);
            Ok((inspection, member))
        })
        .await?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "mode": match kind {
                PackageUploadKind::Archive(_) => "offline_archive_inspection",
                PackageUploadKind::ScheduledTaskScript => "offline_script_inspection",
            },
            "runtime_compatibility": "not_checked",
            "publisher_signature": "not_checked",
            "authorization": "not_granted",
            "inspection": inspection,
            "providerMemberEvidence": member,
        },
    })))
}

fn package_permit() -> Result<tokio::sync::SemaphorePermit<'static>, (StatusCode, Json<Value>)> {
    PACKAGE_INSPECTION.try_acquire().map_err(|_| {
        error_response(
            "Another plugin inspection is in progress",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })
}

type SourceResponseError = (StatusCode, Json<Value>);

pub(crate) async fn handle_builtin_plugin_trial(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, SourceResponseError> {
    #[cfg(not(all(target_os = "linux", feature = "experimental-plugin-trial")))]
    {
        verify_admin(&state, request.headers()).await?;
        Err(trial_unavailable())
    }
    #[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
    {
        use crate::plugin_trial::grant::{start, Owner};
        let (_, user, session, expires_at) =
            super::common::verify_admin_principal(&state, request.headers()).await?;
        trial_enabled()?;
        let generation = trial_grant_id(request.headers())?;
        let headers = request.headers().clone();
        require_empty_trial_input(request).await?;
        // Authentication may have changed while the body was being read.
        let (_, current_user, current_session, _) =
            super::common::verify_admin_principal(&state, &headers).await?;
        if user != current_user || session != current_session {
            return Err(error_response(
                "Trial session changed",
                StatusCode::UNAUTHORIZED,
            ));
        }
        let owner = Owner {
            user: &user,
            session: &session,
            expires_at,
        };
        let handle = start(&owner, generation, || {
            !state.session_registry.is_revoked(&session)
        })
        .map_err(trial_grant_error)?;
        let trial = handle.await.ok().and_then(Result::ok).ok_or_else(|| {
            error_response(
                "Built-in plugin trial did not complete",
                StatusCode::BAD_GATEWAY,
            )
        })?;
        Ok(Json(json!({"success":true, "data":{
            "mode":"builtin_admin_trial", "trial":trial,
            "customer_routing":"disabled", "billing":"not_applicable",
            "third_party_execution":"not_granted",
        }})))
    }
}

pub(crate) async fn handle_issue_builtin_trial_grant(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, SourceResponseError> {
    #[cfg(not(all(target_os = "linux", feature = "experimental-plugin-trial")))]
    {
        verify_admin(&state, request.headers()).await?;
        Err(trial_unavailable())
    }
    #[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
    {
        use crate::plugin_trial::grant::{issue, Owner};
        verify_admin(&state, request.headers()).await?;
        trial_enabled()?;
        let headers = request.headers().clone();
        require_empty_trial_input(request).await?;
        let (_, user, session, expires_at) =
            super::common::verify_admin_principal(&state, &headers).await?;
        let owner = Owner {
            user: &user,
            session: &session,
            expires_at,
        };
        let grant = issue(&owner).map_err(trial_grant_error)?;
        Ok(Json(json!({"success":true, "data":grant})))
    }
}

pub(crate) async fn handle_revoke_builtin_trial_grant(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, SourceResponseError> {
    #[cfg(not(all(target_os = "linux", feature = "experimental-plugin-trial")))]
    {
        verify_admin(&state, &headers).await?;
        Err(trial_unavailable())
    }
    #[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
    {
        use crate::plugin_trial::grant::{revoke, Owner};
        let (_, user, session, expires_at) =
            super::common::verify_admin_principal(&state, &headers).await?;
        let owner = Owner {
            user: &user,
            session: &session,
            expires_at,
        };
        let removed = revoke(&owner, trial_grant_id(&headers)?);
        Ok(Json(
            json!({"success":true, "data":{"revoked_pending":removed}}),
        ))
    }
}

#[cfg(not(all(target_os = "linux", feature = "experimental-plugin-trial")))]
fn trial_unavailable() -> SourceResponseError {
    error_response(
        "Built-in plugin trial not available",
        StatusCode::NOT_IMPLEMENTED,
    )
}

#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
fn trial_enabled() -> Result<(), SourceResponseError> {
    if crate::plugin_trial::enabled() {
        Ok(())
    } else {
        Err(trial_grant_error(
            crate::plugin_trial::grant::Error::Disabled,
        ))
    }
}

#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
fn trial_grant_id(headers: &HeaderMap) -> Result<uuid::Uuid, SourceResponseError> {
    let raw = exact_header(headers, "x-aigx-trial-grant", 36)?;
    uuid::Uuid::parse_str(&raw)
        .ok()
        .filter(|id| id.to_string() == raw)
        .ok_or_else(|| {
            error_response(
                "Invalid built-in trial authorization",
                StatusCode::BAD_REQUEST,
            )
        })
}

#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
fn trial_grant_error(error: crate::plugin_trial::grant::Error) -> SourceResponseError {
    use crate::plugin_trial::grant::Error;
    let (message, status) = match error {
        Error::Disabled => (
            "Built-in plugin trial is disabled",
            StatusCode::SERVICE_UNAVAILABLE,
        ),
        Error::Busy => (
            "Another built-in trial or authorization is in progress",
            StatusCode::TOO_MANY_REQUESTS,
        ),
        Error::Missing => (
            "Built-in trial authorization is not pending for this session",
            StatusCode::CONFLICT,
        ),
        Error::Expired => ("Built-in trial authorization expired", StatusCode::GONE),
        Error::Worker => (
            "Built-in plugin trial did not complete",
            StatusCode::BAD_GATEWAY,
        ),
    };
    error_response(message, status)
}

#[cfg(all(target_os = "linux", feature = "experimental-plugin-trial"))]
async fn require_empty_trial_input(request: Request) -> Result<(), SourceResponseError> {
    let empty = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        axum::body::to_bytes(request.into_body(), 1),
    )
    .await
    .is_ok_and(|body| body.is_ok_and(|bytes| bytes.is_empty()));
    if empty {
        Ok(())
    } else {
        Err(error_response(
            "Built-in trial requires an empty body",
            StatusCode::BAD_REQUEST,
        ))
    }
}

pub(crate) async fn handle_match_package_source(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, SourceResponseError> {
    verify_admin(&state, request.headers()).await?;
    let matched = source_upload(&state, request, |catalog, package, pin, id, version| {
        plugin_package::source_match::verify(catalog, package, pin, id, version)
            .map_err(|reason| source_refusal(&reason))
    })
    .await?;
    Ok(Json(json!({"success":true, "data":{
        "mode":"offline_catalog_consistency",
        "matched":matched, "publisher_signature":"not_checked",
        "runtime_compatibility":"not_checked", "authorization":"not_granted",
    }})))
}

pub(crate) async fn handle_record_source_lock(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, SourceResponseError> {
    verify_admin(&state, request.headers()).await?;
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(source_storage_required())
    }
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let lock = source_upload(
            &state,
            request,
            move |catalog, package, pin, id, version| {
                plugin_package::source_match::source_locks::record(
                    &store, catalog, package, pin, id, version,
                )
                .map_err(source_lock_error)
            },
        )
        .await?;
        Ok(Json(json!({"success":true, "data":{
            "mode":"offline_source_evidence", "lock":lock, "publisher_signature":"not_checked",
            "runtime_compatibility":"not_checked", "authorization":"not_granted",
        }})))
    }
}

pub(crate) async fn handle_codearts_preview_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<impl axum::response::IntoResponse, SourceResponseError> {
    verify_admin(&state, &headers).await?;
    #[cfg(not(feature = "sqlite-kv"))]
    let result: Result<
        (
            [(axum::http::header::HeaderName, &'static str); 1],
            Json<Value>,
        ),
        SourceResponseError,
    > = Err(source_storage_required());
    #[cfg(feature = "sqlite-kv")]
    let result = {
        let permit = package_permit()?;
        let store = state.alert_store.clone();
        let evidence = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            plugin_package::codearts_preview::read(&store)
        })
        .await
        .map_err(|_| source_storage_error())?
        .map_err(|_| source_storage_error())?;
        Ok((
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(json!({"success": true, "data": evidence})),
        ))
    };
    result
}

pub(crate) async fn handle_list_source_locks(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, SourceResponseError> {
    verify_admin(&state, &headers).await?;
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(source_storage_required())
    }
    #[cfg(feature = "sqlite-kv")]
    {
        let permit = package_permit()?;
        let store = state.alert_store.clone();
        let locks = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            plugin_package::source_match::source_locks::list(&store)
        })
        .await
        .map_err(|_| source_storage_error())?
        .map_err(source_lock_error)?;
        Ok(Json(
            json!({"success":true, "data":{"mode":"offline_source_evidence","locks":locks}}),
        ))
    }
}

#[cfg(not(feature = "sqlite-kv"))]
fn source_storage_required() -> SourceResponseError {
    error_response(
        "Offline source locks require transactional storage",
        StatusCode::NOT_IMPLEMENTED,
    )
}

#[cfg(feature = "sqlite-kv")]
fn source_storage_error() -> SourceResponseError {
    error_response(
        "Could not access offline source locks",
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

#[cfg(feature = "sqlite-kv")]
fn source_lock_error(error: anyhow::Error) -> SourceResponseError {
    use plugin_package::source_match::source_locks::Refusal;
    match error.downcast_ref::<Refusal>() {
        Some(Refusal::Invalid(reason)) => source_refusal(reason),
        Some(Refusal::Conflict) => error_response(
            "This plugin version already has different pinned evidence",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::Capacity) => error_response(
            "Offline source lock capacity reached",
            StatusCode::INSUFFICIENT_STORAGE,
        ),
        _ => source_storage_error(),
    }
}

fn source_refusal(reason: &plugin_package::source_match::Refusal) -> SourceResponseError {
    use plugin_package::source_match::Refusal;
    let message = match reason {
        Refusal::CatalogDigest => "Catalog digest did not match",
        Refusal::CatalogSelection(crate::plugin_catalog::selection::Error::Bounds) => {
            "Catalog or selected release is outside inspection limits"
        }
        Refusal::CatalogSelection(_) => "Could not select one exact provider version",
        Refusal::PackageSize => "Package size did not match the catalog",
        Refusal::PackageDigest => "Package digest did not match the catalog",
        Refusal::PackageIdentity => "Package layout or identity did not match the catalog",
    };
    error_response(message, StatusCode::UNPROCESSABLE_ENTITY)
}

/// Shared bounded reader for the read-only check and explicit durable recorder.
/// Both entry points authenticate before this function gets the request.
async fn source_upload<T, F>(
    state: &AppState,
    request: Request,
    finish: F,
) -> Result<T, SourceResponseError>
where
    T: Send + 'static,
    F: FnOnce(&[u8], &[u8], [u8; 32], &str, &str) -> Result<T, SourceResponseError>
        + Send
        + 'static,
{
    let max_zip = plugin_package::PackageKind::ProviderWasm.max_bytes();
    const MAX_ENVELOPE: usize = 16 * 1024;
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(plugin_catalog::MAX_CATALOG_BYTES + max_zip + MAX_ENVELOPE);
    let catalog_pin = exact_header(request.headers(), "x-plugin-catalog-sha256", 64)?;
    let catalog_pin = plugin_package::parse_expected_digest(&catalog_pin)
        .ok_or_else(|| error_response("Invalid catalog digest", StatusCode::BAD_REQUEST))?;
    let id = exact_header(request.headers(), "x-plugin-id", 64)?;
    let version = exact_header(request.headers(), "x-plugin-version", 128)?;
    let permit = package_permit()?;
    let (catalog, package) = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        read_source_files(request, limit, max_zip),
    )
    .await
    .map_err(|_| error_response("Plugin upload timed out", StatusCode::REQUEST_TIMEOUT))??;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        finish(&catalog, &package, catalog_pin, &id, &version)
    })
    .await
    .map_err(|_| {
        error_response(
            "Plugin source check failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
}

async fn read_source_files(
    request: Request,
    limit: usize,
    max_zip: usize,
) -> Result<(Vec<u8>, Vec<u8>), (StatusCode, Json<Value>)> {
    use tower::ServiceExt;
    // Apply Axum's actual layer before extraction. Its public layer value
    // isn't the request extension that Multipart reads to limit the stream.
    let layered = tower::ServiceBuilder::new()
        .layer(DefaultBodyLimit::max(limit))
        .service(tower::service_fn(|request: Request| async move {
            Ok::<_, std::convert::Infallible>(Multipart::from_request(request, &()).await)
        }));
    let mut parts = match layered.oneshot(request).await {
        Ok(result) => result.map_err(|_| source_multipart_error(StatusCode::BAD_REQUEST))?,
        Err(never) => match never {},
    };
    let (mut catalog, mut package) = (None, None);
    while let Some(mut field) = parts
        .next_field()
        .await
        .map_err(|e| source_multipart_error(e.status()))?
    {
        let (slot, max) = match field.name() {
            Some("catalog") if catalog.is_none() => {
                (&mut catalog, plugin_catalog::MAX_CATALOG_BYTES)
            }
            Some("package") if package.is_none() => (&mut package, max_zip),
            _ => {
                return Err(error_response(
                    "Expected one catalog and one package",
                    StatusCode::BAD_REQUEST,
                ))
            }
        };
        let mut chunked = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|e| source_multipart_error(e.status()))?
        {
            if chunk.len() > max.saturating_sub(chunked.len()) {
                return Err(source_multipart_error(StatusCode::PAYLOAD_TOO_LARGE));
            }
            chunked.extend_from_slice(&chunk);
        }
        *slot = Some(chunked);
    }
    catalog.zip(package).ok_or_else(|| {
        error_response(
            "Expected one catalog and one package",
            StatusCode::BAD_REQUEST,
        )
    })
}

fn exact_header(
    headers: &HeaderMap,
    name: &'static str,
    max: usize,
) -> Result<String, (StatusCode, Json<Value>)> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let value = values
        .next()
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && value.len() <= max && *value == value.trim());
    match (value, values.next()) {
        (Some(value), None) => Ok(value.to_owned()),
        _ => Err(error_response(
            "Invalid or repeated plugin selection header",
            StatusCode::BAD_REQUEST,
        )),
    }
}

fn source_multipart_error(status: StatusCode) -> (StatusCode, Json<Value>) {
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        error_response("Plugin input is too large", status)
    } else {
        error_response(
            "Could not read plugin source upload",
            StatusCode::BAD_REQUEST,
        )
    }
}

#[derive(Clone, Copy)]
enum PackageUploadKind {
    Archive(plugin_package::PackageKind),
    ScheduledTaskScript,
}

impl PackageUploadKind {
    fn max_bytes(self) -> usize {
        match self {
            Self::Archive(kind) => kind.max_bytes(),
            Self::ScheduledTaskScript => plugin_package::TASK_SCRIPT_MAX_BYTES,
        }
    }

    fn accepts_media_type(self, media_type: &str) -> bool {
        media_type.eq_ignore_ascii_case("application/octet-stream")
            || match self {
                Self::Archive(_) => media_type.eq_ignore_ascii_case("application/zip"),
                Self::ScheduledTaskScript => {
                    media_type.eq_ignore_ascii_case("text/javascript")
                        || media_type.eq_ignore_ascii_case("application/javascript")
                }
            }
    }
}

async fn inspect_package_upload<T, F>(
    state: &AppState,
    request: Request,
    kind: PackageUploadKind,
    finish: F,
) -> Result<T, (StatusCode, Json<Value>)>
where
    T: Send + 'static,
    F: FnOnce(plugin_package::Inspection, &[u8]) -> Result<T, (StatusCode, Json<Value>)>
        + Send
        + 'static,
{
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.split(';').next().unwrap_or_default().trim());
    if !content_type.is_some_and(|media_type| kind.accepts_media_type(media_type)) {
        let expected = match kind {
            PackageUploadKind::Archive(_) => "Expected a ZIP upload",
            PackageUploadKind::ScheduledTaskScript => "Expected a JavaScript file",
        };
        return Err(error_response(expected, StatusCode::UNSUPPORTED_MEDIA_TYPE));
    }
    // Normal HTTP header casing is irrelevant. An invalid or repeated value
    // never silently disables the requested integrity check.
    let expected_headers = request.headers().get_all("x-plugin-sha256");
    let mut values = expected_headers.iter();
    let expected = match (values.next(), values.next()) {
        (None, _) => None,
        (Some(value), None) => Some(
            value
                .to_str()
                .ok()
                .and_then(plugin_package::parse_expected_digest)
                .ok_or_else(|| {
                    error_response("Invalid X-Plugin-Sha256", StatusCode::BAD_REQUEST)
                })?,
        ),
        _ => {
            return Err(error_response(
                "Repeated X-Plugin-Sha256",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    let limit = state
        .config_manager
        .max_request_body_bytes()
        .min(kind.max_bytes());
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|declared| declared > limit as u64)
    {
        return Err(error_response(
            "Plugin input is too large",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    let permit = package_permit()?;
    let bytes = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        read_plugin_body(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Plugin upload timed out", StatusCode::REQUEST_TIMEOUT))??;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let inspection = match kind {
            PackageUploadKind::Archive(kind) => plugin_package::inspect(&bytes, expected, kind),
            PackageUploadKind::ScheduledTaskScript => {
                plugin_package::inspect_task_script(&bytes, expected)
            }
        }
        .ok_or_else(|| {
            error_response("Plugin input is too large", StatusCode::PAYLOAD_TOO_LARGE)
        })?;
        finish(inspection, &bytes)
    })
    .await
    .map_err(|_| {
        error_response(
            "Plugin inspection failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
}

pub(crate) async fn handle_save_package_receipt(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, request.headers()).await?;
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(error_response(
            "Inspection receipts require transactional storage",
            StatusCode::NOT_IMPLEMENTED,
        ))
    }
    #[cfg(feature = "sqlite-kv")]
    {
        // AppState shares this FileStore with other admin metadata. Receipts use their own key.
        let store = state.alert_store.clone();
        let kind = package_kind(request.headers(), false)?;
        let receipt = inspect_package_upload(&state, request, kind, move |inspection, _| {
            plugin_package::receipts::record(&store, &inspection).map_err(receipt_error)
        })
        .await?;
        Ok(Json(json!({"success": true, "data": {
            "receipt": receipt, "publisher_signature": "not_checked",
            "runtime_compatibility": "not_checked", "authorization": "not_granted",
        }})))
    }
}

pub(crate) async fn handle_list_package_receipts(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(error_response(
            "Inspection receipts require transactional storage",
            StatusCode::NOT_IMPLEMENTED,
        ))
    }
    #[cfg(feature = "sqlite-kv")]
    {
        let permit = package_permit()?;
        let store = state.alert_store.clone();
        let receipts = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            plugin_package::receipts::list(&store).map_err(receipt_error)
        })
        .await
        .map_err(|_| {
            error_response(
                "Plugin receipt read failed",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })??;
        Ok(Json(
            json!({"success": true, "data": {"receipts": receipts}}),
        ))
    }
}

#[cfg(feature = "sqlite-kv")]
fn receipt_error(error: anyhow::Error) -> (StatusCode, Json<Value>) {
    use plugin_package::receipts::Refusal;
    let (message, status) = match error.downcast_ref::<Refusal>() {
        Some(Refusal::Invalid) => (
            "Plugin package cannot be recorded",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::Conflict) => (
            "This plugin version already has a different digest",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::Capacity) => (
            "Plugin receipt limit reached",
            StatusCode::INSUFFICIENT_STORAGE,
        ),
        _ => (
            "Could not access plugin receipts",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    };
    error_response(message, status)
}

fn package_kind(
    headers: &HeaderMap,
    allow_task_script: bool,
) -> Result<PackageUploadKind, (StatusCode, Json<Value>)> {
    use plugin_package::PackageKind;
    use PackageUploadKind::{Archive, ScheduledTaskScript};
    let kind_headers = headers.get_all("x-plugin-package-kind");
    let mut kinds = kind_headers.iter();
    let kind = match (kinds.next(), kinds.next()) {
        (None, _) => Archive(PackageKind::ProviderWasm),
        (Some(value), None) => match value.to_str().ok() {
            Some("provider_wasm") => Archive(PackageKind::ProviderWasm),
            Some("scheduled_task") => Archive(PackageKind::ScheduledTask),
            Some("local_collector") => Archive(PackageKind::LocalCollector),
            Some("scheduled_task_script") if allow_task_script => ScheduledTaskScript,
            _ => {
                return Err(error_response(
                    "Invalid X-Plugin-Package-Kind",
                    StatusCode::BAD_REQUEST,
                ))
            }
        },
        _ => {
            return Err(error_response(
                "Repeated X-Plugin-Package-Kind",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    Ok(kind)
}

async fn read_plugin_body(body: Body, limit: usize) -> Result<Vec<u8>, (StatusCode, Json<Value>)> {
    // A route-wide body extractor would accumulate before the admin check.
    // This collects only authenticated data, and counts before each append,
    // including for request bodies with no Content-Length (e.g. chunked).
    let mut stream = body.into_data_stream();
    let mut bytes = Vec::new();
    while let Some(frame) = stream.next().await {
        let frame = frame
            .map_err(|_| error_response("Could not read plugin input", StatusCode::BAD_REQUEST))?;
        if frame.len() > limit.saturating_sub(bytes.len()) {
            return Err(error_response(
                "Plugin input is too large",
                StatusCode::PAYLOAD_TOO_LARGE,
            ));
        }
        bytes.extend_from_slice(&frame);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;

    #[tokio::test]
    async fn task_calendar_denies_before_polling_body_and_requires_explicit_time() {
        let reject = |status| Err(error_response("fixture auth denied", status));
        let json_request = |body| {
            Request::builder()
                .header(header::CONTENT_TYPE, "application/json")
                .body(body)
                .unwrap()
        };
        for status in [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN] {
            let never_read = futures::stream::poll_fn(
                |_| -> std::task::Poll<Option<Result<Bytes, std::io::Error>>> {
                    panic!("non-admin request body must not be polled")
                },
            );
            let request = json_request(Body::from_stream(never_read));
            assert_eq!(
                preview_task_calendar_request(reject(status), request, 1024)
                    .await
                    .unwrap_err()
                    .0,
                status
            );
        }
        let wrong_type = Request::new(Body::from("{}"));
        assert_eq!(
            preview_task_calendar_request(Ok(()), wrong_type, 1024)
                .await
                .unwrap_err()
                .0,
            StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        let oversize = json_request(Body::from(vec![b' '; 1025]));
        assert_eq!(
            preview_task_calendar_request(Ok(()), oversize, 4096)
                .await
                .unwrap_err()
                .0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let missing_time = json_request(Body::from(r#"{"cron":"0 * * * *"}"#));
        assert_eq!(
            preview_task_calendar_request(Ok(()), missing_time, 1024)
                .await
                .unwrap_err()
                .0,
            StatusCode::BAD_REQUEST
        );
        let valid = json_request(Body::from(
            r#"{"cron":"* * * * *","after_utc_ms":946684800000,"limit":1}"#,
        ));
        let Json(value) = preview_task_calendar_request(Ok(()), valid, 1024)
            .await
            .unwrap();
        assert_eq!(value["data"]["mode"], "calendar_preview_only");
        assert_eq!(value["data"]["scheduled"], false);
        assert_eq!(
            value["data"]["preview"]["occurrences_utc_ms"],
            json!([946_684_860_000_i64])
        );
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn receipt_errors_do_not_expose_storage_details() {
        use plugin_package::receipts::Refusal;
        for (cause, expected) in [
            (Refusal::Invalid, StatusCode::UNPROCESSABLE_ENTITY),
            (Refusal::Conflict, StatusCode::CONFLICT),
            (Refusal::Capacity, StatusCode::INSUFFICIENT_STORAGE),
        ] {
            assert_eq!(receipt_error(cause.into()).0, expected);
        }
        let (status, Json(body)) = receipt_error(anyhow::anyhow!("private test storage detail"));
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!body.to_string().contains("private test storage detail"));
    }

    #[test]
    fn package_inspection_rejects_concurrent_work() {
        let held = package_permit().unwrap();
        assert_eq!(
            package_permit().unwrap_err().0,
            StatusCode::TOO_MANY_REQUESTS
        );
        drop(held);
        assert!(package_permit().is_ok());
    }

    #[tokio::test]
    async fn preview_body_limit_is_inclusive_and_counts_chunks() {
        assert_eq!(
            read_plugin_body(Body::from("abcd"), 4).await.unwrap(),
            b"abcd"
        );
        let body = Body::from_stream(futures::stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(b"abc")),
            Ok(Bytes::from_static(b"de")),
        ]));
        let (status, _) = read_plugin_body(body, 4).await.unwrap_err();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn source_multipart_enforces_the_configured_total_and_the_field_limit() {
        const LARGE: usize = 2 * 1024 * 1024 + 1;
        let request = || {
            let chunks = [
                Bytes::from_static(b"--fixture\r\nContent-Disposition: form-data; name=\"catalog\"\r\n\r\n"),
                Bytes::from(vec![b' '; LARGE]),
                Bytes::from_static(b"\r\n--fixture\r\nContent-Disposition: form-data; name=\"package\"\r\n\r\nzip\r\n--fixture--\r\n"),
            ];
            Request::builder()
                .header(
                    header::CONTENT_TYPE,
                    "multipart/form-data; boundary=fixture",
                )
                .body(Body::from_stream(futures::stream::iter(
                    chunks.map(Ok::<_, std::io::Error>),
                )))
                .unwrap()
        };
        let (catalog, package) = read_source_files(request(), LARGE + 512, 3).await.unwrap();
        assert_eq!(catalog.len(), LARGE);
        assert_eq!(package, b"zip");
        for (total, max_zip) in [(1024 * 1024, 3), (LARGE + 512, 2)] {
            assert_eq!(
                read_source_files(request(), total, max_zip)
                    .await
                    .unwrap_err()
                    .0,
                StatusCode::PAYLOAD_TOO_LARGE
            );
        }
    }
    #[test]
    fn package_kind_defaults_to_provider_and_requires_one_explicit_task_header() {
        use plugin_package::PackageKind;
        let mut headers = HeaderMap::new();
        assert!(matches!(
            package_kind(&headers, true),
            Ok(PackageUploadKind::Archive(PackageKind::ProviderWasm))
        ));
        headers.insert("x-plugin-package-kind", "scheduled_task".parse().unwrap());
        assert!(matches!(
            package_kind(&headers, true),
            Ok(PackageUploadKind::Archive(PackageKind::ScheduledTask))
        ));
        headers.append("x-plugin-package-kind", "provider_wasm".parse().unwrap());
        assert!(matches!(
            package_kind(&headers, true),
            Err((StatusCode::BAD_REQUEST, _))
        ));
        headers.insert("x-plugin-package-kind", "automatic".parse().unwrap());
        assert!(matches!(
            package_kind(&headers, true),
            Err((StatusCode::BAD_REQUEST, _))
        ));
        headers.insert(
            "x-plugin-package-kind",
            "scheduled_task_script".parse().unwrap(),
        );
        let kind = package_kind(&headers, true).unwrap_or_else(|_| panic!("expected task script"));
        assert!(matches!(kind, PackageUploadKind::ScheduledTaskScript));
        assert!(matches!(
            package_kind(&headers, false),
            Err((StatusCode::BAD_REQUEST, _))
        ));
        assert!(kind.accepts_media_type("text/javascript"));
        assert!(!kind.accepts_media_type("application/zip"));
        assert!(!PackageUploadKind::Archive(PackageKind::ScheduledTask)
            .accepts_media_type("text/javascript"));
        assert_eq!(kind.max_bytes(), 256 * 1024);
    }
}
