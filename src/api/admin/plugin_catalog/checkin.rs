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

/// Keeps the admin gate ahead of body parsing and any job/store access. The
/// result is computed before this helper is called; errors short-circuit
/// without invoking the handler body.
async fn after_admin<F, Fut>(auth: Result<String, (StatusCode, Json<Value>)>, run: F) -> Reply
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Reply>,
{
    let actor = auth?;
    run(actor).await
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

// Authentication precedes body parsing and applies equally to read-only previews.
pub(crate) async fn batch_preview(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::batch_preview(&state, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn batch_run(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::batch_run(&state, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn batch_start(State(state): State<AppState>, request: Request) -> Reply {
    after_admin(
        authorized(&state, request.headers()).await,
        move |actor| async move {
            #[cfg(feature = "sqlite-kv")]
            {
                enabled::batch_start(&state, request, actor).await
            }
            #[cfg(not(feature = "sqlite-kv"))]
            {
                let _ = (state, request, actor);
                Err(unavailable())
            }
        },
    )
    .await
}

pub(crate) async fn batch_status(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::batch_status()
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn batch_status_by_id(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::batch_status_by_id(&id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn batch_stop(State(state): State<AppState>, request: Request) -> Reply {
    after_admin(
        authorized(&state, request.headers()).await,
        move |actor| async move {
            #[cfg(feature = "sqlite-kv")]
            {
                enabled::batch_stop(&state, request, actor).await
            }
            #[cfg(not(feature = "sqlite-kv"))]
            {
                let _ = (state, request, actor);
                Err(unavailable())
            }
        },
    )
    .await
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

#[cfg(feature = "sqlite-kv")]
#[path = "checkin_directory.rs"]
mod directory;

#[cfg(feature = "sqlite-kv")]
#[path = "checkin_plan_overview.rs"]
mod plan_overview;

#[cfg(feature = "sqlite-kv")]
#[path = "checkin_history.rs"]
mod history_page;

#[cfg(feature = "sqlite-kv")]
#[path = "checkin_activity_reference.rs"]
mod activity_reference;

pub(crate) async fn history_index(State(state): State<AppState>, request: Request) -> Reply {
    let _actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        history_page::page(&state, request).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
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

pub(crate) async fn calendar(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::calendar(&state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn activity_capability(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::activity_capability(&state, &id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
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

pub(crate) async fn platform_schedules(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::platform_schedules(&state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn schedule_plan_overview(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::schedule_plan_overview(&state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

pub(crate) async fn platform_schedule_create(
    State(state): State<AppState>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::platform_schedule_create(state, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn platform_schedule_update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::platform_schedule_update(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn platform_schedule_results(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::platform_schedule_results(&state, &id)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id);
        Err(unavailable())
    }
}

pub(crate) async fn platform_schedule_delete(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<DeleteQuery>,
    headers: HeaderMap,
) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::platform_schedule_delete(&state, &id, query.expected_revision)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, query);
        Err(unavailable())
    }
}

#[derive(serde::Deserialize)]
pub(crate) struct DeleteQuery {
    expected_revision: u64,
}

pub(crate) async fn settings(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::settings(&state)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Err(unavailable())
    }
}

pub(crate) async fn settings_update(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::settings_update(state, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn participation(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::participation(state, id, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, id, request, actor);
        Err(unavailable())
    }
}

pub(crate) async fn records_clear(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        enabled::records_clear(state, request, actor).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (state, request, actor);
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
    use crate::plugin_package::checkin_batch::{
        BatchJobManager, BatchReceipt, BatchRow, BatchStartError, BatchStep, BatchStepResult,
        BatchStopError, MANUAL_BATCH_BUDGET,
    };
    use crate::plugin_package::checkin_platform;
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

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct StopBody {
        id: String,
        expected_revision: u64,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct PlatformScheduleBody {
        plugin_id: String,
        cron: String,
        timezone: String,
        /// Auto check-in is administrator-enabled only and defaults to off.
        #[serde(default)]
        enabled: bool,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct PlatformScheduleUpdateBody {
        expected_revision: u64,
        cron: String,
        timezone: String,
        enabled: bool,
    }

    #[derive(serde::Deserialize)]
    #[serde(untagged, deny_unknown_fields)]
    enum SettingsBody {
        Master {
            auto_enabled: bool,
        },
        Makeup {
            makeup: crate::plugin_package::checkin_settings::MakeupInput,
        },
        Platform {
            plugin_id: String,
            inherit: bool,
            makeup: crate::plugin_package::checkin_settings::MakeupInput,
        },
    }

    #[test]
    fn checkin_settings_write_has_one_unambiguous_intent() {
        let makeup = serde_json::json!({"enabled":true,"time":"12:30","gap_minutes":10,"expected_revision":0,"confirm":true});
        assert!(matches!(
            serde_json::from_value::<SettingsBody>(
                serde_json::json!({"makeup":makeup,"plugin_id":"sample","inherit":false})
            ),
            Ok(SettingsBody::Platform { .. })
        ));
        assert!(serde_json::from_value::<SettingsBody>(
            serde_json::json!({"makeup":makeup,"plugin_id":null})
        )
        .is_err());
        assert!(
            serde_json::from_value::<SettingsBody>(serde_json::json!({"makeup":makeup})).is_ok()
        );
        assert!(serde_json::from_value::<SettingsBody>(
            serde_json::json!({"auto_enabled":true,"makeup":makeup})
        )
        .is_err());
        assert!(serde_json::from_value::<SettingsBody>(
            serde_json::json!({"auto_enabled":"false"})
        )
        .is_err());
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ParticipationBody {
        expected_account_revision: u64,
        enabled: bool,
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ClearBody {
        confirm: bool,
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
        let mapping = checkin::resolve_provider_account(
            state.alert_store.as_ref(),
            &state.data_dir,
            &account.id,
            account.source_lock.id(),
            account.source_lock.version(),
            account.source_lock.archive_sha256(),
            u64::try_from(now_ms).unwrap_or(0),
        );
        authority_with_mapping(state, account, mapping)
    }

    pub(super) fn authority_with_mapping(
        state: &AppState,
        account: &Account,
        mapping: Option<checkin::ProviderAccountMapping>,
    ) -> AccountAuthority {
        let plugin_id = account.source_lock.id().to_owned();
        let plugin_version = account.source_lock.version().to_owned();
        let package_digest = account.source_lock.archive_sha256().to_owned();
        let manifest_requires = checkin::manifest_requires_for(
            state.alert_store.as_ref(),
            &state.data_dir,
            &plugin_id,
            &plugin_version,
            &package_digest,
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
        let mut profiles = Vec::new();
        let (registry_accounts, mut mappings) = directory::snapshot_with_profiles(
            store.as_ref(),
            &state.data_dir,
            &accounts,
            u64::try_from(now_ms).unwrap_or(0),
            Some(&mut profiles),
        )
        .map_err(|error| map_error(&error))?;
        let mut views = Vec::with_capacity(accounts.len());
        for account in accounts {
            let mapping = mappings.remove(&account.id);
            let authority = authority_with_mapping(state, &account, mapping);
            let view = checkin::account_view_at(store.as_ref(), &authority, now_ms)
                .map_err(|error| map_error(&error))?;
            views.push(view);
        }
        let settings = crate::plugin_package::checkin_settings::get(state.alert_store.as_ref())
            .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin",
            "customer_checkin_separate": true,
            "auto_checkin_default": false,
            "host_available": checkin::host().available(),
            "settings": settings,
            "accounts": views,
            "registry_accounts": registry_accounts,
            "account_profiles": profiles,
        })))
    }

    const MAX_BATCH: usize = 16;
    const PER_BATCH: usize = 4;
    // This API is refused unless the server uses the local single-instance registry.
    // Separate simultaneous HTTP calls must not multiply in-flight provider work.
    static BATCH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    // One async manual batch job at a time (in-process, local single-instance mode).
    static BATCH_JOBS: BatchJobManager = BatchJobManager::new();

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Batch {
        accounts: Vec<Selection>,
    }

    #[derive(serde::Deserialize, Debug)]
    #[serde(deny_unknown_fields)]
    struct Selection {
        account_id: String,
        excluded: bool,
        fence: Option<checkin::ManualFence>,
    }

    fn bad_batch() -> (StatusCode, Json<Value>) {
        error_response("Invalid plugin check-in batch", StatusCode::BAD_REQUEST)
    }

    async fn selection(
        request: Request,
        run: bool,
    ) -> Result<Vec<Selection>, (StatusCode, Json<Value>)> {
        let batch: Batch = read_json(request, 16 * 1024).await?;
        if batch.accounts.is_empty() || batch.accounts.len() > MAX_BATCH {
            return Err(bad_batch());
        }
        let mut seen = std::collections::HashSet::new();
        for row in &batch.accounts {
            if !uuid::Uuid::parse_str(&row.account_id)
                .is_ok_and(|u| u.to_string() == row.account_id)
                || !seen.insert(&row.account_id)
                || (row.fence.is_some() != (run && !row.excluded))
            {
                return Err(bad_batch());
            }
        }
        Ok(batch.accounts)
    }

    pub(super) async fn batch_preview(state: &AppState, request: Request) -> Reply {
        let rows = selection(request, false).await?;
        let store = state.alert_store.as_ref();
        let now = chrono::Utc::now().timestamp_millis();
        let mut results = Vec::with_capacity(rows.len());
        for row in rows {
            let (outcome, fence) = if row.excluded {
                ("excluded", None)
            } else {
                match load_account(store, &row.account_id) {
                    Ok(account) => checkin::manual_preview(
                        store,
                        &account_authority(state, &account, now),
                        now,
                    )
                    .map_err(|error| map_error(&error))?,
                    Err((StatusCode::NOT_FOUND, _)) => ("account_not_found", None),
                    Err(error) => return Err(error),
                }
            };
            results.push(serde_json::json!({"account_id": row.account_id, "outcome": outcome, "fence": fence}));
        }
        Ok(no_store(
            serde_json::json!({"mode": "manual_preview", "as_of_utc_ms": now, "results": results}),
        ))
    }

    pub(super) async fn batch_run(state: &AppState, request: Request, actor: String) -> Reply {
        use futures::{stream, StreamExt};
        let rows = selection(request, true).await?;
        let store = &state.alert_store;
        let batch_state = state.clone();
        let mut results = stream::iter(rows.into_iter().enumerate())
            .map(|(i, row)| {
                let actor = actor.clone();
                let batch_state = batch_state.clone();
                async move {
                    let id = row.account_id;
                    let (output, manual_id) = match row.fence {
                        None => (
                            serde_json::json!({"account_id": id, "outcome": "excluded"}),
                            None,
                        ),
                        Some(fence) => {
                            let Ok(_permit) = BATCH_SLOTS.try_acquire() else {
                                return (
                                    i,
                                    serde_json::json!({"account_id": id, "outcome": "busy"}),
                                    None,
                                );
                            };
                            match load_account(store.as_ref(), &id) {
                                Ok(account) => match checkin::run_reviewed_manual(
                                    store.clone(),
                                    account_authority(
                                        &batch_state,
                                        &account,
                                        chrono::Utc::now().timestamp_millis(),
                                    ),
                                    actor,
                                    fence,
                                )
                                .await
                                {
                                    Ok(result) => {
                                        // Captcha (and other manual states) are
                                        // reported as manual ids, never success.
                                        let manual_id =
                                            if checkin::run_result_requires_manual_review(&result)
                                            {
                                                Some(id.clone())
                                            } else {
                                                None
                                            };
                                        (serde_json::json!(result), manual_id)
                                    }
                                    Err(err) => (
                                        serde_json::json!({"account_id": id, "outcome": if matches!(err.downcast_ref::<Refusal>(), Some(Refusal::Conflict)) { "stale_preview" } else { "unconfirmed" }}),
                                        None,
                                    ),
                                },
                                Err((StatusCode::NOT_FOUND, _)) => (
                                    serde_json::json!({"account_id": id, "outcome": "account_not_found"}),
                                    None,
                                ),
                                Err(_) => (
                                    serde_json::json!({"account_id": id, "outcome": "storage_unavailable"}),
                                    None,
                                ),
                            }
                        }
                    };
                    (i, output, manual_id)
                }
            })
            .buffer_unordered(PER_BATCH)
            .collect::<Vec<_>>()
            .await;
        results.sort_by_key(|(index, _, _)| *index);
        let manual_account_ids: Vec<String> = results
            .iter()
            .filter_map(|(_, _, manual_id)| manual_id.clone())
            .collect();
        let results: Vec<_> = results.into_iter().map(|(_, value, _)| value).collect();
        Ok(no_store(serde_json::json!({
            "mode": "manual_run",
            "results": results,
            "manual_account_ids": manual_account_ids,
        })))
    }

    fn receipt_reply(receipt: Option<BatchReceipt>) -> Reply {
        Ok(no_store(serde_json::json!({"receipt": receipt})))
    }

    fn batch_rows(rows: Vec<Selection>) -> Result<Vec<BatchRow>, (StatusCode, Json<Value>)> {
        rows.into_iter()
            .map(|row| match (row.excluded, row.fence) {
                (true, _) => Ok(BatchRow::Excluded),
                (false, Some(fence)) => Ok(BatchRow::Dispatch {
                    account_id: row.account_id,
                    fence,
                }),
                (false, None) => Err(bad_batch()),
            })
            .collect()
    }

    /// Maps one async batch dispatch result to the receipt step flags. Captcha
    /// and other manual outcomes set `manual` (entering `manualAccountIds`) and
    /// never report success; a stale preview stays a non-manual conflict.
    fn batch_step_result(result: anyhow::Result<checkin::RunResult>) -> BatchStepResult {
        match result {
            Ok(result) => BatchStepResult {
                success: result.checked_in,
                manual: checkin::run_result_requires_manual_review(&result),
            },
            Err(error) => {
                let outcome = if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::Conflict))
                {
                    "stale_preview"
                } else {
                    "unconfirmed"
                };
                BatchStepResult {
                    success: false,
                    manual: checkin::outcome_requires_manual_review(outcome, None),
                }
            }
        }
    }

    pub(super) async fn batch_start(state: &AppState, request: Request, actor: String) -> Reply {
        let rows = selection(request, true).await?;
        let rows = batch_rows(rows)?;
        let step_state = state.clone();
        let step_actor = actor;
        let step: BatchStep = Box::new(move |account_id, fence| {
            let state = step_state.clone();
            let actor = step_actor.clone();
            Box::pin(async move {
                let Ok(_permit) = BATCH_SLOTS.try_acquire() else {
                    return BatchStepResult {
                        success: false,
                        manual: false,
                    };
                };
                let store = state.alert_store.clone();
                match load_account(store.as_ref(), &account_id) {
                    Ok(account) => {
                        let result = checkin::run_reviewed_manual(
                            store,
                            account_authority(
                                &state,
                                &account,
                                chrono::Utc::now().timestamp_millis(),
                            ),
                            actor,
                            fence,
                        )
                        .await;
                        batch_step_result(result)
                    }
                    Err(_) => BatchStepResult {
                        success: false,
                        manual: false,
                    },
                }
            })
        });
        match BATCH_JOBS.start(rows, MANUAL_BATCH_BUDGET, PER_BATCH, step) {
            Ok(receipt) => receipt_reply(Some(receipt)),
            Err(BatchStartError::Busy) => Err(error_response(
                "A plugin check-in batch job is already running",
                StatusCode::CONFLICT,
            )),
        }
    }

    pub(super) fn batch_status() -> Reply {
        receipt_reply(BATCH_JOBS.status())
    }

    pub(super) fn batch_status_by_id(id: &str) -> Reply {
        match BATCH_JOBS.status_by_id(id) {
            Some(receipt) => receipt_reply(Some(receipt)),
            None => Err(error_response(
                "Plugin check-in batch job not found",
                StatusCode::NOT_FOUND,
            )),
        }
    }

    pub(super) async fn batch_stop(_state: &AppState, request: Request, _actor: String) -> Reply {
        let input: StopBody = read_json(request, 4 * 1024).await?;
        if input.id.is_empty() {
            return Err(error_response(
                "Invalid plugin check-in input",
                StatusCode::BAD_REQUEST,
            ));
        }
        match BATCH_JOBS.stop(&input.id, input.expected_revision) {
            Ok(receipt) => receipt_reply(Some(receipt)),
            Err(BatchStopError::NotFound) => Err(error_response(
                "Plugin check-in batch job not found",
                StatusCode::NOT_FOUND,
            )),
            Err(BatchStopError::Conflict) => Err(error_response(
                "Plugin check-in batch job state changed",
                StatusCode::CONFLICT,
            )),
        }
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

    pub(super) async fn calendar(
        state: &AppState,
        id: String,
        request: Request,
        actor: String,
    ) -> Reply {
        use crate::plugin_package::checkin::calendar_window as calendar;
        let store = state.alert_store.as_ref();
        let account = load_account(store, &id)?;
        let auth = account_authority(state, &account, chrono::Utc::now().timestamp_millis());
        let cal = if request.method() == axum::http::Method::GET {
            calendar::current(store, &auth).map_err(|err| map_error(&err))?
        } else {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Input {
                expected_account_revision: u64,
                expected_plan_revision: u64,
                enabled: bool,
                timezone: String,
                window: calendar::Window,
            }
            let input: Input = read_json(request, 4 * 1024).await?;
            ensure_revision(&account, input.expected_account_revision)?;
            Some(
                calendar::set(
                    store,
                    &auth,
                    input.expected_plan_revision,
                    &input.timezone,
                    input.window,
                    input.enabled,
                    actor,
                )
                .map_err(|err| map_error(&err))?,
            )
        };
        let status = match &cal {
            None => "no_current_window",
            Some(c) if !c.enabled => "disabled",
            Some(c)
                if c.next.as_ref().is_some_and(|slot| {
                    slot.at_utc_ms.saturating_add(60_000) <= chrono::Utc::now().timestamp_millis()
                }) =>
            {
                "past_slot_awaiting_rollover"
            }
            Some(_) => "planned",
        };
        Ok(no_store(
            serde_json::json!({"mode":"fixed_local_calendar_window", "status":status, "calendar":cal,
            "rolling_windows_supported":false, "catch_up":false}),
        ))
    }

    pub(super) fn activity_capability(state: &AppState, id: &str) -> Reply {
        let account = load_account(state.alert_store.as_ref(), id)?;
        let authority = account_authority(state, &account, chrono::Utc::now().timestamp_millis());
        let reference = activity_reference::find(
            &authority.plugin_id,
            &authority.plugin_version,
            &authority.package_digest,
        );
        let daily = checkin::daily_operations_view(
            state.alert_store.as_ref(),
            &authority,
            chrono::Utc::now().timestamp_millis(),
        )
        .map_err(|err| map_error(&err))?;
        // Neither an account declaration nor a known package opens a reward
        // execution path. A generic claims bit cannot identify any reward.
        Ok(no_store(serde_json::json!({
            "mode": "read_only_provider_activity_reference",
            "account_id": authority.account_id,
            "account_active": authority.active,
            "plugin_id": authority.plugin_id,
            "plugin_version": authority.plugin_version,
            "archive_sha256": authority.package_digest,
            "evidence": if reference.is_some() { "pinned_publisher_reference" } else { "unreviewed_release" },
            "reference": reference,
            "runtime_verified": false,
            "manual_reward_claim_supported": false,
            "scheduled_reward_claim_supported": false,
            "actions": {
                "daily": daily,
                "independent_activity": {
                    "reference_evidence": if reference.is_some() { "reference_only" } else { "not_observed" },
                    "execution": "not_implemented",
                },
                "reward_claim": {
                    "manual": "not_implemented",
                    "schedule": "not_implemented",
                },
            },
            "customer_checkin_separate": true,
        })))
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

    fn refusal_code(error: &anyhow::Error) -> &'static str {
        match error.downcast_ref::<Refusal>() {
            Some(Refusal::Input) => "invalid_input",
            Some(Refusal::NotFound) => "not_found",
            Some(Refusal::Conflict) => "conflict",
            Some(Refusal::Unsupported) => "unsupported",
            Some(Refusal::Corrupt) => "corrupt",
            Some(Refusal::Storage) => "storage",
            None => "unknown",
        }
    }

    /// Fans one platform plan out to every account of its plugin through the
    /// existing per-account guarded `set_schedule` path. Account-level
    /// capability / activity / calendar-window / plan-revision checks stay in
    /// force, and per-account refusals are reported as partial results.
    fn apply_platform_plan(
        state: &AppState,
        accounts: Vec<Account>,
        schedule: &checkin_platform::PlatformSchedule,
        actor: &str,
        now_ms: i64,
    ) -> Vec<Value> {
        let store = state.alert_store.as_ref();
        let plugin_id = schedule.plugin_id.as_str();
        let mut results = Vec::new();
        for account in accounts {
            let authority = account_authority(state, &account, now_ms);
            if authority.plugin_id != plugin_id {
                continue;
            }
            let account_id = authority.account_id.clone();
            let current = match checkin::account_view(store, &authority) {
                Ok(view) => view,
                Err(error) => {
                    results.push(serde_json::json!({
                        "account_id": account_id,
                        "plugin_id": plugin_id,
                        "ok": false,
                        "outcome": refusal_code(&error),
                    }));
                    continue;
                }
            };
            match checkin::set_schedule(
                store,
                &authority,
                ScheduleInput {
                    expected_plan_revision: current.plan.revision,
                    cron: schedule.cron.clone(),
                    timezone: schedule.timezone.clone(),
                    auto_enabled: schedule.enabled,
                },
                Some(actor.to_owned()),
                now_ms,
            ) {
                Ok(view) => {
                    let auto_enabled = view.plan.auto_enabled;
                    results.push(serde_json::json!({
                        "account_id": account_id,
                        "plugin_id": plugin_id,
                        "ok": true,
                        "outcome": if auto_enabled { "enabled" } else { "disabled" },
                        "plan": view.plan,
                    }));
                }
                Err(error) => results.push(serde_json::json!({
                    "account_id": account_id,
                    "plugin_id": plugin_id,
                    "ok": false,
                    "outcome": refusal_code(&error),
                })),
            }
        }
        results
    }

    /// Derived result summary for one plugin's accounts (never fabricated).
    fn platform_summary(state: &AppState, plugin_id: &str, now_ms: i64) -> anyhow::Result<Value> {
        let store = state.alert_store.as_ref();
        let mut total = 0usize;
        let mut enabled = 0usize;
        let mut done = 0usize;
        let mut failed = 0usize;
        let mut manual = 0usize;
        let mut pending = 0usize;
        // Participation-off accounts are counted in `total` but excluded from
        // the enabled bucket, mirroring the daily snapshot's eligibility rule.
        let mut latest_ms: Option<i64> = None;
        let mut unknown = 0usize;
        let mut ineligible = 0usize;
        let registry = Registry::new(store)?;
        for account in registry.list()? {
            if account.source_lock.id() != plugin_id {
                continue;
            }
            let authority = account_authority(state, &account, now_ms);
            let view = checkin::account_view_at(store, &authority, now_ms)?;
            total += 1;
            if view.plan.auto_enabled && view.checkin_enabled {
                enabled += 1;
            }
            if let Some(latest) = &view.latest {
                let at = latest.finished_utc_ms.unwrap_or(latest.claimed_utc_ms);
                latest_ms = Some(latest_ms.map_or(at, |prior| prior.max(at)));
            }
            if !view.account_active || view.capability.state != "supported" {
                ineligible += 1;
                continue;
            }
            let Some(today) = view.today else {
                unknown += 1;
                continue;
            };
            match today.occurrence {
                None => pending += 1,
                Some(o) => match o.status {
                    checkin::OccStatus::Rejected => failed += 1,
                    checkin::OccStatus::Captcha => manual += 1,
                    checkin::OccStatus::Confirmed => done += 1,
                    _ if o
                        .verification
                        .is_some_and(|v| v.outcome == checkin::VerificationOutcome::CheckedIn) =>
                    {
                        done += 1
                    }
                    _ => manual += 1,
                },
            }
        }
        Ok(serde_json::json!({
            "accounts_total": total,
            "accounts_enabled": enabled,
            "done_today": done,
            "failed_today": failed,
            "manual_today": manual,
            "pending_today": pending,
            "unknown_today": unknown,
            "ineligible_today": ineligible,
            "last_activity_utc_ms": latest_ms,
        }))
    }

    fn schedule_row(
        state: &AppState,
        schedule: &checkin_platform::PlatformSchedule,
        now_ms: i64,
    ) -> Value {
        let mut row = serde_json::to_value(schedule).unwrap_or(Value::Null);
        if let Some(object) = row.as_object_mut() {
            object.insert(
                "summary".to_owned(),
                platform_summary(state, &schedule.plugin_id, now_ms).unwrap_or(Value::Null),
            );
        }
        row
    }

    pub(super) fn platform_schedules(state: &AppState) -> Reply {
        let store = state.alert_store.as_ref();
        let now_ms = chrono::Utc::now().timestamp_millis();
        let schedules = checkin_platform::list(store).map_err(|error| map_error(&error))?;
        let rows: Vec<Value> = schedules
            .iter()
            .map(|schedule| schedule_row(state, schedule, now_ms))
            .collect();
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin_platform_schedules",
            "customer_checkin_separate": true,
            "schedules": rows,
        })))
    }

    pub(super) async fn platform_schedule_create(
        state: AppState,
        request: Request,
        actor: String,
    ) -> Reply {
        let input: PlatformScheduleBody = read_json(request, 4 * 1024).await?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        // Resolve the fan-out targets before persisting intent: a registry
        // failure must not commit a plan and report an empty successful apply.
        let accounts = Registry::new(state.alert_store.as_ref())
            .and_then(|registry| registry.list())
            .map_err(|error| map_error(&error))?;
        let schedule = checkin_platform::create(
            state.alert_store.as_ref(),
            &input.plugin_id,
            &input.cron,
            &input.timezone,
            input.enabled,
            now_ms,
        )
        .map_err(|error| map_error(&error))?;
        let results = apply_platform_plan(&state, accounts, &schedule, &actor, now_ms);
        Ok(no_store(serde_json::json!({
            "schedule": schedule_row(&state, &schedule, now_ms),
            "results": results,
        })))
    }

    pub(super) async fn platform_schedule_update(
        state: AppState,
        plugin_id: String,
        request: Request,
        actor: String,
    ) -> Reply {
        let input: PlatformScheduleUpdateBody = read_json(request, 4 * 1024).await?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        // Resolve the fan-out targets before persisting intent: a registry
        // failure must not commit a plan and report an empty successful apply.
        let accounts = Registry::new(state.alert_store.as_ref())
            .and_then(|registry| registry.list())
            .map_err(|error| map_error(&error))?;
        let schedule = checkin_platform::update(
            state.alert_store.as_ref(),
            &plugin_id,
            input.expected_revision,
            &input.cron,
            &input.timezone,
            input.enabled,
            now_ms,
        )
        .map_err(|error| map_error(&error))?;
        let results = apply_platform_plan(&state, accounts, &schedule, &actor, now_ms);
        Ok(no_store(serde_json::json!({
            "schedule": schedule_row(&state, &schedule, now_ms),
            "results": results,
        })))
    }

    // There is no record of which platform revision wrote an account plan.
    // Equality is configuration evidence only, never ownership or eligibility.
    pub(super) fn coverage_state(
        schedule: &checkin_platform::PlatformSchedule,
        plan: Option<&checkin::PlanView>,
        active_window: bool,
    ) -> &'static str {
        match plan {
            None => "unknown",
            Some(_) if active_window => "calendar_window",
            Some(p) if !p.exists => "not_configured",
            Some(p)
                if p.cron == schedule.cron
                    && p.timezone == schedule.timezone
                    && p.auto_enabled == schedule.enabled =>
            {
                "matches"
            }
            Some(_) => "differs",
        }
    }

    pub(super) fn schedule_plan_overview(state: &AppState) -> Reply {
        plan_overview::load(state)
            .map(no_store)
            .map_err(|error| map_error(&error))
    }

    pub(super) fn platform_schedule_results(state: &AppState, plugin_id: &str) -> Reply {
        let store = state.alert_store.as_ref();
        let schedule = checkin_platform::get(store, plugin_id)
            .map_err(|error| map_error(&error))?
            .ok_or_else(|| map_error(&anyhow::Error::new(Refusal::NotFound)))?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let accounts = Registry::new(store)
            .map_err(|error| map_error(&error))?
            .list()
            .map_err(|error| map_error(&error))?;
        let (registry_accounts, mut mappings) = directory::snapshot(
            store,
            &state.data_dir,
            &accounts,
            u64::try_from(now_ms).unwrap_or(0),
        )
        .map_err(|error| map_error(&error))?;
        let mut linked = std::collections::BTreeMap::new();
        let mut coverage = Vec::new();
        for row in registry_accounts {
            if row.plugin_id != schedule.plugin_id {
                continue;
            }
            if let Some(id) = row.checkin_account_id.clone() {
                linked.insert(id, row);
            } else {
                coverage.push(serde_json::json!({
                    "account_id": null,
                    "state": if row.binding_state == "unlinked" { "not_linked" } else { "binding_mismatch" },
                    "saved_plan": null,
                    "registry_account": row,
                }));
            }
        }
        let mut results = Vec::new();
        for account in accounts {
            if account.source_lock.id() != schedule.plugin_id {
                continue;
            }
            let authority = authority_with_mapping(state, &account, mappings.remove(&account.id));
            let (view, saved) = checkin::account_view_with_saved_plan_at(store, &authority, now_ms)
                .map_err(|error| map_error(&error))?;
            let saved = saved.as_ref();
            coverage.push(serde_json::json!({
                "account_id": account.id,
                "registry_account": linked.remove(&account.id),
                "state": coverage_state(&schedule, saved, view.calendar_window.as_ref().is_some_and(|w| w.enabled)),
                "saved_plan": saved.filter(|p| p.exists),
            }));
            let latest = view
                .latest
                .as_ref()
                .and_then(|occurrence| serde_json::to_value(occurrence).ok());
            results.push(serde_json::json!({
                "account_id": authority.account_id,
                "plugin_id": authority.plugin_id,
                "account_active": view.account_active,
                "plan": view.plan,
                "latest": latest,
                "history_count": view.history_count,
            }));
        }
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin_platform_schedule_results",
            "customer_checkin_separate": true,
            "schedule": schedule,
            "coverage": coverage,
            "results": results,
        })))
    }

    /// Delete a platform plan. Every account of the plugin that the plan had
    /// enabled is disabled first, so removing the plan never leaves orphaned
    /// auto plans that the worker would keep firing without a platform owner.
    pub(super) fn platform_schedule_delete(
        state: &AppState,
        plugin_id: &str,
        expected_revision: u64,
    ) -> Reply {
        (|| -> anyhow::Result<Reply> {
            anyhow::ensure!(expected_revision >= 1, Refusal::Input);
            let store = state.alert_store.as_ref();
            let schedule = checkin_platform::get(store, plugin_id)?
                .ok_or_else(|| anyhow::Error::new(Refusal::NotFound))?;
            let now_ms = chrono::Utc::now().timestamp_millis();
            let accounts = Registry::new(store)?.list()?;
            let mut disabled = Vec::new();
            for account in accounts {
                let authority = account_authority(state, &account, now_ms);
                if authority.plugin_id != schedule.plugin_id {
                    continue;
                }
                let Ok(view) = checkin::account_view(store, &authority) else {
                    continue;
                };
                if !view.plan.auto_enabled {
                    continue;
                }
                if checkin::set_schedule(
                    store,
                    &authority,
                    ScheduleInput {
                        expected_plan_revision: view.plan.revision,
                        cron: view.plan.cron.clone(),
                        timezone: view.plan.timezone.clone(),
                        auto_enabled: false,
                    },
                    None,
                    now_ms,
                )
                .is_ok()
                {
                    disabled.push(authority.account_id.clone());
                }
            }
            checkin_platform::delete(store, plugin_id, expected_revision)?;
            Ok(Ok(no_store(serde_json::json!({
                "mode": "admin_upstream_checkin_platform_schedule_delete",
                "customer_checkin_separate": true,
                "plugin_id": plugin_id,
                "disabled_account_ids": disabled,
            }))))
        })()
        .unwrap_or_else(|error| Err(map_error(&error)))
    }

    pub(super) fn settings(state: &AppState) -> Reply {
        let settings = crate::plugin_package::checkin_settings::get(state.alert_store.as_ref())
            .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin_settings",
            "customer_checkin_separate": true,
            "settings": settings,
        })))
    }

    pub(super) async fn settings_update(
        state: AppState,
        request: Request,
        _actor: String,
    ) -> Reply {
        let input: SettingsBody = read_json(request, 4 * 1024).await?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        use crate::plugin_package::checkin_settings;
        let store = state.alert_store.as_ref();
        let settings = match input {
            SettingsBody::Master { auto_enabled } => {
                checkin_settings::set_auto(store, auto_enabled, now_ms)
            }
            SettingsBody::Makeup { makeup } => checkin_settings::set_makeup(store, makeup, now_ms),
            SettingsBody::Platform {
                plugin_id,
                inherit,
                makeup,
            } => checkin_settings::set_platform_makeup(store, plugin_id, inherit, makeup, now_ms),
        }
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin_settings",
            "customer_checkin_separate": true,
            "settings": settings,
        })))
    }

    pub(super) async fn participation(
        state: AppState,
        id: String,
        request: Request,
        actor: String,
    ) -> Reply {
        let input: ParticipationBody = read_json(request, 4 * 1024).await?;
        let store = state.alert_store.clone();
        let account = load_account(store.as_ref(), &id)?;
        ensure_revision(&account, input.expected_account_revision)?;
        let now_ms = chrono::Utc::now().timestamp_millis();
        let authority = account_authority(&state, &account, now_ms);
        let view = checkin::set_participation(
            store.as_ref(),
            &authority,
            input.enabled,
            Some(actor),
            now_ms,
        )
        .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({"account": view})))
    }

    /// Delete all retained check-in history. Occurrences and plans are kept.
    /// Requires an explicit JSON body `{"confirm": true}` so a stray call can
    /// never wipe the ledger.
    pub(super) async fn records_clear(state: AppState, request: Request, _actor: String) -> Reply {
        let input: ClearBody = read_json(request, 4 * 1024).await?;
        if !input.confirm {
            return Err(error_response(
                "Check-in record clear requires confirmation",
                StatusCode::BAD_REQUEST,
            ));
        }
        let cleared = checkin::clear_history(state.alert_store.as_ref())
            .map_err(|error| map_error(&error))?;
        Ok(no_store(serde_json::json!({
            "mode": "admin_upstream_checkin_records_clear",
            "customer_checkin_separate": true,
            "cleared_accounts": cleared,
        })))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::plugin_package::checkin_batch::BatchPhase;

        #[test]
        fn empty_status_is_null_and_receipt_matches_frontend_contract() {
            let (headers, Json(body)) = receipt_reply(None).unwrap();
            assert_eq!(headers[0].1, super::super::NO_STORE);
            assert_eq!(body["success"], true);
            assert!(body["data"]["receipt"].is_null());

            let receipt = BatchReceipt {
                id: "batch-a".to_owned(),
                revision: 2,
                phase: BatchPhase::Running,
                settled: false,
                total: 3,
                done: 1,
                failed: 1,
                remaining_seconds: 45,
                manual_account_ids: vec!["a/b".to_owned()],
            };
            let (_, Json(body)) = receipt_reply(Some(receipt)).unwrap();
            assert_eq!(
                body["data"]["receipt"],
                serde_json::json!({
                    "id": "batch-a",
                    "revision": 2,
                    "phase": "running",
                    "settled": false,
                    "total": 3,
                    "done": 1,
                    "failed": 1,
                    "remainingSeconds": 45,
                    "manualAccountIds": ["a/b"]
                })
            );
        }

        #[tokio::test]
        async fn admin_gate_rejects_before_body_or_job_handling() {
            use std::sync::atomic::{AtomicBool, Ordering};
            let touched = std::sync::Arc::new(AtomicBool::new(false));
            let flag = touched.clone();
            let result = super::super::after_admin(
                Err(super::super::error_response(
                    "Not authenticated",
                    StatusCode::UNAUTHORIZED,
                )),
                move |_actor| async move {
                    flag.store(true, Ordering::SeqCst);
                    Err(super::super::error_response(
                        "unexpected",
                        StatusCode::BAD_REQUEST,
                    ))
                },
            )
            .await;
            let (status, Json(body)) = result.unwrap_err();
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(body["success"], false);
            assert!(!touched.load(Ordering::SeqCst));
        }

        #[tokio::test]
        async fn selection_requires_nonempty_unique_accounts_and_fences() {
            let request = |body: &str| {
                Request::builder()
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body.to_owned()))
                    .unwrap()
            };
            let (status, _) = selection(request(r#"{"accounts":[]}"#), true)
                .await
                .unwrap_err();
            assert_eq!(status, StatusCode::BAD_REQUEST);
            let (status, _) = selection(
                request(r#"{"accounts":[{"account_id":"00000000-0000-0000-0000-000000000001","excluded":false}]}"#),
                true,
            )
            .await
            .unwrap_err();
            assert_eq!(status, StatusCode::BAD_REQUEST);
            let fence = r#"{"account_id":"00000000-0000-0000-0000-000000000001","account_revision":1,"account_generation":1,"authority_revision":1,"plan_revision":0,"package_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","occurrence_day":"2026-01-01"}"#;
            let duplicate = format!(
                r#"{{"accounts":[{{"account_id":"00000000-0000-0000-0000-000000000001","excluded":false,"fence":{fence}}},{{"account_id":"00000000-0000-0000-0000-000000000001","excluded":false,"fence":{fence}}}]}}"#
            );
            let (status, _) = selection(request(&duplicate), true).await.unwrap_err();
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }

        #[test]
        fn coverage_compares_only_persisted_cron_intent_not_independent_revision_numbers() {
            let schedule = checkin_platform::PlatformSchedule {
                schema: 1,
                plugin_id: "demo".into(),
                cron: "0 8 * * *".into(),
                timezone: "Asia/Shanghai".into(),
                enabled: false,
                revision: 12,
                created_utc_ms: 1,
                updated_utc_ms: 10,
            };
            let mut plan = checkin::PlanView {
                cron: schedule.cron.clone(),
                timezone: schedule.timezone.clone(),
                auto_enabled: false,
                revision: 3,
                exists: true,
                updated_utc_ms: Some(5),
            };
            assert_eq!(coverage_state(&schedule, None, false), "unknown");
            assert_eq!(coverage_state(&schedule, Some(&plan), false), "matches");
            assert_eq!(
                coverage_state(&schedule, Some(&plan), true),
                "calendar_window"
            );
            plan.exists = false;
            assert_eq!(
                coverage_state(&schedule, Some(&plan), false),
                "not_configured"
            );
            plan.exists = true;
            plan.auto_enabled = true;
            assert_eq!(coverage_state(&schedule, Some(&plan), false), "differs");
            plan.auto_enabled = false;
            plan.timezone = "UTC".into();
            assert_eq!(coverage_state(&schedule, Some(&plan), false), "differs");
            plan.timezone = schedule.timezone.clone();
            plan.cron = "0 9 * * *".into();
            assert_eq!(coverage_state(&schedule, Some(&plan), false), "differs");
        }

        fn captcha_run_result() -> checkin::RunResult {
            checkin::RunResult {
                account_id: "00000000-0000-0000-0000-000000000001".to_owned(),
                outcome: "captcha",
                checked_in: false,
                reason: Some("captcha_required"),
                capability: checkin::CapabilityView {
                    state: "supported",
                    reason: "provider_declares_checkin",
                    method: Some("checkin.claim"),
                    declared: None,
                    claims: false,
                    tasks: false,
                    status_query: false,
                },
                plan: checkin::PlanView {
                    cron: "0 8 * * *".to_owned(),
                    timezone: "Asia/Shanghai".to_owned(),
                    auto_enabled: false,
                    revision: 0,
                    exists: false,
                    updated_utc_ms: None,
                },
                occurrence: None,
            }
        }

        #[test]
        fn captcha_batch_step_is_manual_and_never_success() {
            let captcha = batch_step_result(Ok(captcha_run_result()));
            assert!(!captcha.success);
            assert!(captcha.manual, "captcha must enter manualAccountIds");
            // Stale preview remains a non-manual conflict; unknown errors stay manual.
            let stale = batch_step_result(Err(anyhow::Error::new(Refusal::Conflict)));
            assert_eq!(
                stale,
                BatchStepResult {
                    success: false,
                    manual: false
                }
            );
            let unconfirmed = batch_step_result(Err(anyhow::anyhow!("worker lost")));
            assert_eq!(
                unconfirmed,
                BatchStepResult {
                    success: false,
                    manual: true
                }
            );
        }
    }
}
