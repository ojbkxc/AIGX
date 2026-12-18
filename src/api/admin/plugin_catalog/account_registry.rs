//! Admin-only offline account metadata. Never a source of runtime permission.
use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

async fn authorized(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<String, (StatusCode, Json<Value>)> {
    let (config, actor, _, _) = verify_admin_principal(state, headers).await?;
    if !state.plugin_account_registry_local || config.database.is_enabled() {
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
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input = read_json(request, 8 * 1024).await?;
        run(state, move |registry| {
            Ok(serde_json::json!({"catalog": registry.sync_catalog(id, input, actor)?}))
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
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation(Registry::new(&state.alert_store)?)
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
