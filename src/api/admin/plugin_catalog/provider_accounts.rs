//! Admin-only provider account lifecycle bound to plugin supply channels.
//! Credentials and login context stay server-side; responses never include them.
use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
use crate::channel::ChannelType;

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevisionRequest {
    expected_revision: u64,
}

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

fn runner_unavailable() -> (StatusCode, Json<Value>) {
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({
            "success": false,
            "error": "Plugin authorization runner is unavailable",
            "blockers": ["runner_unavailable"],
        })),
    )
}

fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

fn channel_provider(
    state: &AppState,
    channel_id: &str,
) -> Result<String, (StatusCode, Json<Value>)> {
    let channel = state.channel_store.get(channel_id).ok_or_else(|| {
        error_response(
            "Plugin supply channel not found",
            StatusCode::UNPROCESSABLE_ENTITY,
        )
    })?;
    if channel.channel_type != ChannelType::Plugin || channel.plugin_provider.trim().is_empty() {
        return Err(error_response(
            "Account must bind to a plugin supply channel with a provider",
            StatusCode::UNPROCESSABLE_ENTITY,
        ));
    }
    Ok(channel.plugin_provider.clone())
}

pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |accounts| {
            Ok(serde_json::json!({"accounts": accounts.list(now_ms())?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn get(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, move |accounts| {
            Ok(serde_json::json!({"account": accounts.get(&id, now_ms())?}))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn create(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::CreateRequest;
        let request: CreateRequest = read_json(request, 8 * 1024).await?;
        let provider = channel_provider(&state, &request.channel_id)?;
        let input = crate::plugin_package::provider_accounts::CreateInput {
            tenant_id: request.tenant_id,
            channel_id: request.channel_id,
            provider,
            source_lock: request.source_lock,
        };
        run(state, move |accounts| {
            Ok(serde_json::json!({
                "account": accounts.create(input, actor, now_ms())?
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = actor;
        Err(unavailable())
    }
}

pub(crate) async fn login(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let result = run(state, move |accounts| {
            accounts.login_preconditions(&id, input.expected_revision, now_ms())?;
            Ok(serde_json::json!({}))
        })
        .await;
        result?;
        Err(runner_unavailable())
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn renew(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let result = run(state, move |accounts| {
            accounts.renewal_preconditions(&id, input.expected_revision, now_ms())?;
            Ok(serde_json::json!({}))
        })
        .await;
        result?;
        Err(runner_unavailable())
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

pub(crate) async fn cancel_session(
    State(state): State<AppState>,
    Path((id, session_id)): Path<(String, String)>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::ActionInput;
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "session": accounts.cancel_session(&tenant, &id, &session_id, action, now_ms())?
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, session_id);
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
        use crate::plugin_package::provider_accounts::ActionInput;
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.revoke(&tenant, &id, action, now_ms())?
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn disable(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::ActionInput;
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.disable(&tenant, &id, action, now_ms())?
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn enable(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::ActionInput;
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.enable(&tenant, &id, action, now_ms())?
            }))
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
            "Invalid plugin provider account input",
            StatusCode::BAD_REQUEST,
        )
    })
}

#[cfg(feature = "sqlite-kv")]
async fn run(
    state: AppState,
    operation: impl FnOnce(
            crate::plugin_package::provider_accounts::ProviderAccounts<'_>,
        ) -> anyhow::Result<Value>
        + Send
        + 'static,
) -> Reply {
    use crate::plugin_package::provider_accounts::ProviderAccounts;
    static WORK: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
        std::sync::LazyLock::new(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)));
    let permit = WORK.clone().try_acquire_owned().map_err(|_| {
        error_response(
            "Plugin provider accounts are busy",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        operation(ProviderAccounts::new(
            &state.alert_store,
            crate::crypto::secret::data_dir(),
        )?)
    })
    .await
    .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?;
    let value = result.map_err(|error| registry_error(&error))?;
    Ok((
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({"success": true, "data": value})),
    ))
}

#[cfg(feature = "sqlite-kv")]
fn registry_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::provider_accounts::Refusal;
    let (message, status) = match error.downcast_ref::<Refusal>() {
        Some(Refusal::Storage) => return unavailable(),
        Some(Refusal::Input) => (
            "Invalid plugin provider account input",
            StatusCode::BAD_REQUEST,
        ),
        Some(Refusal::EvidenceMissing) => (
            "Exact recorded source evidence not found",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Some(Refusal::NotFound) => ("Plugin provider account not found", StatusCode::NOT_FOUND),
        Some(Refusal::Conflict) => (
            "Account changed, or its state does not permit this operation",
            StatusCode::CONFLICT,
        ),
        Some(Refusal::Capacity) => (
            "Plugin provider account capacity reached",
            StatusCode::CONFLICT,
        ),
        _ => (
            "Could not access plugin provider accounts",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    };
    error_response(message, status)
}
