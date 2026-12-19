//! Admin-only upstream plugin check-in data plane.
//!
//! This is separate from customer wallet check-in (`/api/checkin`). It only
//! accepts the local pre-enrolled supplier account registry and never stores
//! credentials or grants runtime authority.
use axum::{
    extract::{Path, Query, Request, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderName, StatusCode},
    Json,
};
use serde_json::Value;

use crate::api::admin::common::verify_admin_principal;
use crate::api::openai::AppState;

type Reply = Result<([(HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

const NO_STORE: &str = "no-store";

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

fn error_response(message: &str, status: StatusCode) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(serde_json::json!({"success": false, "error": message})),
    )
}

fn no_store(value: Value) -> ([(HeaderName, &'static str); 1], Json<Value>) {
    (
        [(CACHE_CONTROL, NO_STORE)],
        Json(serde_json::json!({"success": true, "data": value})),
    )
}

#[derive(serde::Deserialize)]
pub(crate) struct HistoryQuery {
    limit: Option<u32>,
}

pub(crate) async fn list(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::list(&state).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::detail(&state, &id).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn history(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::history(&state, &id, query.limit).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query.limit);
        Err(unavailable())
    }
}

pub(crate) async fn run(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::run(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn schedule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::schedule(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn capability(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::capability(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn verify(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::verify(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
mod enabled {
    use super::*;
    use crate::plugin_package::account_registry::{
        Account, Refusal as AccountRefusal, Registry, Status,
    };
    use crate::plugin_package::checkin::{
        self, AccountAuthority, DeclaredCapability, Refusal, ScheduleInput, Trigger,
    };
    use crate::storage::FileStore;
    use serde::de::DeserializeOwned;

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct RunBody {
        expected_account_revision: u64,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ScheduleBody {
        expected_account_revision: u64,
        expected_plan_revision: u64,
        cron: String,
        timezone: String,
        auto_enabled: bool,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct CapabilityBody {
        expected_account_revision: u64,
        declared_checkin: bool,
        declared_claims: bool,
        #[serde(default)]
        declared_tasks: Option<bool>,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct VerifyBody {
        expected_account_revision: u64,
        occurrence_day: Option<String>,
    }

    async fn read_json<T: DeserializeOwned>(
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
        .map_err(|_| {
            error_response("Invalid or oversized request body", StatusCode::BAD_REQUEST)
        })?;
        serde_json::from_slice(&body)
            .map_err(|_| error_response("Invalid plugin check-in input", StatusCode::BAD_REQUEST))
    }

    /// Builds the server-side authority snapshot for one pre-enrollment
    /// account. Manifest capability tokens and the mapped provider account
    /// (id/generation/source-lock evidence) come only from local approved
    /// metadata and the sealed account store; browser input never grants them.
    fn account_authority(state: &AppState, account: &Account, now_ms: i64) -> AccountAuthority {
        let plugin_id = account.source_lock.id().to_owned();
        let plugin_version = account.source_lock.version().to_owned();
        let package_digest = account.source_lock.archive_sha256().to_owned();
        let store = state.alert_store.as_ref();
        let manifest_requires = checkin::manifest_requires_for(
            store,
            &state.data_dir,
            &plugin_id,
            &plugin_version,
            &package_digest,
        );
        let mapping = checkin::resolve_provider_account(
            store,
            &state.data_dir,
            &account.id,
            &plugin_id,
            &plugin_version,
            &package_digest,
            u64::try_from(now_ms).unwrap_or(0),
        );
        let (provider_account_id, tenant_id, account_generation, source_lock) = match mapping {
            Some(mapping) => (
                Some(mapping.provider_account_id),
                mapping.tenant_id,
                mapping.account_generation,
                mapping.source_lock,
            ),
            None => (None, String::new(), 0, None),
        };
        AccountAuthority {
            account_id: account.id.clone(),
            plugin_id,
            plugin_version,
            package_digest,
            account_revision: account.revision,
            account_generation,
            active: account.status == Status::PreEnrolled,
            provider_account_id,
            tenant_id,
            source_lock,
            manifest_requires,
        }
    }

    fn load_account(store: &FileStore, id: &str) -> Result<Account, (StatusCode, Json<Value>)> {
        let registry = Registry::new(store).map_err(|error| map_error(&error))?;
        registry.get(id).map_err(|error| map_error(&error))
    }

    fn ensure_revision(account: &Account, expected: u64) -> Result<(), (StatusCode, Json<Value>)> {
        if expected == 0 || expected != account.revision {
            return Err(error_response(
                "Plugin account revision changed",
                StatusCode::CONFLICT,
            ));
        }
        Ok(())
    }

    fn ensure_active(account: &Account) -> Result<(), (StatusCode, Json<Value>)> {
        if account.status != Status::PreEnrolled {
            return Err(error_response(
                "Plugin account is not active",
                StatusCode::CONFLICT,
            ));
        }
        Ok(())
    }

    fn map_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
        if let Some(refusal) = error.downcast_ref::<Refusal>() {
            return match refusal {
                Refusal::Input => {
                    error_response("Invalid plugin check-in input", StatusCode::BAD_REQUEST)
                }
                Refusal::NotFound => {
                    error_response("Plugin check-in record not found", StatusCode::NOT_FOUND)
                }
                Refusal::Conflict => error_response(
                    "Plugin account or check-in state changed",
                    StatusCode::CONFLICT,
                ),
                Refusal::Unsupported => error_response(
                    "This plugin does not support check-in",
                    StatusCode::CONFLICT,
                ),
                Refusal::Corrupt => error_response(
                    "Plugin check-in state is corrupt",
                    StatusCode::INTERNAL_SERVER_ERROR,
                ),
                Refusal::Storage => error_response(
                    "Plugin check-in storage is unavailable",
                    StatusCode::SERVICE_UNAVAILABLE,
                ),
            };
        }
        if let Some(refusal) = error.downcast_ref::<AccountRefusal>() {
            return match refusal {
                AccountRefusal::Input => {
                    error_response("Invalid plugin account input", StatusCode::BAD_REQUEST)
                }
                AccountRefusal::NotFound => {
                    error_response("Plugin account not found", StatusCode::NOT_FOUND)
                }
                AccountRefusal::Conflict => {
                    error_response("Plugin account state changed", StatusCode::CONFLICT)
                }
                AccountRefusal::Storage => unavailable(),
                _ => error_response(
                    "Could not access plugin account metadata",
                    StatusCode::INTERNAL_SERVER_ERROR,
                ),
            };
        }
        error_response(
            "Could not access plugin check-in state",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    }

    pub(super) async fn list(state: &AppState) -> Reply {
        let store = state.alert_store.clone();
        let registry = Registry::new(store.as_ref()).map_err(|error| map_error(&error))?;
        let accounts = registry.list().map_err(|error| map_error(&error))?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut views = Vec::with_capacity(accounts.len());
        for account in accounts {
            let authority = account_authority(state, &account, now_ms);
            let view = checkin::account_view(store.as_ref(), &authority)
                .map_err(|error| map_error(&error))?;
            views.push(view);
        }
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin",
            "customer_checkin_separate": true,
            "auto_checkin_default": false,
            "host_available": checkin::host().available(),
            "accounts": views,
        })))
    }

    pub(super) async fn detail(state: &AppState, id: &str) -> Reply {
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), id)?;
        let authority = account_authority(state, &account, chrono::Utc::now().timestamp_millis());
        let view =
            checkin::account_view(store.as_ref(), &authority).map_err(|error| map_error(&error))?;
        let events =
            checkin::history(store.as_ref(), &account.id, 50).map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({
            "account": view,
            "history": events,
        })))
    }

    pub(super) async fn history(state: &AppState, id: &str, limit: Option<u32>) -> Reply {
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), id)?;
        let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
        let events = checkin::history(store.as_ref(), &account.id, limit)
            .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({"history": events})))
    }

    pub(super) async fn run(state: AppState, id: String, request: Request, actor: String) -> Reply {
        let input: RunBody = read_json(request, 4 * 1024).await?;
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), &id)?;
        ensure_revision(&account, input.expected_account_revision)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let authority = account_authority(&state, &account, now_ms);
        let result = checkin::run_checkin(
            store,
            checkin::host(),
            authority,
            Trigger::Manual,
            Some(actor),
            now_ms,
        )
        .await
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!(result)))
    }

    pub(super) async fn schedule(
        state: AppState,
        id: String,
        request: Request,
        actor: String,
    ) -> Reply {
        let input: ScheduleBody = read_json(request, 4 * 1024).await?;
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), &id)?;
        ensure_revision(&account, input.expected_account_revision)?;
        ensure_active(&account)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let authority = account_authority(&state, &account, now_ms);
        let view = checkin::set_schedule(
            store.as_ref(),
            &authority,
            ScheduleInput {
                expected_plan_revision: input.expected_plan_revision,
                cron: input.cron,
                timezone: input.timezone,
                auto_enabled: input.auto_enabled,
            },
            Some(actor),
            now_ms,
        )
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({"account": view})))
    }

    pub(super) async fn capability(
        state: AppState,
        id: String,
        request: Request,
        actor: String,
    ) -> Reply {
        let input: CapabilityBody = read_json(request, 4 * 1024).await?;
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), &id)?;
        ensure_revision(&account, input.expected_account_revision)?;
        ensure_active(&account)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let authority = account_authority(&state, &account, now_ms);
        let view = checkin::set_capability(
            store.as_ref(),
            &authority,
            DeclaredCapability {
                checkin: input.declared_checkin,
                claims: input.declared_claims,
                tasks: input.declared_tasks.unwrap_or(false),
            },
            Some(actor),
            now_ms,
        )
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({"account": view})))
    }

    pub(super) async fn verify(
        state: AppState,
        id: String,
        request: Request,
        _actor: String,
    ) -> Reply {
        let input: VerifyBody = read_json(request, 4 * 1024).await?;
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), &id)?;
        ensure_revision(&account, input.expected_account_revision)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let authority = account_authority(&state, &account, now_ms);
        let result = checkin::verify_checkin(
            store,
            checkin::host(),
            authority,
            input.occurrence_day,
            now_ms,
        )
        .await
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!(result)))
    }
}
