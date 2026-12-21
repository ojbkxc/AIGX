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

/// Inputs of the pure customer-visibility gate. Mirrors the data-plane
/// admission predicates for one published plugin alias source and one
/// customer key/group: route eligibility, Key state/whitelists, group
/// whitelist, pricing/listed state and listing visibility (hidden).
#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Copy)]
struct CustomerGateInputs {
    route_available: bool,
    key_disabled: bool,
    key_expired: bool,
    key_quota_exhausted: bool,
    key_model_allowed: bool,
    key_provider_allowed: bool,
    group_allowed: bool,
    priced: bool,
    listed: bool,
    hidden: bool,
}

/// Returns `(reason_code, available)`. Admin publication/route state is
/// evaluated separately (`published` / `route_available`); this gate only
/// answers "would this customer key's list AND call path accept this alias".
#[cfg(feature = "sqlite-kv")]
fn customer_availability(inputs: CustomerGateInputs) -> (&'static str, bool) {
    if !inputs.route_available {
        return ("route_unavailable", false);
    }
    if inputs.key_disabled {
        return ("key_disabled", false);
    }
    if inputs.key_expired {
        return ("key_expired", false);
    }
    if inputs.key_quota_exhausted {
        return ("key_quota_exhausted", false);
    }
    if !inputs.key_model_allowed {
        return ("key_model_not_allowed", false);
    }
    if !inputs.group_allowed {
        return ("group_not_allowed", false);
    }
    if !inputs.priced {
        return ("model_not_priced", false);
    }
    if !inputs.listed {
        return ("model_not_listed", false);
    }
    if inputs.hidden {
        return ("hidden", false);
    }
    if !inputs.key_provider_allowed {
        return ("key_provider_not_allowed", false);
    }
    ("eligible", true)
}

