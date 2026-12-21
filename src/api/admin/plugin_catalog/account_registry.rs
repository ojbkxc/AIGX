//! Admin-only offline account metadata. Never a source of runtime permission.
use axum::{
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::Value;
use std::collections::HashMap;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, Json<Value>)> {
    let (_config, actor, _, _) = verify_admin_principal(state, headers).await?;
    if !state.plugin_account_registry_local {
        return Err(unavailable());
    }
    Ok(actor)
}

fn unavailable() -> (StatusCode, Json<Value>) {
    error_response(
        "Local plugin account registry is unavailable",
        StatusCode::SERVICE_UNAVAILABLE,
    )
}

pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |registry| {
            Ok(serde_json::json!({"accounts": registry.list()?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn create(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 4 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"account": registry.create(input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = actor;
        Err(unavailable())
    }
}

pub(crate) async fn revoke(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 4 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"account": registry.revoke(id, input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, move |registry| {
            Ok(serde_json::json!({"catalog": registry.catalog(&id)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn stage_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 8 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"catalog": registry.stage_catalog(id, input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn change_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 8 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"catalog": registry.change_catalog(id, input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn sync_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    catalog_read(state, id, request, CatalogOperation::LegacySync).await
}

/// Explicit operator action. Never called implicitly by listing accounts.
pub(crate) async fn inspect_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    catalog_read(state, id, request, CatalogOperation::Inspect).await
}

/// Explicit A2A v3.7.3 refresh; the legacy sync route retains its old dialect.
pub(crate) async fn refresh_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    catalog_read(state, id, request, CatalogOperation::Refresh).await
}

#[derive(Clone, Copy)]
enum CatalogOperation {
    Inspect,
    LegacySync,
    Refresh,
}

async fn catalog_read(
    state: AppState,
    id: String,
    request: Request,
    op: CatalogOperation,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::account_registry::{Registry, SyncInput};
        use crate::plugin_package::catalog_runtime::{read_models_for_pre_enrollment, CatalogRead};
        let input: SyncInput = read_json(request, 8 * 1024).await?;
        let runtime_ready = state.plugin_transport.ready();
        // Carry the entire server-derived source lock across the account mapping.
        // Matching only the ID and version does not identify the original package.
        let target = {
            let store = state.alert_store.clone();
            let account_id = id.clone();
            let input = input.clone();
            tokio::task::spawn_blocking(move || {
                Registry::with_runtime(&store, runtime_ready)?
                    .catalog_sync_target(&account_id, &input)
            })
            .await
            .map_err(|_| registry_error(&anyhow::anyhow!("account metadata task failed")))?
            .map_err(|error| registry_error(&error))?
        };
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let result = read_models_for_pre_enrollment(
            state.alert_store.clone(),
            state.data_dir.clone(),
            id.clone(),
            &target.source_lock,
            now_ms,
            match op {
                CatalogOperation::Inspect => CatalogRead::Inspect,
                CatalogOperation::LegacySync => CatalogRead::LegacySync,
                CatalogOperation::Refresh => CatalogRead::Refresh,
            },
        )
        .await;
        if matches!(op, CatalogOperation::Inspect) {
            return run(state, move |registry| {
                // Refuse to return a result for a superseded enrollment/catalog.
                registry.catalog_sync_target(&id, &input)?;
                let (ids, error) = match result {
                    Ok(list) => (Some(list.into_model_ids()), None),
                    Err(code) => (None, Some(code)),
                };
                Ok(serde_json::json!({"inspection": {
                    "account_id": id,
                    "account_revision": input.expected_account_revision,
                    "catalog_revision": input.expected_catalog_revision,
                    "method": "models.list",
                    "model_ids": ids,
                    "error_code": error,
                    "remote_refresh_verified": false,
                    "catalog_changed": false
                }}))
            })
            .await;
        }
        run(state, move |registry| {
            Ok(serde_json::json!({
                "catalog": registry.sync_runtime_catalog(id, input, target, result, actor)?
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, op);
        Err(unavailable())
    }
}

pub(crate) async fn validate_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::bridge::plugin::PluginValidationCall;
        use crate::plugin_package::account_registry::{Registry, ValidationInput};
        let input: ValidationInput = read_json(request, 4 * 1024).await?;
        let runtime_ready = state.plugin_transport.ready();
        let target = {
            let store = state.alert_store.clone();
            let account_id = id.clone();
            let input = input.clone();
            tokio::task::spawn_blocking(move || {
                Registry::with_runtime(&store, runtime_ready)?
                    .validation_target(&account_id, &input)
            })
            .await
            .map_err(|_| registry_error(&anyhow::anyhow!("account metadata task failed")))?
            .map_err(|error| registry_error(&error))?
        };
        let call = PluginValidationCall {
            account_id: target.account_id.clone(),
            plugin_id: target.plugin_id.clone(),
            plugin_version: target.plugin_version.clone(),
            target: target.target.clone(),
            model_ids: target.model_ids.clone(),
            catalog_revision: target.catalog_revision,
        };
        if let Err(error) = state.plugin_transport.validate(&call).await {
            let status = if state.plugin_transport.ready() {
                StatusCode::BAD_GATEWAY
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            return Err(error_response(
                &format!("Plugin route validation failed: {}", error.message),
                status,
            ));
        }
        run(state, move |registry| {
            Ok(serde_json::json!({"catalog": registry.record_validation(id, input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn route_network(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |registry| {
            Ok(serde_json::json!({"network": registry.route_network()?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

/// Read-only preview of what disabling or uninstalling one plugin affects:
/// provider accounts bound to it, public aliases and routes still referencing
/// its route candidates. Mutates nothing; the install action stays a separate
/// explicit request.
pub(crate) async fn install_impact(
    State(state): State<AppState>,
    Path(plugin_id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::account_registry::Registry;
        use crate::plugin_package::provider_accounts::ProviderAccounts;
        let runtime_ready = state.plugin_transport.ready();
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let result = tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
            let route =
                Registry::with_runtime(&store, runtime_ready)?.plugin_route_impact(&plugin_id)?;
            let now = u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0);
            let accounts = ProviderAccounts::new(&store, data_dir)?.list(now)?;
            let mut ids = Vec::new();
            let mut eligible = 0usize;
            for view in &accounts {
                if view.provider() == plugin_id {
                    if view.dispatch_eligible() {
                        eligible += 1;
                    }
                    ids.push(view.id().to_owned());
                }
            }
            Ok(serde_json::json!({
                "plugin_id": plugin_id,
                "accounts": { "total": ids.len(), "eligible": eligible, "ids": ids },
                "public_aliases": route.public_aliases,
                "routes": route.routes,
            }))
        })
        .await
        .map_err(|_| {
            error_response(
                "Could not compute plugin install impact",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
        let value = result.map_err(|error| registry_error(&error))?;
        Ok((
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({"success": true, "data": value})),
        ))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = plugin_id;
        Err(unavailable())
    }
}

pub(crate) async fn route_preview(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let model = query
            .get("model")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty() && value.len() <= 256);
        run(state, move |registry| {
            Ok(serde_json::json!({"plan": registry.route_dispatch_plan(model.as_deref())?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = query;
        Err(unavailable())
    }
}

pub(crate) async fn preview_route_channel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 16 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"impact": registry.preview_channel(id, input)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn route_channel_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, move |registry| {
            Ok(serde_json::json!({"history": registry.route_history(&id)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn preview_rollback_channel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    route_rollback(state, id, request, false).await
}

pub(crate) async fn rollback_channel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    route_rollback(state, id, request, true).await
}

async fn route_rollback(state: AppState, id: String, request: Request, apply: bool) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 1024).await?;
        run(state, move |registry| {
            if apply {
                Ok(serde_json::json!({"network": registry.rollback_channel(id, input, actor)?}))
            } else {
                Ok(serde_json::json!({"impact": registry.preview_rollback(id, input)?}))
            }
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, apply);
        Err(unavailable())
    }
}

pub(crate) async fn configure_route_channel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 16 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"network": registry.configure_channel(id, input, actor)?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
async fn read_json<T: serde::de::DeserializeOwned>(
    request: Request,
    limit: usize,
) -> Result<T, (StatusCode, Json<Value>)> {
    let is_json = request
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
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
        std::time::Duration::from_secs(2),
        axum::body::to_bytes(request.into_body(), limit),
    )
    .await
    .map_err(|_| error_response("Request body timed out", StatusCode::REQUEST_TIMEOUT))?
    .map_err(|_| error_response("Invalid or oversized request body", StatusCode::BAD_REQUEST))?;
    serde_json::from_slice(&body).map_err(|_| {
        error_response(
            "Invalid plugin account metadata input",
            StatusCode::BAD_REQUEST,
        )
    })
}

#[cfg(feature = "sqlite-kv")]
async fn run(
    state: AppState,
    operation: impl FnOnce(crate::plugin_package::account_registry::Registry<'_>) -> anyhow::Result<Value>
        + Send
        + 'static,
) -> Reply {
    use crate::plugin_package::account_registry::Registry;
    static WORK: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)));
    let permit = WORK.clone().try_acquire_owned().map_err(|_| {
        error_response(
            "Plugin account registry is busy",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })?;
    let runtime_ready = state.plugin_transport.ready();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation(Registry::with_runtime(&state.alert_store, runtime_ready)?)
    })
    .await
    .map_err(|_| registry_error(&anyhow::anyhow!("account metadata task failed")))?;
    let value = result.map_err(|error| registry_error(&error))?;
    Ok((
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({"success": true, "data": value})),
    ))
}

#[cfg(feature = "sqlite-kv")]
fn registry_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::account_registry::Refusal;
    let (message, status) = match error.downcast_ref::<Refusal>() {
        Some(Refusal::Storage) => return unavailable(),
        Some(Refusal::Input) => (
            "Invalid plugin account metadata input",
            StatusCode::BAD_REQUEST,
        ),
        Some(Refusal::EvidenceMissing) => (
            "Exact recorded source evidence not found",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::NotFound) => ("Plugin account metadata not found", StatusCode::NOT_FOUND),
        Some(Refusal::Conflict) => (
            "Account or catalog revision changed, or its state does not permit this operation",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::PublicationBlocked(blockers)) => {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "success": false,
                    "error": "Plugin model publication is blocked",
                    "publication_blockers": blockers,
                })),
            );
        }
        Some(Refusal::Capacity) => (
            "Plugin account metadata capacity reached",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::Exhausted) => ("Plugin catalog revision exhausted", StatusCode::CONFLICT),
        _ => (
            "Could not access plugin account metadata",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    };
    error_response(message, status)
}
