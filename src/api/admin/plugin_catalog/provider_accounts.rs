//! Admin-only provider account lifecycle bound to plugin supply channels.
//! Credentials and login context stay server-side; responses never include them.
use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
#[cfg(feature = "sqlite-kv")]
use serde::Deserialize;
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
#[cfg(feature = "sqlite-kv")]
use crate::channel::ChannelType;
#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::provider_accounts::{
    self, ActionInput, BatchAction, FlowError, FlowOptions, ImportSource, LabelInput, LoginAction,
    LoginFlowResult, LoginStartOptions, ProviderAccounts, StepInput, FLOW_DRIVER_TIMEOUT,
};

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevisionRequest {
    expected_revision: u64,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateRequest {
    expected_revision: u64,
    /// `null` (or a blank trimmed value) clears the admin display label.
    #[serde(default)]
    label: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReorderRequest {
    queue: Vec<String>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchRequest {
    action: BatchAction,
    items: Vec<BatchItemRequest>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchItemRequest {
    id: String,
    expected_revision: u64,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginRequest {
    expected_revision: u64,
    #[serde(default)]
    method_index: Option<u64>,
    #[serde(default)]
    inputs: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    locale: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StepRequest {
    expected_revision: u64,
    action: StepAction,
    #[serde(default)]
    form_values: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    callback_url: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum StepAction {
    Submit,
    Poll,
    Callback,
    SmsSend,
    SmsVerify,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ImportSourceKind {
    #[default]
    Manual,
    Desktop,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportRequest {
    expected_revision: u64,
    #[serde(default)]
    source: ImportSourceKind,
    #[serde(default)]
    method_index: Option<u64>,
    #[serde(default)]
    inputs: std::collections::BTreeMap<String, String>,
}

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

#[cfg(feature = "sqlite-kv")]
fn blocked(message: &str, blocker: &str, status: StatusCode) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(serde_json::json!({
            "success": false,
            "error": message,
            "blockers": [blocker],
        })),
    )
}

#[cfg(feature = "sqlite-kv")]
fn runner_unavailable() -> (StatusCode, Json<Value>) {
    blocked(
        "Plugin authorization runner is unavailable",
        "runner_unavailable",
        StatusCode::CONFLICT,
    )
}

#[cfg(feature = "sqlite-kv")]
fn flow_failure(error: FlowError) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::provider_accounts::FlowError as Flow;
    match &error {
        Flow::Refusal(refusal) => refusal_error(*refusal),
        Flow::RunnerUnavailable => runner_unavailable(),
        Flow::Cancelled => blocked(
            "Plugin authorization cancelled",
            "login_cancelled",
            StatusCode::CONFLICT,
        ),
        Flow::TimedOut => blocked(
            "Plugin authorization timed out",
            "login_timed_out",
            StatusCode::GATEWAY_TIMEOUT,
        ),
        Flow::DriverFailed { .. } => {
            let mut body = serde_json::json!({
                "success": false,
                "error": "Plugin authorization failed",
                "blockers": ["plugin_login_failed"],
            });
            if let Some(code) = error.driver_code() {
                body["plugin_error_code"] = serde_json::json!(code);
            }
            (StatusCode::CONFLICT, Json(body))
        }
        Flow::Busy => blocked(
            "Plugin authorization already in progress",
            "login_busy",
            StatusCode::CONFLICT,
        ),
        Flow::Storage => unavailable(),
    }
}

#[cfg(feature = "sqlite-kv")]
fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

#[cfg(feature = "sqlite-kv")]
fn ok_data(value: Value) -> Reply {
    Ok((
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({"success": true, "data": value})),
    ))
}

#[cfg(feature = "sqlite-kv")]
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
        use crate::plugin_package::provider_accounts::{CreateInput, CreateRequest};
        let request: CreateRequest = read_json(request, 8 * 1024).await?;
        let provider = channel_provider(&state, &request.channel_id)?;
        let expected_pre_enroll_revision = request.expected_pre_enroll_revision;
        let input = CreateInput {
            tenant_id: request.tenant_id,
            channel_id: request.channel_id,
            provider,
            source_lock: request.source_lock,
            pre_enroll_account_id: request.pre_enroll_account_id,
        };
        run(state, move |accounts| {
            Ok(serde_json::json!({
                "account": accounts.create_with_mapping_revision(input, expected_pre_enroll_revision, actor, now_ms())?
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

pub(crate) async fn link_private_catalog(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RevisionRequest = read_json(request, 1024).await?;
        let channel_state = state.clone();
        run(state, move |accounts| {
            let now = now_ms();
            let account = accounts.get(&id, now)?;
            let provider = channel_provider(&channel_state, account.channel_id())
                .map_err(|_| provider_accounts::Refusal::Conflict)?;
            let linked = accounts.link_private_catalog(
                &id,
                &provider,
                ActionInput {
                    expected_revision: input.expected_revision,
                    actor,
                },
                now,
            )?;
            Ok(serde_json::json!({ "account": linked }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, request);
        Err(unavailable())
    }
}

pub(crate) async fn login(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: LoginRequest = read_json(request, 64 * 1024).await?;
        let expected_revision = input.expected_revision;
        let Some(driver) = provider_accounts::login_driver() else {
            let check_id = id.clone();
            let result = run(state, move |accounts| {
                accounts.login_preconditions(&check_id, expected_revision, now_ms())?;
                Ok(serde_json::json!({}))
            })
            .await;
            let _ = result?;
            return Err(runner_unavailable());
        };
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let start = LoginStartOptions {
            method_index: input.method_index,
            inputs: if input.inputs.is_empty() {
                Value::Null
            } else {
                serde_json::json!(input.inputs)
            },
            mode: input.mode,
            locale: input.locale,
        };
        let value = async {
            let accounts =
                ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
            let tenant = accounts
                .tenant_of(&id)
                .map_err(|error| registry_error(&error))?;
            let action = ActionInput {
                expected_revision,
                actor,
            };
            match accounts
                .start_login_flow_with_options(&tenant, &id, action, start, driver, options)
                .await
            {
                Ok(LoginFlowResult::Challenge(session)) => {
                    Ok(serde_json::json!({"outcome": "challenge", "session": session}))
                }
                Ok(LoginFlowResult::Authorized(account)) => {
                    Ok(serde_json::json!({"outcome": "authorized", "account": account}))
                }
                Err(error) => Err(flow_failure(error)),
            }
        }
        .await?;
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn step(
    State(state): State<AppState>,
    Path((id, session_id)): Path<(String, String)>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: StepRequest = read_json(request, 32 * 1024).await?;
        let driver = provider_accounts::login_driver().ok_or_else(runner_unavailable)?;
        let action = match input.action {
            StepAction::Submit => LoginAction::Submit,
            StepAction::Poll => LoginAction::Poll,
            StepAction::Callback => LoginAction::Callback,
            StepAction::SmsSend => LoginAction::SmsSend,
            StepAction::SmsVerify => LoginAction::SmsVerify,
        };
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let value = async {
            let accounts =
                ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
            let tenant = accounts
                .tenant_of(&id)
                .map_err(|error| registry_error(&error))?;
            let step_input = StepInput {
                expected_revision: input.expected_revision,
                actor,
                action,
                form_values: input.form_values,
                callback_url: input.callback_url,
            };
            match accounts
                .step_login_flow(&tenant, &id, &session_id, step_input, driver, options)
                .await
            {
                Ok(LoginFlowResult::Challenge(session)) => {
                    Ok(serde_json::json!({"outcome": "challenge", "session": session}))
                }
                Ok(LoginFlowResult::Authorized(account)) => {
                    Ok(serde_json::json!({"outcome": "authorized", "account": account}))
                }
                Err(error) => Err(flow_failure(error)),
            }
        }
        .await?;
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id, session_id);
        Err(unavailable())
    }
}

pub(crate) async fn renew(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let expected_revision = input.expected_revision;
        let Some(driver) = provider_accounts::login_driver() else {
            let check_id = id.clone();
            let result = run(state, move |accounts| {
                accounts.renewal_preconditions(&check_id, expected_revision, now_ms())?;
                Ok(serde_json::json!({}))
            })
            .await;
            let _ = result?;
            return Err(runner_unavailable());
        };
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let value = async {
            let accounts =
                ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
            let tenant = accounts
                .tenant_of(&id)
                .map_err(|error| registry_error(&error))?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            match accounts
                .renew_flow(&tenant, &id, action, driver, options)
                .await
            {
                Ok(account) => Ok(serde_json::json!({"account": account})),
                Err(error) => Err(flow_failure(error)),
            }
        }
        .await?;
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn login_methods(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let locale = params.get("locale").cloned();
        let Some(driver) = provider_accounts::login_driver() else {
            let check_id = id.clone();
            let result = run(state, move |accounts| {
                accounts.get(&check_id, now_ms())?;
                Ok(serde_json::json!({}))
            })
            .await;
            let _ = result?;
            return Err(runner_unavailable());
        };
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let value = async {
            let accounts =
                ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
            let tenant = accounts
                .tenant_of(&id)
                .map_err(|error| registry_error(&error))?;
            let methods = accounts
                .login_methods_for(&tenant, &id, locale, driver, options)
                .await
                .map_err(flow_failure)?;
            Ok(serde_json::json!({"methods": methods}))
        }
        .await?;
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, params);
        Err(unavailable())
    }
}

pub(crate) async fn import_credential(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: ImportRequest = read_json(request, 64 * 1024).await?;
        let expected_revision = input.expected_revision;
        let source = match input.source {
            ImportSourceKind::Manual => {
                let method_index = input.method_index.ok_or_else(|| {
                    error_response(
                        "Invalid plugin provider account input",
                        StatusCode::BAD_REQUEST,
                    )
                })?;
                ImportSource::Manual {
                    method_index,
                    inputs: if input.inputs.is_empty() {
                        Value::Null
                    } else {
                        serde_json::json!(input.inputs)
                    },
                }
            }
            ImportSourceKind::Desktop => {
                if input.method_index.is_some() || !input.inputs.is_empty() {
                    return Err(error_response(
                        "Invalid plugin provider account input",
                        StatusCode::BAD_REQUEST,
                    ));
                }
                ImportSource::Desktop
            }
        };
        let Some(driver) = provider_accounts::login_driver() else {
            let check_id = id.clone();
            let result = run(state, move |accounts| {
                accounts.login_preconditions(&check_id, expected_revision, now_ms())?;
                Ok(serde_json::json!({}))
            })
            .await;
            let _ = result?;
            return Err(runner_unavailable());
        };
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let value = async {
            let accounts =
                ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
            let tenant = accounts
                .tenant_of(&id)
                .map_err(|error| registry_error(&error))?;
            let action = ActionInput {
                expected_revision,
                actor,
            };
            match accounts
                .import_credential_flow(&tenant, &id, action, source, driver, options)
                .await
            {
                Ok(LoginFlowResult::Authorized(account)) => {
                    Ok(serde_json::json!({"outcome": "authorized", "account": account}))
                }
                Ok(LoginFlowResult::Challenge(_)) => Err(flow_failure(FlowError::DriverFailed {
                    code: "login_failed",
                })),
                Err(error) => Err(flow_failure(error)),
            }
        }
        .await?;
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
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
        use crate::plugin_package::provider_accounts::cancel_account_inflight;
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let account_id = id.clone();
        let result = run(state, move |accounts| {
            let tenant = accounts.tenant_of(&account_id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "session": accounts.cancel_session(&tenant, &account_id, &session_id, action, now_ms())?
            }))
        })
        .await?;
        cancel_account_inflight(&id);
        Ok(result)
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
        use crate::plugin_package::provider_accounts::{cancel_account_inflight, ActionInput};
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let account_id = id.clone();
        let result = run(state, move |accounts| {
            let tenant = accounts.tenant_of(&account_id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.revoke(&tenant, &account_id, action, now_ms())?
            }))
        })
        .await?;
        cancel_account_inflight(&id);
        Ok(result)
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
        use crate::plugin_package::provider_accounts::{cancel_account_inflight, ActionInput};
        let input: RevisionRequest = read_json(request, 4 * 1024).await?;
        let account_id = id.clone();
        let result = run(state, move |accounts| {
            let tenant = accounts.tenant_of(&account_id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.disable(&tenant, &account_id, action, now_ms())?
            }))
        })
        .await?;
        cancel_account_inflight(&id);
        Ok(result)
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

pub(crate) async fn update(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: UpdateRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let account = accounts.set_label(
                &tenant,
                &id,
                LabelInput {
                    expected_revision: input.expected_revision,
                    actor,
                    label: input.label,
                },
                now_ms(),
            )?;
            Ok(serde_json::json!({ "account": account }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

pub(crate) async fn reorder(State(state): State<AppState>, request: Request) -> Reply {
    let _ = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: ReorderRequest = read_json(request, 16 * 1024).await?;
        let queue = input.queue;
        run(state, move |accounts| {
            Ok(serde_json::json!({ "accounts": accounts.reorder(queue, now_ms())? }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn batch(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::{cancel_account_inflight, BatchItemResult};
        let input: BatchRequest = read_json(request, 32 * 1024).await?;
        let action = input.action;
        let items: Vec<(String, u64)> = input
            .items
            .iter()
            .map(|item| (item.id.clone(), item.expected_revision))
            .collect();
        let value = run_value(state, move |accounts| {
            let results = accounts.apply_batch(action, items, actor, now_ms())?;
            let rows: Vec<Value> = results
                .into_iter()
                .map(|BatchItemResult { account_id, result }| match result {
                    Ok(account) => serde_json::json!({
                        "id": account_id,
                        "ok": true,
                        "account": account,
                    }),
                    Err(refusal) => serde_json::json!({
                        "id": account_id,
                        "ok": false,
                        "error": batch_error_code(refusal),
                    }),
                })
                .collect();
            Ok(serde_json::json!({ "results": rows }))
        })
        .await?;
        if matches!(action, BatchAction::Disable | BatchAction::Revoke) {
            if let Some(rows) = value.get("results").and_then(Value::as_array) {
                for row in rows {
                    if row.get("ok").and_then(Value::as_bool) == Some(true) {
                        if let Some(id) = row.get("id").and_then(Value::as_str) {
                            cancel_account_inflight(id);
                        }
                    }
                }
            }
        }
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn batch_error_code(refusal: crate::plugin_package::provider_accounts::Refusal) -> &'static str {
    use crate::plugin_package::provider_accounts::Refusal;
    match refusal {
        Refusal::Storage => "storage",
        Refusal::Input => "input",
        Refusal::EvidenceMissing => "evidence_missing",
        Refusal::NotFound => "not_found",
        Refusal::Conflict => "conflict",
        Refusal::Capacity => "capacity",
        Refusal::Corrupt => "corrupt",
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
    operation: impl FnOnce(ProviderAccounts<'_>) -> anyhow::Result<Value> + Send + 'static,
) -> Reply {
    let value = run_value(state, operation).await?;
    ok_data(value)
}

#[cfg(feature = "sqlite-kv")]
async fn run_value(
    state: AppState,
    operation: impl FnOnce(ProviderAccounts<'_>) -> anyhow::Result<Value> + Send + 'static,
) -> Result<Value, (StatusCode, Json<Value>)> {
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
    result.map_err(|error| registry_error(&error))
}

#[cfg(feature = "sqlite-kv")]
fn registry_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::provider_accounts::Refusal;
    match error.downcast_ref::<Refusal>() {
        Some(refusal) => refusal_error(*refusal),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "success": false,
                "error": "Could not access plugin provider accounts",
            })),
        ),
    }
}

#[cfg(feature = "sqlite-kv")]
fn refusal_error(
    refusal: crate::plugin_package::provider_accounts::Refusal,
) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::provider_accounts::Refusal;
    let (message, status) = match refusal {
        Refusal::Storage => return unavailable(),
        Refusal::Input => (
            "Invalid plugin provider account input",
            StatusCode::BAD_REQUEST,
        ),
        Refusal::EvidenceMissing => (
            "Exact recorded source evidence not found",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        Refusal::NotFound => ("Plugin provider account not found", StatusCode::NOT_FOUND),
        Refusal::Conflict => (
            "Account changed, or its state does not permit this operation",
            StatusCode::CONFLICT,
        ),
        Refusal::Capacity => (
            "Plugin provider account capacity reached",
            StatusCode::CONFLICT,
        ),
        Refusal::Corrupt => (
            "Could not access plugin provider accounts",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    };
    error_response(message, status)
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;
    use crate::plugin_package::provider_accounts::FlowError;

    #[test]
    fn flow_failures_expose_fixed_blockers_without_leaking_driver_codes() {
        let (status, body) = flow_failure(FlowError::RunnerUnavailable);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            body.0["blockers"],
            serde_json::json!(["runner_unavailable"])
        );

        let (status, body) = flow_failure(FlowError::Cancelled);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body.0["blockers"], serde_json::json!(["login_cancelled"]));

        let (status, body) = flow_failure(FlowError::TimedOut);
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(body.0["blockers"], serde_json::json!(["login_timed_out"]));

        let (status, body) = flow_failure(FlowError::Busy);
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body.0["blockers"], serde_json::json!(["login_busy"]));

        let (status, body) = flow_failure(FlowError::DriverFailed {
            code: "login_failed",
        });
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(
            body.0["blockers"],
            serde_json::json!(["plugin_login_failed"])
        );
        assert_eq!(body.0["plugin_error_code"], "login_failed");

        let (_, body) = flow_failure(FlowError::Refusal(
            crate::plugin_package::provider_accounts::Refusal::Conflict,
        ));
        assert_eq!(body.0["success"], false);
        assert!(!body.0.to_string().contains("credential"));
    }

    #[test]
    fn step_request_rejects_unknown_fields_and_credentials() {
        let valid: StepRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 2,
            "action": "submit",
            "form_values": {"otp": "123456"}
        }))
        .unwrap();
        assert!(matches!(valid.action, StepAction::Submit));
        assert_eq!(valid.expected_revision, 2);
        assert_eq!(
            valid.form_values.get("otp").map(String::as_str),
            Some("123456")
        );
        for bad in [
            serde_json::json!({"expected_revision": 2, "action": "poll", "credential": "x"}),
            serde_json::json!({"expected_revision": 2, "action": "poll", "api_key": "x"}),
            serde_json::json!({"expected_revision": 2, "action": "other"}),
        ] {
            assert!(serde_json::from_value::<StepRequest>(bad).is_err());
        }
        let poll: StepRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 1,
            "action": "poll"
        }))
        .unwrap();
        assert!(matches!(poll.action, StepAction::Poll));
        assert!(poll.form_values.is_empty());
        assert!(poll.callback_url.is_none());
        let callback: StepRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 1,
            "action": "callback",
            "callback_url": "https://app.example/cb?code=x&state=flow"
        }))
        .unwrap();
        assert!(matches!(callback.action, StepAction::Callback));
        assert_eq!(
            callback.callback_url.as_deref(),
            Some("https://app.example/cb?code=x&state=flow")
        );
        let sms_send: StepRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 2,
            "action": "sms_send",
            "form_values": {"phone": "13800138000", "country_code": "86"}
        }))
        .unwrap();
        assert!(matches!(sms_send.action, StepAction::SmsSend));
        let sms_verify: StepRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 2,
            "action": "sms_verify",
            "form_values": {"code": "123456"}
        }))
        .unwrap();
        assert!(matches!(sms_verify.action, StepAction::SmsVerify));
    }

    #[test]
    fn login_request_accepts_method_options_and_rejects_credentials() {
        let request: LoginRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 3,
            "method_index": 1,
            "inputs": {"phone": "13800138000"},
            "mode": "external",
            "locale": "en"
        }))
        .unwrap();
        assert_eq!(request.expected_revision, 3);
        assert_eq!(request.method_index, Some(1));
        assert_eq!(request.mode.as_deref(), Some("external"));
        assert_eq!(request.locale.as_deref(), Some("en"));
        assert_eq!(
            request.inputs.get("phone").map(String::as_str),
            Some("13800138000")
        );
        let legacy: LoginRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 1
        }))
        .unwrap();
        assert!(legacy.method_index.is_none());
        assert!(legacy.inputs.is_empty());
        assert!(legacy.mode.is_none());
        assert!(legacy.locale.is_none());
        for bad in [
            serde_json::json!({"expected_revision": 1, "credential": "x"}),
            serde_json::json!({"expected_revision": 1, "inputs": {"phone": 1}}),
        ] {
            assert!(serde_json::from_value::<LoginRequest>(bad).is_err());
        }
        let import: ImportRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 1,
            "source": "desktop"
        }))
        .unwrap();
        assert!(matches!(import.source, ImportSourceKind::Desktop));
        let manual: ImportRequest = serde_json::from_value(serde_json::json!({
            "expected_revision": 1,
            "source": "manual",
            "method_index": 1,
            "inputs": {"text": "{}"}
        }))
        .unwrap();
        assert!(matches!(manual.source, ImportSourceKind::Manual));
        assert_eq!(manual.method_index, Some(1));
        assert!(serde_json::from_value::<ImportRequest>(serde_json::json!({
            "expected_revision": 1, "source": "other"
        }))
        .is_err());
    }
}