/// Admin-only read: unified account-level catalog projection. Reuses the
/// account registry (same route eligibility predicate as dispatch) and layers
/// mapped provider-account state, plugin-center source metadata, and optional
/// customer-availability diagnostics for `?key_id=` / `?group=`.
pub(crate) async fn unified_catalog(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::api::auth::ApiKey;
        use crate::plugin_package::provider_accounts::Refusal as ProviderRefusal;

        let key_id = query
            .get("key_id")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let group = query
            .get("group")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let key: Option<ApiKey> = match &key_id {
            Some(id) => Some(
                state
                    .api_key_store
                    .list()
                    .into_iter()
                    .find(|key| key.id == *id)
                    .ok_or_else(|| error_response("API key not found", StatusCode::NOT_FOUND))?,
            ),
            None => None,
        };
        let customer_group = if key.is_some() || group.is_some() {
            Some(
                group
                    .or_else(|| {
                        key.as_ref()
                            .map(|key| key.group.trim().to_string())
                            .filter(|value| !value.is_empty())
                    })
                    .unwrap_or_else(|| "default".to_string()),
            )
        } else {
            None
        };

        let mut data = run_value(state.clone(), |registry| {
            Ok(serde_json::to_value(registry.unified_catalog_view()?)?)
        })
        .await?;

        // Plugin center metadata: feed source id + catalog label per provider.
        let center_meta = super::center::call_registry(&state, None, |registry| {
            let installs = registry.list_installs()?;
            let names = registry.catalog_names()?;
            let mut out: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
            for install in installs {
                let source_id = install
                    .active_version
                    .as_ref()
                    .and_then(|version| install.versions.get(version))
                    .map(|record| record.source_id.clone())
                    .or_else(|| {
                        install
                            .versions
                            .values()
                            .rev()
                            .map(|record| record.source_id.clone())
                            .next()
                    });
                out.insert(
                    install.plugin_id.clone(),
                    (source_id, names.get(&install.plugin_id).cloned()),
                );
            }
            Ok(out)
        })
        .await?;

        // Mapped provider account (credential/dispatch state) keyed by the
        // pre-enrollment route account id.
        let store = state.alert_store.clone();
        let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let provider_accounts = tokio::task::spawn_blocking(move || {
            let accounts = crate::plugin_package::provider_accounts::ProviderAccounts::new(
                store.as_ref(),
                crate::crypto::secret::data_dir(),
            )?;
            let mut out = Vec::new();
            for view in accounts.list(now_ms)? {
                out.push(serde_json::to_value(&view)?);
            }
            Ok::<_, anyhow::Error>(out)
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| match error.downcast_ref::<ProviderRefusal>() {
            Some(ProviderRefusal::Storage) => unavailable(),
            _ => registry_error(&error),
        })?;
        let mut provider_by_pre_enroll: HashMap<String, Value> = HashMap::new();
        for row in provider_accounts {
            if let Some(pre) = row
                .get("pre_enroll_account_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                provider_by_pre_enroll.insert(pre.to_string(), row);
            }
        }

        if let Some(accounts) = data.get_mut("accounts").and_then(Value::as_array_mut) {
            for account in accounts.iter_mut() {
                let Some(object) = account.as_object_mut() else {
                    continue;
                };
                let provider = object
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let account_id = object
                    .get("account_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let (source_id, source_label) =
                    center_meta.get(&provider).cloned().unwrap_or((None, None));
                if let Some(label) = source_label.as_ref() {
                    object.insert("provider_label".to_string(), Value::String(label.clone()));
                }
                if let Some(source) = object.get_mut("source").and_then(Value::as_object_mut) {
                    if let Some(id) = source_id.clone() {
                        source.insert("source_id".to_string(), Value::String(id));
                    }
                    if let Some(label) = source_label.clone() {
                        source.insert("source_label".to_string(), Value::String(label));
                    }
                }
                if let Some(models) = object.get_mut("models").and_then(Value::as_array_mut) {
                    for model in models.iter_mut() {
                        let Some(source) = model.get_mut("source").and_then(Value::as_object_mut)
                        else {
                            continue;
                        };
                        if let Some(id) = source_id.clone() {
                            source.insert("source_id".to_string(), Value::String(id));
                        }
                        if let Some(label) = source_label.clone() {
                            source.insert("source_label".to_string(), Value::String(label));
                        }
                    }
                }
                if let Some(provider_account) = provider_by_pre_enroll.get(&account_id) {
                    if let Some(id) = provider_account.get("id") {
                        object.insert("provider_account_id".to_string(), id.clone());
                    }
                    if let Some(status) = provider_account.get("status") {
                        object.insert("provider_account_status".to_string(), status.clone());
                    }
                    if let Some(label) = provider_account
                        .get("label")
                        .filter(|value| !value.is_null())
                    {
                        object.insert("account_label".to_string(), label.clone());
                    }
                    if let Some(tenant) = provider_account
                        .get("tenant_id")
                        .filter(|value| !value.is_null())
                    {
                        object.insert("tenant_id".to_string(), tenant.clone());
                    }
                    if let Some(eligible) = provider_account
                        .get("dispatch")
                        .and_then(|dispatch| dispatch.get("eligible"))
                        .and_then(Value::as_bool)
                    {
                        object.insert("dispatch_eligible".to_string(), Value::Bool(eligible));
                    }
                }
            }
        }

        if let Some(group) = customer_group {
            let key = key.as_ref();
            let aliases = data
                .get_mut("aliases")
                .and_then(Value::as_array_mut)
                .map(std::mem::take)
                .unwrap_or_default();
            let mut updated = Vec::with_capacity(aliases.len());
            for mut alias in aliases {
                let mut any_available = false;
                let mut first_reason: Option<&'static str> = None;
                if let Some(sources) = alias.get_mut("sources").and_then(Value::as_array_mut) {
                    for source in sources.iter_mut() {
                        let Some(source_obj) = source.as_object_mut() else {
                            continue;
                        };
                        let provider = source_obj
                            .get("provider")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let alias_name = source_obj
                            .get("alias")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let route_available = source_obj
                            .get("route_available")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let price = state.pricing_store.get_price(&alias_name);
                        let (priced, listed) = match price {
                            Some(price) => (true, price.listed),
                            None => (false, false),
                        };
                        let (reason, available) = customer_availability(CustomerGateInputs {
                            route_available,
                            key_disabled: key.is_some_and(|key| !key.is_enabled()),
                            key_expired: key.is_some_and(|key| key.is_expired()),
                            key_quota_exhausted: key.is_some_and(|key| key.is_quota_exhausted()),
                            key_model_allowed: key.is_none_or(|key| key.allows_model(&alias_name)),
                            key_provider_allowed: key
                                .is_none_or(|key| key.allows_provider(&provider)),
                            group_allowed: state.user_group_store.allows_model(&group, &alias_name),
                            priced,
                            listed,
                            hidden: state.model_metadata.is_hidden(&alias_name),
                        });
                        source_obj.insert("customer_available".to_string(), Value::Bool(available));
                        source_obj.insert(
                            "customer_reason_code".to_string(),
                            Value::String(reason.to_string()),
                        );
                        if available {
                            any_available = true;
                        }
                        if first_reason.is_none() {
                            first_reason = Some(reason);
                        }
                    }
                }
                if let Some(alias_obj) = alias.as_object_mut() {
                    alias_obj.insert("customer_available".to_string(), Value::Bool(any_available));
                    alias_obj.insert(
                        "customer_reason_code".to_string(),
                        Value::String(if any_available {
                            "eligible".to_string()
                        } else {
                            first_reason.unwrap_or("route_unavailable").to_string()
                        }),
                    );
                }
                updated.push(alias);
            }
            if let Some(object) = data.as_object_mut() {
                object.insert("aliases".to_string(), Value::Array(updated));
            }
        }

        Ok((
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({"success": true, "data": data})),
        ))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = query;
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
async fn run_value(
    state: AppState,
    operation: impl FnOnce(crate::plugin_package::account_registry::Registry<'_>) -> anyhow::Result<Value>
        + Send
        + 'static,
) -> Result<Value, (StatusCode, Json<Value>)> {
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
    result.map_err(|error| registry_error(&error))
}

#[cfg(feature = "sqlite-kv")]
async fn run(
    state: AppState,
    operation: impl FnOnce(crate::plugin_package::account_registry::Registry<'_>) -> anyhow::Result<Value>
        + Send
        + 'static,
) -> Reply {
    let value = run_value(state, operation).await?;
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

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::{customer_availability, CustomerGateInputs};

    fn eligible() -> CustomerGateInputs {
        CustomerGateInputs {
            route_available: true,
            key_disabled: false,
            key_expired: false,
            key_quota_exhausted: false,
            key_model_allowed: true,
            key_provider_allowed: true,
            group_allowed: true,
            priced: true,
            listed: true,
            hidden: false,
        }
    }

    #[test]
    fn customer_availability_keeps_route_and_customer_gates_separate() {
        assert_eq!(customer_availability(eligible()), ("eligible", true));

        let mut inputs = eligible();
        inputs.route_available = false;
        assert_eq!(customer_availability(inputs), ("route_unavailable", false));

        // A published, routable alias can still be unusable for a specific
        // key: every customer gate is reported independently.
        fn assert_gate(inputs: CustomerGateInputs, expected: &'static str) {
            assert_eq!(customer_availability(inputs), (expected, false));
        }
        let mut inputs = eligible();
        inputs.key_disabled = true;
        assert_gate(inputs, "key_disabled");
        let mut inputs = eligible();
        inputs.key_expired = true;
        assert_gate(inputs, "key_expired");
        let mut inputs = eligible();
        inputs.key_quota_exhausted = true;
        assert_gate(inputs, "key_quota_exhausted");
        let mut inputs = eligible();
        inputs.key_model_allowed = false;
        assert_gate(inputs, "key_model_not_allowed");
        let mut inputs = eligible();
        inputs.group_allowed = false;
        assert_gate(inputs, "group_not_allowed");
        let mut inputs = eligible();
        inputs.priced = false;
        assert_gate(inputs, "model_not_priced");
        let mut inputs = eligible();
        inputs.listed = false;
        assert_gate(inputs, "model_not_listed");
        let mut inputs = eligible();
        inputs.hidden = true;
        assert_gate(inputs, "hidden");
        let mut inputs = eligible();
        inputs.key_provider_allowed = false;
        assert_gate(inputs, "key_provider_not_allowed");
    }
}
