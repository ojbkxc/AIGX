//! Admin-only provider account lifecycle bound to plugin supply channels or
//! directly to installed provider plugins. Credentials and login context stay
//! server-side; responses never include them.
#[cfg(feature = "sqlite-kv")]
mod daily_history;
pub(crate) mod provider_groups;
pub(crate) mod shared_connection;
#[cfg(feature = "sqlite-kv")]
pub(crate) mod sorting;
pub(crate) mod sorting_handlers;
pub(crate) mod usage_jobs;
#[cfg(feature = "sqlite-kv")]
mod warmup;
#[cfg(feature = "sqlite-kv")]
mod window_readings;

use axum::{
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
#[cfg(feature = "sqlite-kv")]
use serde::Serialize;
use serde_json::Value;

use super::super::common::{error_response, verify_admin_principal};
use crate::api::openai::AppState;
#[cfg(feature = "sqlite-kv")]
use crate::channel::ChannelType;
#[cfg(feature = "sqlite-kv")]
use crate::plugin_package::provider_accounts::{
    self, ActionInput, BatchAction, FlowError, FlowOptions, ImportSource, LoginAction,
    LoginFlowResult, LoginStartOptions, ProviderAccounts, StepInput, FLOW_DRIVER_TIMEOUT,
};

type Reply =
    Result<([(axum::http::HeaderName, &'static str); 1], Json<Value>), (StatusCode, Json<Value>)>;

/// Overall account rollup in the shape the accounts page lists: totals plus a
/// per-provider breakdown (whose `balance` is deliberately absent — AIGX never
/// derives a balance from the account book, so the UI must fall back to the
/// per-account usage endpoints instead of a fabricated number).
#[cfg(feature = "sqlite-kv")]
pub(crate) fn summary_view(
    accounts: &[&crate::plugin_package::provider_accounts::AccountView],
) -> Value {
    use crate::plugin_package::provider_accounts::Status;
    let mut total = 0u64;
    let mut enabled = 0u64;
    let mut disabled = 0u64;
    let mut pending = 0u64;
    let mut revoked = 0u64;
    let mut credential_present = 0u64;
    let mut providers: std::collections::BTreeMap<&str, serde_json::Map<String, Value>> =
        std::collections::BTreeMap::new();
    for account in accounts {
        total += 1;
        match account.status() {
            Status::Active => enabled += 1,
            Status::Disabled => disabled += 1,
            Status::PendingLogin => pending += 1,
            Status::Revoked => revoked += 1,
        }
        if account.credential_present() {
            credential_present += 1;
        }
        let row = providers.entry(account.provider()).or_insert_with(|| {
            serde_json::json!({ "total": 0, "enabled": 0, "disabled": 0, "pending": 0, "revoked": 0 })
                .as_object()
                .cloned()
                .unwrap_or_default()
        });
        let bump = |row: &mut serde_json::Map<String, Value>, key: &str| {
            let next = row.get(key).and_then(Value::as_u64).unwrap_or(0) + 1;
            row.insert(key.to_owned(), Value::from(next));
        };
        bump(row, "total");
        bump(
            row,
            match account.status() {
                Status::Active => "enabled",
                Status::Disabled => "disabled",
                Status::PendingLogin => "pending",
                Status::Revoked => "revoked",
            },
        );
    }
    let providers: serde_json::Map<String, Value> = providers
        .into_iter()
        .map(|(provider, row)| (provider.to_owned(), Value::Object(row)))
        .collect();
    serde_json::json!({
        "total": total,
        "enabled": enabled,
        "disabled": disabled,
        "pending": pending,
        "revoked": revoked,
        "credential_present": credential_present,
        "providers": providers,
        "balance": Value::Null,
        "reason": "provider_account_balance_requires_live_usage_runner",
    })
}

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevisionRequest {
    expected_revision: u64,
}

/// PATCH `/provider-accounts/:id` request. All supported fields are applied in
/// one atomic `Book` transaction with a single `revision` bump. camelCase and
/// snake_case spellings are accepted for every setting field.
#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateRequest {
    expected_revision: u64,
    /// Omitted preserves; null/blank explicitly clears the respective field.
    #[serde(
        default,
        deserialize_with = "crate::plugin_package::provider_accounts::settings::present_value"
    )]
    label: Option<Value>,
    #[serde(
        default,
        deserialize_with = "crate::plugin_package::provider_accounts::settings::present_value"
    )]
    group: Option<Value>,
    #[serde(
        default,
        deserialize_with = "crate::plugin_package::provider_accounts::settings::present_value"
    )]
    proxy: Option<Value>,
    #[serde(default)]
    enabled: Option<Value>,
    #[serde(default, rename = "maxConcurrent", alias = "max_concurrent")]
    max_concurrent: Option<Value>,
    #[serde(default, rename = "maxRpm", alias = "max_rpm")]
    max_rpm: Option<Value>,
    #[serde(default, rename = "rpmWaitSeconds", alias = "rpm_wait_seconds")]
    rpm_wait_seconds: Option<Value>,
    #[serde(default, rename = "userAgent", alias = "user_agent")]
    user_agent: Option<Value>,
    #[serde(default, rename = "allowRouteSkip", alias = "allow_route_skip")]
    allow_route_skip: Option<Value>,
    #[serde(default)]
    priority: Option<Value>,
    #[serde(default, rename = "usageQuery", alias = "usage_query")]
    usage_query: Option<Value>,
    #[serde(default, rename = "balanceQuery", alias = "balance_query")]
    balance_query: Option<Value>,
    #[serde(default, rename = "limiterGroups", alias = "limiter_groups")]
    limiter_groups: Option<Value>,
    /// Legacy flat limiter rules (`[{id,enabled,kind,threshold,window_seconds,condition?}]`).
    #[serde(default)]
    limiters: Option<Value>,
    #[serde(default, rename = "lowBalance", alias = "low_balance")]
    low_balance: Option<Value>,
}

#[cfg(feature = "sqlite-kv")]
type MetadataPatch = (Option<String>, Option<String>);

#[cfg(feature = "sqlite-kv")]
impl UpdateRequest {
    fn settings_patch(&self) -> crate::plugin_package::provider_accounts::settings::SettingsPatch {
        crate::plugin_package::provider_accounts::settings::SettingsPatch {
            proxy: self.proxy.clone(),
            enabled: self.enabled.clone(),
            max_concurrent: self.max_concurrent.clone(),
            max_rpm: self.max_rpm.clone(),
            rpm_wait_seconds: self.rpm_wait_seconds.clone(),
            user_agent: self.user_agent.clone(),
            allow_route_skip: self.allow_route_skip.clone(),
            priority: self.priority.clone(),
            usage_query: self.usage_query.clone(),
            balance_query: self.balance_query.clone(),
            limiter_groups: self.limiter_groups.clone(),
            limiters: self.limiters.clone(),
            low_balance: self.low_balance.clone(),
        }
    }

    /// 账号元数据（label/group）的 PATCH 投影：缺省 = 保留；`null` = 清空；
    /// 字符串 = 设定值。非字符串/非 null 直接 400，绝不静默忽略。
    fn metadata_patch(&self) -> Result<MetadataPatch, (StatusCode, Json<Value>)> {
        fn one(
            value: &Option<Value>,
            field: &str,
        ) -> Result<Option<String>, (StatusCode, Json<Value>)> {
            match value {
                None => Ok(None),
                Some(Value::Null) => Ok(Some(String::new())),
                Some(Value::String(s)) => Ok(Some(s.clone())),
                Some(_) => Err(error_response(
                    &format!("{field} must be a string or null"),
                    StatusCode::BAD_REQUEST,
                )),
            }
        }
        Ok((one(&self.label, "label")?, one(&self.group, "group")?))
    }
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
struct GroupCreateRequest {
    name: String,
}

/// `PATCH /groups/:name`：改名与改序可以一次提交；`expected_revision` 在
/// **改名时必填**（分组 CAS 栅栏，缺了回 400），只改序时可以省略。
#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GroupUpdateRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    order: Option<u64>,
    #[serde(default)]
    expected_revision: Option<provider_accounts::GroupRevision>,
}

/// `GET /usage/snapshot` 的可选过滤条件（省略 = 返回全部账号）。
#[cfg(feature = "sqlite-kv")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UsageSnapshotQuery {
    #[serde(default)]
    account_id: Option<String>,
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
    #[serde(default)]
    captcha: Option<Value>,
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
    SmsChangePhone,
}

#[cfg(feature = "sqlite-kv")]
#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ImportSourceKind {
    #[default]
    Manual,
    Desktop,
    File,
    FileBase64,
    Guest,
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
    #[serde(default)]
    auth_file_content: Option<String>,
    #[serde(default)]
    auth_file_b64: Option<String>,
    #[serde(default)]
    auth_file_name: Option<String>,
    #[serde(default)]
    bundle_password: Option<String>,
    #[serde(default)]
    guest: Option<bool>,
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

pub(crate) async fn warmup_config(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        warmup::options(state).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
pub(crate) use warmup::schedule::{card as warmup_card, spawn as spawn_warmup};

pub(crate) async fn warmup_save(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        warmup::schedule::save(state, read_json(request, 128 * 1024).await?).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

pub(crate) async fn warmup_manual(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        warmup::manual(state, read_json(request, 128 * 1024).await?).await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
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

/// The installed (non-uninstalled) provider-family version of an install
/// record: the active version when it is installed, otherwise the newest
/// installed version. Non-provider categories (scheduled tasks, collectors)
/// yield `None`.
#[cfg(feature = "sqlite-kv")]
fn installed_provider_record(
    install: &crate::plugin_package::center::InstallRecord,
) -> Option<(&str, &crate::plugin_package::center::VersionRecord)> {
    use crate::plugin_package::center::{Category, PluginState};
    if install.state == PluginState::Uninstalled {
        return None;
    }
    let record = install
        .active_version
        .as_ref()
        .and_then(|version| install.versions.get(version))
        .filter(|record| record.installed)
        .or_else(|| {
            install
                .versions
                .values()
                .rev()
                .find(|record| record.installed)
        })?;
    matches!(record.category, Category::Agent | Category::Web)
        .then_some((record.version.as_str(), record))
}

#[cfg(feature = "sqlite-kv")]
type PluginLock = crate::plugin_package::source_match::source_locks::Lock;

/// Exact source-lock evidence for an installed provider-family version.
/// Production installs come from catalog/upstream discovery and never write
/// the offline KV source-lock list, so the install record itself is the
/// authoritative evidence. Fields mirror `source_locks::Lock` one-to-one
/// (the same shape the runtime passes as invocation evidence).
#[cfg(feature = "sqlite-kv")]
fn derive_source_lock(
    plugin_id: &str,
    record: &crate::plugin_package::center::VersionRecord,
) -> Option<PluginLock> {
    use crate::plugin_package::center::Category;
    if !record.installed || !matches!(record.category, Category::Agent | Category::Web) {
        return None;
    }
    serde_json::from_value(serde_json::json!({
        "id": plugin_id,
        "version": record.version,
        "target": record.category.target(),
        "catalog_sha256": record.catalog_sha256,
        "archive_sha256": record.archive_sha256,
        "archive_bytes": record.archive_bytes,
    }))
    .ok()
}

#[cfg(feature = "sqlite-kv")]
fn lock_sort_key(lock: &PluginLock) -> (&str, &str, &str) {
    (lock.id(), lock.version(), lock.target())
}

/// Every installed provider-family version of an install record yields its
/// derived source-lock evidence, sorted deterministically.
#[cfg(feature = "sqlite-kv")]
fn installed_plugin_locks(
    install: &crate::plugin_package::center::InstallRecord,
) -> Vec<PluginLock> {
    use crate::plugin_package::center::PluginState;
    if install.state == PluginState::Uninstalled {
        return Vec::new();
    }
    let mut locks: Vec<PluginLock> = install
        .versions
        .values()
        .filter_map(|record| derive_source_lock(&install.plugin_id, record))
        .collect();
    locks.sort_by(|left, right| lock_sort_key(left).cmp(&lock_sort_key(right)));
    locks
}

/// Merge derived install evidence with locally recorded KV locks, deduped by
/// `(id, version, target)` with the installed record winning on collision.
#[cfg(feature = "sqlite-kv")]
fn merge_plugin_locks(
    derived: Vec<PluginLock>,
    recorded: impl IntoIterator<Item = PluginLock>,
) -> Vec<PluginLock> {
    let mut locks = derived;
    for lock in recorded {
        let duplicate = locks
            .iter()
            .any(|existing| lock_sort_key(existing) == lock_sort_key(&lock));
        if !duplicate {
            locks.push(lock);
        }
    }
    locks.sort_by(|left, right| lock_sort_key(left).cmp(&lock_sort_key(right)));
    locks
}

/// A source lock is authorized for a direct plugin binding only when it is
/// exactly equal (all fields) to installed-version evidence or a recorded KV
/// lock.
#[cfg(feature = "sqlite-kv")]
fn source_lock_authorized(
    derived: &[PluginLock],
    recorded: &[PluginLock],
    source_lock: &PluginLock,
) -> bool {
    derived.contains(source_lock) || recorded.contains(source_lock)
}

#[cfg(feature = "sqlite-kv")]
async fn installed_locks_for(
    state: &AppState,
    provider: &str,
) -> Result<Vec<PluginLock>, (StatusCode, Json<Value>)> {
    let provider = provider.to_owned();
    super::center::call_registry(state, None, move |registry| {
        Ok(registry
            .list_installs()?
            .into_iter()
            .filter(|install| install.plugin_id == provider)
            .flat_map(|install| installed_plugin_locks(&install))
            .collect::<Vec<_>>())
    })
    .await
}

#[cfg(feature = "sqlite-kv")]
async fn recorded_source_locks(
    state: &AppState,
) -> Result<Vec<PluginLock>, (StatusCode, Json<Value>)> {
    use crate::plugin_package::source_match::source_locks;
    let store = state.alert_store.clone();
    tokio::task::spawn_blocking(move || source_locks::list(store.as_ref()))
        .await
        .map_err(|_| {
            error_response(
                "Could not load recorded source evidence",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|error| create_options_error(&error))
}

#[cfg(feature = "sqlite-kv")]
#[derive(Serialize)]
struct CreateProviderOptionView {
    provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    version: String,
    family: &'static str,
    runtime_authorized: bool,
    source_locks: Vec<crate::plugin_package::source_match::source_locks::Lock>,
    pre_enrollments: Vec<crate::plugin_package::account_registry::Account>,
    account_count: usize,
}

#[cfg(feature = "sqlite-kv")]
fn create_options_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
    if matches!(
        error.downcast_ref::<provider_accounts::Refusal>(),
        Some(provider_accounts::Refusal::Storage)
    ) {
        return unavailable();
    }
    error_response(
        "Could not load provider account create options",
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

/// Options for the add-account wizard: installed provider-family plugins from
/// the plugin center (agent/web), each with its recorded source-lock
/// evidence, matching pre-enrollments and current account count.
pub(crate) async fn create_options(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::account_registry::{self, Status as PreEnrollStatus};
        use crate::plugin_package::center::Category;
        use crate::plugin_package::provider_accounts::ProviderAccounts;
        use crate::plugin_package::source_match::source_locks;
        use std::collections::BTreeMap;

        let (installs, labels) = super::center::call_registry(&state, None, |registry| {
            Ok((registry.list_installs()?, registry.catalog_names()?))
        })
        .await?;
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let now = now_ms();
        let (recorded_locks, pre_enrollments, account_counts) =
            tokio::task::spawn_blocking(move || {
                let recorded_locks = source_locks::list(store.as_ref())?;
                let pre_enrollments = account_registry::Registry::new(store.as_ref())?.list()?;
                let accounts = ProviderAccounts::new(store.as_ref(), data_dir)?;
                let mut counts: BTreeMap<String, usize> = BTreeMap::new();
                for account in accounts.list(now)? {
                    *counts.entry(account.provider().to_owned()).or_insert(0) += 1;
                }
                Ok::<_, anyhow::Error>((recorded_locks, pre_enrollments, counts))
            })
            .await
            .map_err(|_| {
                error_response(
                    "Could not load provider account create options",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?
            .map_err(|error| create_options_error(&error))?;

        let mut providers = Vec::new();
        for install in &installs {
            let Some((version, record)) = installed_provider_record(install) else {
                continue;
            };
            let family = match record.category {
                Category::Agent => "agent",
                Category::Web => "web",
                _ => continue,
            };
            let provider = install.plugin_id.clone();
            // Installed records are the primary evidence (production never
            // writes the offline KV lock list); recorded KV locks are merged
            // in for offline-imported fixtures.
            let derived = installed_plugin_locks(install);
            let plugin_locks = merge_plugin_locks(
                derived,
                recorded_locks
                    .iter()
                    .filter(|lock| lock.id() == provider)
                    .cloned(),
            );
            let plugin_pre_enrollments: Vec<_> = pre_enrollments
                .iter()
                .filter(|pre| {
                    pre.status == PreEnrollStatus::PreEnrolled
                        && plugin_locks.iter().any(|lock| lock == &pre.source_lock)
                })
                .cloned()
                .collect();
            let (_, runtime_authorized) = super::center::runner_flags(&provider);
            providers.push(CreateProviderOptionView {
                label: labels.get(&provider).cloned(),
                provider: provider.clone(),
                version: version.to_owned(),
                family,
                runtime_authorized,
                source_locks: plugin_locks,
                pre_enrollments: plugin_pre_enrollments,
                account_count: account_counts.get(&provider).copied().unwrap_or(0),
            });
        }
        providers.sort_by(|left, right| {
            let left_key = left
                .label
                .as_deref()
                .unwrap_or(&left.provider)
                .to_lowercase();
            let right_key = right
                .label
                .as_deref()
                .unwrap_or(&right.provider)
                .to_lowercase();
            left_key
                .cmp(&right_key)
                .then_with(|| left.provider.cmp(&right.provider))
        });
        // Additive per-provider flags for the add-account wizard. Login method
        // details are NOT inlined here: the wizard reads them per account from
        // `/:id/login-methods` once the account is created (and can pre-fetch
        // the shared shape from `login-method-schema`). Flags stay honest —
        // `dynamic_prompts`/`sms` reflect what the pinned runner can declare.
        let flags = provider_option_flags(&providers);
        ok_data(serde_json::json!({
            "providers": providers,
            "provider_flags": flags,
            "capabilities": {
                "proxy_pool": true,
                "proxy_pool_endpoint": "/api/proxies/pool",
                "system_proxy_endpoint": "/api/proxies/system",
                "proxy_test_endpoint": "/api/proxies/test",
                "pool_test_endpoint": "/api/proxies/pool/test",
                "batch_import_endpoint": "/api/plugins/provider-accounts/import-batch",
                "custom_channel_endpoint": "/api/channels",
            },
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
}

/// Per-provider wizard capability flags. `login_methods_endpoint` points at
/// the per-account endpoint and `provider_login_methods_endpoint` enables
/// pre-account method discovery in Step 2 of the add-account wizard.
#[cfg(feature = "sqlite-kv")]
fn provider_option_flags(
    providers: &[CreateProviderOptionView],
) -> std::collections::BTreeMap<String, serde_json::Value> {
    providers
        .iter()
        .map(|option| {
            (
                option.provider.clone(),
                serde_json::json!({
                    "login_methods_endpoint": "/api/plugins/provider-accounts/{id}/login-methods",
                    "provider_login_methods_endpoint": "/api/plugins/provider-accounts/login-methods",
                    "login_prompts_endpoint": "/api/plugins/provider-accounts/login-prompts",
                    "login_methods_shape_endpoint": "/api/plugins/provider-accounts/login-method-schema",
                    "dynamic_prompts": true,
                    "sms": true,
                    "credential_file_import": true,
                    "proxy": true,
                    "user_agent": true,
                    "max_concurrency": true,
                    "limiter_groups": true,
                    "usage_query": true,
                    "supports_usage": true,
                    "balance_query": true,
                    "initial_settings": true,
                    "file_import": {
                        "accept": ".json,.info,.txt,application/json",
                        "binary": false,
                        "format": "aigx-provider-accounts/v1",
                    },
                    "proxy_modes": ["system", "direct", "pool", "rotate", "custom"],
                }),
            )
        })
        .collect()
}

/// Public, account-independent projection of the login-method contract the
/// runner emits. Stable reference for the add-account wizard to pre-render
/// inputs; never carries plugin-specific data.
pub(crate) async fn login_method_schema(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    let schema = serde_json::json!({
        "method": {
            "method_index": "integer (0..=9_007_199_254_740_991)",
            "kind": ["oauth", "api", "sms", "desktop"],
            "label": "string (1..=256)",
            "instructions": "string? (≤1024)",
            "unavailable_reason": "string?",
            "prompts": [{
                "when": { "key": "string", "op": "eq", "value": "string" },
                "key": "string",
                "label": "string (1..=128)",
                "placeholder": "string?",
                "secret": "boolean",
                "optional": "boolean",
                "default": "string?",
                "options": [{ "value": "string", "label": "string" }]
            }],
            "manual_callback": "boolean",
            "callback_input": ["url", "code"],
            "browser_mode": ["choice", "external", "plugin", "none"],
            "sms": {
                "phone_label": "string",
                "phone_placeholder": "string",
                "country_codes": [{ "value": "string", "label": "string" }],
                "phone_min_length": "integer",
                "phone_max_length": "integer",
                "code_min_length": "integer",
                "code_max_length": "integer",
                "resend_after_seconds": "integer",
                "expires_after_seconds": "integer",
                "challenge": "object?"
            }
        },
        "notes": [
            "prompts 的 when 条件只能引用同名此前出现、非 secret、带 options 的 prompt",
            "secret=true 的 prompt 只在登录值里使用，不回显",
            "账号级出口代理/自定义 UA/并发/限流与余额查询设置已支持：创建时可平铺或放 settings 提交，之后可 PATCH 修改",
            "批量文件导入使用 POST /api/plugins/provider-accounts/import-batch（兼容 AIGX 导出 JSON、单账号 JSON 与 .info 文本）"
        ],
        "supported_keys": ["oauth", "api", "sms", "desktop"],
        "file_import": {
            "accept": ".json,.info,.txt,application/json",
            "binary": false,
            "format": "aigx-provider-accounts/v1",
            "single_endpoint": "/api/plugins/provider-accounts/{id}/import",
            "batch_endpoint": "/api/plugins/provider-accounts/import-batch",
            "requires_runner": true,
        },
        "initial_settings": {
            "submit": "create body top-level fields or settings object (no post-create PATCH required)",
            "panes": {
                "forwarding": ["enabled", "allowRouteSkip", "maxConcurrent", "maxRpm", "rpmWaitSeconds", "priority"],
                "query": ["usageQuery", "balanceQuery"],
                "limiter": ["limiterGroups", "lowBalance"],
                "network": ["proxy", "userAgent"],
                "basic": ["label", "group"],
            },
            "proxy_sources": ["system", "direct", "pool", "rotate", "custom"],
            "limiter_actions": ["skip", "deprioritize", "disable"],
        },
        "applied": true
    });
    ok_data(schema)
}

/// Export the pinned credential for one account or every account of one
/// provider. AIGX only exports credentials it already holds server-side; each
/// entry is rendered as `{id, provider, credential, exported_at_ms}`. It
/// never synthesizes tokens it did not receive. Admin session + explicit
/// `confirm: true` are both required.
#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportFilesRequest {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    confirm: bool,
}

pub(crate) async fn export_files(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: ExportFilesRequest = read_json(request, 4 * 1024).await?;
        let id = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let provider = input
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if id.is_none() == provider.is_none() {
            return Err(error_response(
                "Specify exactly one of id or provider",
                StatusCode::BAD_REQUEST,
            ));
        }
        if !input.confirm {
            return Err(error_response(
                "Please confirm before exporting credentials",
                StatusCode::BAD_REQUEST,
            ));
        }
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let id_owned = id.map(str::to_owned);
        let provider_owned = provider.map(str::to_owned);
        let result = tokio::task::spawn_blocking(move || {
            let accounts = ProviderAccounts::new(&store, data_dir)?;
            let list = accounts.list(now_ms())?;
            let targets: Vec<&crate::plugin_package::provider_accounts::AccountView> = list
                .iter()
                .filter(|account| match (&id_owned, &provider_owned) {
                    (Some(id), _) => account.id() == id,
                    (_, Some(provider)) => account.provider() == provider,
                    _ => false,
                })
                .collect();
            let mut exported = Vec::with_capacity(targets.len());
            for account in targets {
                let tenant = account.tenant_id().to_owned();
                let credential =
                    reveal_once(&accounts, &tenant, account.id(), account.generation());
                exported.push(serde_json::json!({
                    "id": account.id(),
                    "provider": account.provider(),
                    "credential": credential,
                    "exported_at_ms": now_ms(),
                }));
            }
            Ok::<_, anyhow::Error>(exported)
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| registry_error(&error))?;
        ok_data(serde_json::json!({
            "format": "aigx-provider-accounts/v1",
            "account_count": result.len(),
            "accounts": result,
            "exported_at_ms": now_ms(),
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, move |accounts| {
            let rows = accounts.list(now_ms())?;
            let search = query.q.as_deref().is_some_and(|q| !q.trim().is_empty());
            let search_profiles: Vec<_> = if search {
                rows.iter()
                    .filter_map(|row| accounts.display_profile(row))
                    .collect()
            } else {
                Vec::new()
            };
            let mut response = list_view(&rows, &query, &search_profiles);
            let page_ids: std::collections::HashSet<&str> = response["accounts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| row["id"].as_str())
                .collect();
            let profiles: Vec<_> = if search {
                search_profiles
                    .into_iter()
                    .filter(|profile| page_ids.contains(profile.account_id()))
                    .collect()
            } else {
                rows.iter()
                    .filter(|row| page_ids.contains(row.id()))
                    .filter_map(|row| accounts.display_profile(row))
                    .collect()
            };
            response["account_profiles"] = serde_json::json!(profiles);
            Ok(response)
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = query;
        Err(unavailable())
    }
}

/// Additive list filters. Absent filters preserve the historical behaviour
/// (the whole ordered list); any filter/paging trigger switches `accounts` to
/// the matching page while `matched_ids` always carries every match so the UI
/// can drive "select all" across pages.
#[derive(Default, Deserialize)]
pub(crate) struct ListQuery {
    #[serde(default)]
    pub(crate) provider: Option<String>,
    #[serde(default)]
    pub(crate) status: Option<String>,
    #[serde(default)]
    pub(crate) q: Option<String>,
    #[serde(default)]
    pub(crate) limit: Option<usize>,
    #[serde(default)]
    pub(crate) offset: Option<usize>,
}

#[cfg(feature = "sqlite-kv")]
fn list_view(
    rows: &[crate::plugin_package::provider_accounts::AccountView],
    query: &ListQuery,
    profiles: &[provider_accounts::AccountDisplayProfile],
) -> Value {
    let (matched_ids, total) = filter_accounts(rows, query, profiles);
    let has_filter = has_filter(query);
    let paged = has_filter || query.limit.is_some() || query.offset.is_some();
    if !paged {
        return serde_json::json!({
            "accounts": rows,
            "matched_ids": matched_ids,
            "total": rows.len(),
            "page_size": rows.len(),
            "offset": 0,
            "filtered": false,
            "summary": summary_view(&rows.iter().collect::<Vec<_>>()),
        });
    }
    let size = query.limit.unwrap_or(50).clamp(1, 200);
    let offset = if total == 0 {
        0
    } else {
        query.offset.unwrap_or(0).min((total - 1) / size * size)
    };
    let wanted: std::collections::HashSet<&str> = matched_ids
        .iter()
        .skip(offset)
        .take(size)
        .copied()
        .collect();
    let page: Vec<&crate::plugin_package::provider_accounts::AccountView> = rows
        .iter()
        .filter(|row| wanted.contains(row.id()))
        .collect();
    let matched_rows: Vec<&crate::plugin_package::provider_accounts::AccountView> = rows
        .iter()
        .filter(|row| matched_ids.iter().any(|id| *id == row.id()))
        .collect();
    serde_json::json!({
        "accounts": page,
        "matched_ids": matched_ids,
        "total": total,
        "page_size": size,
        "offset": offset,
        "filtered": true,
        "summary": summary_view(&matched_rows),
    })
}

#[cfg(feature = "sqlite-kv")]
fn has_filter(query: &ListQuery) -> bool {
    let non_empty = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .is_some_and(|v| !v.is_empty() && v != "all")
    };
    non_empty(&query.q) || non_empty(&query.provider) || non_empty(&query.status)
}

#[cfg(feature = "sqlite-kv")]
fn status_label(status: crate::plugin_package::provider_accounts::Status) -> &'static str {
    use crate::plugin_package::provider_accounts::Status;
    match status {
        Status::Active => "active",
        Status::Disabled => "disabled",
        Status::PendingLogin => "pending_login",
        Status::Revoked => "revoked",
    }
}

/// Pure filter: returns `(matched ids in display order, total)`.
#[cfg(feature = "sqlite-kv")]
fn filter_accounts<'a>(
    rows: &'a [crate::plugin_package::provider_accounts::AccountView],
    query: &ListQuery,
    profiles: &[provider_accounts::AccountDisplayProfile],
) -> (Vec<&'a str>, usize) {
    use crate::plugin_package::provider_accounts::AccountView;
    let provider_filter = query
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let status_filter = query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let keyword = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let matched: Vec<&AccountView> = rows
        .iter()
        .filter(|account| {
            provider_filter.is_none_or(|provider| account.provider() == provider)
                && status_filter.is_none_or(|status| status == status_label(account.status()))
                && keyword.as_ref().is_none_or(|keyword| {
                    [
                        account.id(),
                        account.provider(),
                        status_label(account.status()),
                        account.label().unwrap_or_default(),
                    ]
                    .iter()
                    .any(|field| field.to_lowercase().contains(keyword))
                        || profiles
                            .iter()
                            .any(|profile| profile.matches_keyword(account, keyword))
                })
        })
        .collect();
    let ids = matched.iter().map(|row| row.id()).collect();
    (ids, matched.len())
}

/// Filtered id selection across the whole matched set (A2A
/// `POST /api/accounts/selection`): same query shape as the list but returns
/// only `ids` + `total`, never account records.
pub(crate) async fn selection(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let query: ListQuery = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            let rows = accounts.list(now_ms())?;
            let profiles: Vec<_> = if query.q.as_deref().is_some_and(|q| !q.trim().is_empty()) {
                rows.iter()
                    .filter_map(|row| accounts.display_profile(row))
                    .collect()
            } else {
                Vec::new()
            };
            let page = list_view(
                &rows,
                &ListQuery {
                    limit: Some(200),
                    offset: Some(0),
                    ..query
                },
                &profiles,
            );
            Ok(serde_json::json!({
                "ids": page["matched_ids"].clone(),
                "total": page["total"].clone(),
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

pub(crate) async fn get(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        run(state, move |accounts| {
            let account = accounts.get(&id, now_ms())?;
            // Cached balance is optional: a damaged receipt must not make the
            // actual account record inaccessible.
            let receipt = store
                .get::<UsageReceipt>(&usage_receipt_key(account.id()))
                .unwrap_or_else(|_| {
                    tracing::warn!("provider account usage snapshot unavailable");
                    None
                })
                .filter(|receipt| {
                    account.status() == provider_accounts::Status::Active
                        && account.credential_present()
                        && receipt.generation == account.generation()
                });
            let window_readings = receipt
                .as_ref()
                .and_then(|summary| {
                    store
                        .get::<window_readings::WindowReceipt>(&window_readings::key(account.id()))
                        .ok()
                        .flatten()
                        .map(|record| record.matching(summary))
                })
                .unwrap_or_default();
            let body_count = |scope| {
                crate::bridge::logical_accounts::count(
                    account.tenant_id(),
                    account.id(),
                    account.generation(),
                    scope,
                )
            };
            let chat_scope = crate::bridge::logical_accounts::CHAT_SCOPE;
            let responses_scope = "openai_responses_native_winner_body";
            let messages_scope = "anthropic_messages_native_winner_body";
            Ok(
                serde_json::json!({"account": account, "account_profile": accounts.display_profile(&account), "usage_snapshot": receipt, "window_readings": window_readings,
                    "local_native_chat_winner_bodies": {"scope": chat_scope,
                        "local_instance_only": true, "count": body_count(chat_scope)},
                    "local_native_responses_winner_bodies": {"scope": responses_scope,
                        "local_instance_only": true, "count": body_count(responses_scope)},
                    "local_native_messages_winner_bodies": {"scope": messages_scope,
                        "local_instance_only": true, "count": body_count(messages_scope)}
                }),
            )
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

/// 一个账号最近一轮用量读数（对外形状）。
#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Debug, PartialEq, Serialize)]
struct UsageSnapshotRow {
    account_id: String,
    provider: String,
    supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    /// 有界字段：余额 / 单位 / 代次 / 检查时间。**不伪造读数**——不支持或没查到就留空。
    fields: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    daily_usage: Option<Value>,
}

/// 从落盘回执里挑出「最近一轮」并投影成对外形状。
///
/// 「一轮」按回执的 `started_at_ms` 分组：定时任务与手动批量查询会给同一轮里
/// 每个账号各写一条回执（`usage_receipt_key(account)` 一条一 key），同一轮的
/// 时间戳相同。取 `max(started_at_ms)` 那一组，`at` 就是这一轮的开始时间；
/// **一条回执都没有就 `at: null, results: []`**，不拿当前时间冒充。
///
/// 纯函数（只读入参、不碰 store），handler 与单测共用：单测因此不需要造
/// sqlite/scheduler，也不会去查上游。
#[cfg(feature = "sqlite-kv")]
fn latest_usage_round(
    rows: Vec<(String, String, UsageReceipt)>,
    account_id: Option<&str>,
) -> (Option<u64>, Vec<UsageSnapshotRow>) {
    let Some(at) = rows.iter().map(|(_, _, row)| row.started_at_ms).max() else {
        return (None, Vec::new());
    };
    if at == 0 {
        // `started_at_ms == 0` 是定时任务探测/未记录起点的回执
        // （`UsageReceipt::project(_, 0, 0, _)`），不是一轮真实查询：
        // 绝不把它当「最近一轮」。
        return (None, Vec::new());
    }
    let mut results: Vec<UsageSnapshotRow> = rows
        .into_iter()
        .filter(|(_, _, row)| row.started_at_ms == at)
        .filter(|(id, _, _)| account_id.is_none_or(|wanted| id == wanted))
        .map(|(id, provider, row)| {
            let mut fields = serde_json::Map::new();
            if let Some(balance) = row.balance {
                fields.insert("balance".to_owned(), Value::Number(balance));
            }
            if let Some(unit) = row.unit {
                fields.insert("unit".to_owned(), Value::String(unit));
            }
            fields.insert("checked_at".to_owned(), Value::from(row.checked_at_ms));
            fields.insert("generation".to_owned(), Value::from(row.generation));
            UsageSnapshotRow {
                account_id: id,
                provider,
                supported: row.supported,
                reason: row.reason,
                fields: Value::Object(fields),
                daily_usage: None,
            }
        })
        .collect();
    results.sort_by(|a, b| a.account_id.cmp(&b.account_id));
    (Some(at), results)
}

// A bounded inert projection, deliberately separate from account/credential and billing data.
// One overwriteable key per enrolled account, never per query or generation.
#[cfg(feature = "sqlite-kv")]
fn usage_receipt_key(id: &str) -> String {
    format!("plugin:provider-account-usage-receipt:v1:{id}")
}
#[cfg(feature = "sqlite-kv")]
#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct UsageReceipt {
    generation: u64,
    started_at_ms: u64,
    checked_at_ms: u64,
    supported: bool,
    reason: Option<String>,
    balance: Option<serde_json::Number>,
    unit: Option<String>,
}
#[cfg(feature = "sqlite-kv")]
impl UsageReceipt {
    fn project(generation: u64, started_at_ms: u64, checked_at_ms: u64, row: &Value) -> Self {
        let supported = row["supported"].as_bool() == Some(true);
        let usage = &row["usage"];
        // Never infer total remaining from separate windows/wallets, or store an
        // arbitrary provider-controlled label, nested JSON, message or user info.
        let balance = if supported {
            usage["available"]
                .as_number()
                .or_else(|| usage["balance"].as_number())
                .or_else(|| usage["totalLeft"].as_number())
                .cloned()
        } else {
            None
        };
        let unit = usage["unit"]
            .as_str()
            .filter(|u| {
                balance.is_some()
                    && matches!(
                        *u,
                        "积分"
                            | "credits"
                            | "tokens"
                            | "points"
                            | "USD"
                            | "CNY"
                            | "EUR"
                            | "$"
                            | "¥"
                            | "元"
                    )
            })
            .map(str::to_owned);
        let reason = (!supported).then(|| {
            match row["reason"].as_str() {
                Some("account_not_active") => "account_not_active",
                Some("runner_unavailable") => "runner_unavailable",
                Some("provider_usage_query_unsupported") => "provider_usage_query_unsupported",
                Some("timeout") => "timeout",
                _ => "query_failed",
            }
            .to_owned()
        });
        Self {
            generation,
            started_at_ms,
            checked_at_ms,
            supported,
            reason,
            balance,
            unit,
        }
    }
    fn newer_than(&self, other: &Self) -> bool {
        (self.generation, self.started_at_ms, self.checked_at_ms)
            > (other.generation, other.started_at_ms, other.checked_at_ms)
    }
}

#[cfg(feature = "sqlite-kv")]
enum UsageRead {
    Interactive,
    SingleAttempt,
}
#[cfg(feature = "sqlite-kv")]
impl UsageRead {
    fn attempts(&self, retries: u32) -> u64 {
        match self {
            Self::Interactive => u64::from(retries.min(10)) + 1,
            Self::SingleAttempt => 1,
        }
    }
}

#[cfg(feature = "sqlite-kv")]
async fn query_single_account_usage(
    store: &crate::storage::FileStore,
    account: &crate::plugin_package::provider_accounts::AccountView,
    mode: UsageRead,
) -> Value {
    use std::time::Duration;

    use crate::plugin_package::provider_accounts::runtime_stats;
    use crate::plugin_package::provider_accounts::Status;
    use crate::plugin_runtime::auth::METHOD_USAGE_QUERY;
    use crate::plugin_runtime::{
        global_registry, invoke_provider_checkin_readonly, ProviderAuthBinding, ProviderAuthCall,
    };

    if account.status() != Status::Active || !account.credential_present() {
        return serde_json::json!({
            "account_id": account.id(),
            "provider": account.provider(),
            "supported": false,
            "reason": "account_not_active",
        });
    }
    let lock = account.source_lock();
    let Ok(lease) = global_registry().acquire(lock.id()) else {
        return serde_json::json!({
            "account_id": account.id(),
            "provider": account.provider(),
            "supported": false,
            "reason": "runner_unavailable",
        });
    };
    let digest_ok = lease
        .package_digest()
        .is_some_and(|digest| digest.eq_ignore_ascii_case(lock.archive_sha256()));
    if !lease.family().is_wasm_provider() || lease.version() != lock.version() || !digest_ok {
        return serde_json::json!({
            "account_id": account.id(),
            "provider": account.provider(),
            "supported": false,
            "reason": "runner_unavailable",
        });
    }
    let q = account.usage_query_settings();
    let timeout = Duration::from_secs(q.timeout_seconds.clamp(5, 120));
    let max_attempts = mode.attempts(q.retries);
    let mut params = serde_json::json!({ "account": account.id() });
    if let Some(dst) = params.as_object_mut() {
        let bq = account.balance_query_settings();
        if let Some(scheme) = bq.scheme.as_deref().filter(|s| !s.is_empty()) {
            dst.insert("scheme".to_owned(), Value::String(scheme.to_owned()));
        }
        if let Some(uid) = bq.user_id.as_deref().filter(|s| !s.is_empty()) {
            dst.insert("userId".to_owned(), Value::String(uid.to_owned()));
        }
        if let Some(uname) = bq.username.as_deref().filter(|s| !s.is_empty()) {
            dst.insert("username".to_owned(), Value::String(uname.to_owned()));
        }
    }
    let data_dir = crate::crypto::secret::data_dir();
    if let Some(secrets) = crate::plugin_package::provider_accounts::settings::balance_secret_values(
        store,
        &data_dir,
        account.id(),
        account.tenant_id(),
    ) {
        if let (Some(dst), Some(src)) = (params.as_object_mut(), secrets.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
    }

    let mut last_value: Option<Value> = None;
    for attempt in 0..max_attempts {
        let attempt_start_ms = now_ms();
        let binding = ProviderAuthBinding {
            tenant_id: account.tenant_id().to_owned(),
            account_id: account.id().to_owned(),
            account_generation: account.generation(),
            plugin_id: lock.id().to_owned(),
            plugin_version: lock.version().to_owned(),
            package_sha256: Some(lock.archive_sha256().to_owned()),
            source_lock: None,
        };
        let call = ProviderAuthCall::new(binding, METHOD_USAGE_QUERY, params.clone(), timeout);
        match invoke_provider_checkin_readonly(&lease, call).await {
            Ok(outcome) => {
                let usage = &outcome.result["usage"];
                let balance = usage["available"]
                    .as_f64()
                    .or_else(|| usage["balance"].as_f64())
                    .or_else(|| usage["totalLeft"].as_f64());
                if let Some(b) = balance.filter(|v| v.is_finite()) {
                    let unit = usage["unit"].as_str().unwrap_or("");
                    let _ = runtime_stats::record_balance_sample(
                        store,
                        account.id(),
                        now_ms(),
                        b,
                        unit,
                        usage,
                    );
                }
                let mut row = serde_json::json!({
                    "account_id": account.id(),
                    "provider": account.provider(),
                    "supported": true,
                    "usage": outcome.result,
                    "attempt": attempt + 1,
                });
                let summary =
                    UsageReceipt::project(account.generation(), attempt_start_ms, now_ms(), &row);
                if let Some(daily) = window_readings::daily_usage(
                    &row["usage"],
                    account.id(),
                    account.tenant_id(),
                    account.provider(),
                    &summary,
                ) {
                    row["daily_usage"] = daily;
                }
                return row;
            }
            Err(failure) => {
                let reason = match failure.code.as_str() {
                    "unsupported" | "no_method" | "method_not_found" => {
                        "provider_usage_query_unsupported"
                    }
                    other => other,
                };
                last_value = Some(serde_json::json!({
                    "account_id": account.id(),
                    "provider": account.provider(),
                    "supported": false,
                    "reason": reason,
                    "message": failure.message,
                    "attempt": attempt + 1,
                }));
                if reason == "provider_usage_query_unsupported" {
                    break;
                }
                if attempt + 1 < max_attempts {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }
    last_value.unwrap_or_else(|| {
        serde_json::json!({
            "account_id": account.id(),
            "provider": account.provider(),
            "supported": false,
            "reason": "query_failed",
        })
    })
}

/// Provider-account balance/usage query (batch form).
///
/// Queries each active account through its pinned provider runner's read-only
/// `usage.query` method (bounded concurrency). Never fabricates a 0 balance
/// when no runner is attached or the provider does not support usage queries.
pub(crate) async fn usage(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use std::sync::Arc;
        use std::time::Duration;

        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let rows = tokio::task::spawn_blocking(move || {
            ProviderAccounts::new(&store, data_dir)?.list(now_ms())
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| registry_error(&error))?;
        let account_count = rows.len();
        let receipt_store = state.alert_store.clone();
        let semaphore = Arc::new(tokio::sync::Semaphore::new(4));
        let mut results_by_id: std::collections::HashMap<String, Value> =
            std::collections::HashMap::with_capacity(account_count);
        let pending_meta: Vec<(String, String)> = rows
            .iter()
            .map(|a| (a.id().to_owned(), a.provider().to_owned()))
            .collect();
        let mut tasks = futures::stream::FuturesUnordered::new();
        // 同一轮批量查询共享一个开始时刻：快照按 `started_at_ms` 分组，这一
        // 组就是「最近一轮」，各账号的 `checked_at_ms` 各自不同。
        let round_started_ms = now_ms();
        for account in rows {
            let semaphore = semaphore.clone();
            let receipt_store = receipt_store.clone();
            let outer_timeout = {
                let q = account.usage_query_settings();
                Duration::from_secs(
                    (q.timeout_seconds * UsageRead::Interactive.attempts(q.retries) + 5).min(150),
                )
            };
            tasks.push(async move {
                let _permit = semaphore.acquire_owned().await.ok();
                let id = account.id().to_owned();
                let provider = account.provider().to_owned();
                let value = match tokio::time::timeout(
                    outer_timeout,
                    query_single_account_usage(&receipt_store, &account, UsageRead::Interactive),
                )
                .await
                {
                    Ok(value) => value,
                    Err(_) => serde_json::json!({
                        "account_id": id,
                        "provider": provider,
                        "supported": false,
                        "reason": "timeout",
                    }),
                };
                // 落盘本轮读数，使快照/今日消耗/余额列看到同一次真实查询。
                save_usage_receipt(&receipt_store, &account, round_started_ms, now_ms(), &value);
                (id, value)
            });
        }
        let deadline = tokio::time::sleep(Duration::from_secs(30));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                next = futures::StreamExt::next(&mut tasks) => {
                    match next {
                        Some((id, value)) => {
                            results_by_id.insert(id, value);
                        }
                        None => break,
                    }
                }
                _ = &mut deadline => break,
            }
        }
        let results: Vec<Value> = pending_meta
            .into_iter()
            .map(|(id, provider)| {
                results_by_id.remove(&id).unwrap_or_else(|| {
                    serde_json::json!({
                        "account_id": id,
                        "provider": provider,
                        "supported": false,
                        "reason": "timeout",
                    })
                })
            })
            .collect();
        let supported_count = results
            .iter()
            .filter(|item| item.get("supported").and_then(Value::as_bool) == Some(true))
            .count();
        if supported_count > 0 {
            ok_data(serde_json::json!({
                "supported": true,
                "account_count": account_count,
                "supported_count": supported_count,
                "results": results,
            }))
        } else {
            let reason = if results.iter().any(|item| {
                item.get("reason").and_then(Value::as_str)
                    == Some("provider_usage_query_unsupported")
            }) {
                "provider_usage_query_unsupported"
            } else {
                results
                    .iter()
                    .find_map(|item| item.get("reason").and_then(Value::as_str))
                    .unwrap_or("provider_usage_query_unsupported")
            };
            ok_data(serde_json::json!({
                "supported": false,
                "reason": reason,
                "account_count": account_count,
                "results": results,
            }))
        }
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

/// Read saved observations only. Never invoke the provider from history.
pub(crate) async fn account_usage_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    let actor = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        run(state, move |accounts| {
            let now = now_ms();
            let account = accounts.get(&id, now)?;
            let mut records = Vec::new();
            if account.credential_present() && account.status() == provider_accounts::Status::Active
            {
                for slot in 0..daily_history::DAYS {
                    if let Some(row) = store.get::<Value>(&daily_history::key(&id, slot))? {
                        if daily_history::matches(
                            &row,
                            &id,
                            account.tenant_id(),
                            account.provider(),
                            account.generation(),
                            now,
                            slot,
                        ) {
                            records.push(row);
                        }
                    }
                }
                // A pre-upgrade installation may already have one validated
                // daily reading in its v1 companion; expose it without migration.
                if let Some(summary) = store.get::<UsageReceipt>(&usage_receipt_key(&id))? {
                    if let Some(detail) =
                        store.get::<window_readings::WindowReceipt>(&window_readings::key(&id))?
                    {
                        if let Some(row) = detail.daily(
                            &id,
                            account.tenant_id(),
                            account.provider(),
                            account.generation(),
                            &summary,
                        ) {
                            let slot = daily_history::slot(summary.checked_at_ms);
                            if daily_history::matches(
                                &row,
                                &id,
                                account.tenant_id(),
                                account.provider(),
                                account.generation(),
                                now,
                                slot,
                            ) {
                                daily_history::merge(&mut records, row);
                            }
                        }
                    }
                }
                for row in usage_jobs::recent_daily(&store, &account, &actor, now)? {
                    daily_history::merge(&mut records, row);
                }
                records.sort_by_key(|row| std::cmp::Reverse(row["checked_at_ms"].as_u64()));
            }
            let current = accounts.get(&id, now_ms())?;
            anyhow::ensure!(
                current.generation() == account.generation()
                    && current.tenant_id() == account.tenant_id()
                    && current.provider() == account.provider()
                    && current.credential_present() == account.credential_present()
                    && current.status() == account.status()
                    && current.usage_revision() == account.usage_revision()
                    && current.dispatch_eligible() == account.dispatch_eligible(),
                "account changed while reading usage history"
            );
            Ok(
                serde_json::json!({"account_id":account.id(), "tenant_id":account.tenant_id(),
                "provider":account.provider(), "generation":account.generation(), "records":records,
                "retention_days":daily_history::DAYS,"job_receipt_retention_ms": usage_jobs::JOB_RECEIPT_RETENTION_MS}),
            )
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, actor);
        Err(unavailable())
    }
}

/// Per-account balance/usage query through the pinned provider runner's
/// read-only `usage.query` method; returns explicit `supported: false` when
/// no runner is ready or the provider does not expose usage queries.
pub(crate) async fn account_usage(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let account = tokio::task::spawn_blocking(move || {
            ProviderAccounts::new(&store, data_dir)?.get(&id, now_ms())
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| registry_error(&error))?;
        let started = now_ms();
        let mut result = query_single_account_usage(
            state.alert_store.as_ref(),
            &account,
            UsageRead::Interactive,
        )
        .await;
        let receipt = UsageReceipt::project(account.generation(), started, now_ms(), &result);
        let store = state.alert_store.clone();
        let generation = account.generation();
        let account_id = account.id().to_owned();
        let windows = window_readings::project(&result);
        let daily = window_readings::daily_usage(
            &result["usage"],
            account.id(),
            account.tenant_id(),
            account.provider(),
            &receipt,
        );
        result["window_readings"] = serde_json::json!(&windows);
        let persist_id = account_id.clone();
        // Never retry the upstream request on a persistence failure. A newer
        // generation or later-started query always wins the receipt slot.
        let saved = run_value(state.clone(), move |accounts| {
            let current = accounts.get(&persist_id, now_ms())?;
            if current.status() != provider_accounts::Status::Active
                || !current.credential_present()
                || current.generation() != generation
            {
                return Ok(Value::Null);
            }
            let winner = daily_history::save(&store, &persist_id, receipt, windows, daily)?;
            Ok(serde_json::to_value(winner)?)
        })
        .await;
        let snapshot = saved
            .ok()
            .filter(|value| value["generation"].as_u64() == Some(generation));
        result["snapshot_saved"] = Value::Bool(
            snapshot
                .as_ref()
                .is_some_and(|row| row["started_at_ms"].as_u64() == Some(started)),
        );
        result["usage_snapshot"] = snapshot.unwrap_or(Value::Null);
        let burn = crate::plugin_package::provider_accounts::runtime_stats::daily_burn_summary(
            state.alert_store.as_ref(),
            &account_id,
            now_ms(),
        );
        result["dailyBurn"] = burn.clone().unwrap_or(Value::Null);
        result["daily_burn"] = burn.unwrap_or(Value::Null);
        ok_data(result)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = id;
        Err(unavailable())
    }
}

/// `GET /api/plugins/provider-accounts/usage/snapshot` — 最近一轮用量查询落盘的
/// 每账号读数（可选 `?account_id=<uuid>` 过滤）。
///
/// 只读已落盘回执，**不重复调上游**；没有快照时明确 `at: null, results: []`。
#[cfg(feature = "sqlite-kv")]
pub(crate) async fn usage_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<UsageSnapshotQuery>,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let wanted = query
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        if let Some(id) = wanted.as_deref() {
            if !provider_accounts::canonical_id(id) {
                return Err(error_response(
                    "Invalid plugin provider account input",
                    StatusCode::BAD_REQUEST,
                ));
            }
        }
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let (at, results) = tokio::task::spawn_blocking(move || {
            let accounts = ProviderAccounts::new(&store, data_dir)?;
            let rows = accounts.list(now_ms())?;
            // 只认「仍持有这一代凭据」的在用账号的回执，与单账号读路径同口径
            // （`get` 里那条 generation 过滤）；损坏的回执只丢这一条，不因为
            // 一个账号的缓存坏了让整份快照不可读。
            let receipts: Vec<(String, String, UsageReceipt)> = rows
                .iter()
                .filter(|account| wanted.as_deref().is_none_or(|id| account.id() == id))
                .filter_map(|account| {
                    let key = usage_receipt_key(account.id());
                    let receipt = store.get::<UsageReceipt>(&key).ok().flatten()?;
                    (receipt.generation == account.generation()).then(|| {
                        (
                            account.id().to_owned(),
                            account.provider().to_owned(),
                            receipt,
                        )
                    })
                })
                .collect();
            let latest = receipts.iter().map(|(_, _, r)| r.started_at_ms).max();
            let scopes: std::collections::HashMap<_, _> = rows
                .iter()
                .filter(|a| {
                    a.status() == provider_accounts::Status::Active && a.credential_present()
                })
                .map(|a| (a.id(), a))
                .collect();
            let mut daily = std::collections::HashMap::new();
            for (id, _, summary) in &receipts {
                if Some(summary.started_at_ms) == latest
                    && summary.started_at_ms > 0
                    && summary.supported
                {
                    if let Some(value) = scopes.get(id.as_str()).and_then(|account| {
                        store
                            .get::<window_readings::WindowReceipt>(&window_readings::key(id))
                            .ok()
                            .flatten()
                            .and_then(|w| {
                                w.daily(
                                    account.id(),
                                    account.tenant_id(),
                                    account.provider(),
                                    account.generation(),
                                    summary,
                                )
                            })
                    }) {
                        daily.insert(id.clone(), value);
                    }
                }
            }
            let (at, mut items) = latest_usage_round(receipts, wanted.as_deref());
            for row in &mut items {
                row.daily_usage = daily.remove(&row.account_id);
            }
            Ok::<_, anyhow::Error>((at, items))
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| registry_error(&error))?;
        ok_data(serde_json::json!({ "at": at, "results": results }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = query;
        Err(unavailable())
    }
}

pub(crate) async fn create(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::settings::{
            AccountSettings, SettingsPatch, SETTINGS_KEYS,
        };
        use crate::plugin_package::provider_accounts::{
            CreateInput, CreateRequest, InitialDisplay,
        };

        let raw: Value = read_json(request, 64 * 1024).await?;
        let Some(raw_map) = raw.as_object() else {
            return Err(error_response(
                "Expected JSON object",
                StatusCode::BAD_REQUEST,
            ));
        };
        let mut label_value: Option<String> = match raw_map.get("label") {
            None => None,
            Some(Value::Null) => Some(String::new()),
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err(error_response(
                    "label must be a string or null",
                    StatusCode::BAD_REQUEST,
                ))
            }
        };
        let mut group_value: Option<String> = match raw_map.get("group") {
            None => None,
            Some(Value::Null) => Some(String::new()),
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err(error_response(
                    "group must be a string or null",
                    StatusCode::BAD_REQUEST,
                ))
            }
        };

        let mut base_map = raw_map.clone();
        let mut merged_settings = serde_json::Map::new();
        if let Some(settings_val) = raw_map.get("settings") {
            if !settings_val.is_null() {
                let Some(sm) = settings_val.as_object() else {
                    return Err(error_response(
                        "settings must be an object",
                        StatusCode::BAD_REQUEST,
                    ));
                };
                SettingsPatch::from_json_map(sm, false).map_err(|e| registry_error(&e))?;
                for (k, v) in sm {
                    if k == "label" && label_value.is_none() {
                        if let Some(ls) = v.as_str() {
                            label_value = Some(String::from(ls));
                        } else if v.is_null() {
                            label_value = Some(String::new());
                        }
                        continue;
                    }
                    if k == "group" && group_value.is_none() {
                        if let Some(gs) = v.as_str() {
                            group_value = Some(String::from(gs));
                        } else if v.is_null() {
                            group_value = Some(String::new());
                        }
                        continue;
                    }
                    merged_settings.insert(k.clone(), v.clone());
                }
            }
        }
        for key in SETTINGS_KEYS {
            if let Some(v) = raw_map.get(*key) {
                merged_settings.insert(key.to_string(), v.clone());
            }
            base_map.remove(*key);
        }
        base_map.remove("settings");
        base_map.remove("label");
        base_map.remove("group");
        for (name, val) in [("label", &label_value), ("group", &group_value)] {
            if let Some(v) = val.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                if v.chars().count() > 64 || v.chars().any(char::is_control) {
                    return Err(error_response(
                        &format!("{name} is too long or contains control characters"),
                        StatusCode::BAD_REQUEST,
                    ));
                }
            }
        }
        let settings_patch = SettingsPatch::from_json_map(&merged_settings, false)
            .map_err(|e| registry_error(&e))?;
        let request: CreateRequest =
            serde_json::from_value(Value::Object(base_map)).map_err(|_| {
                error_response(
                    "Invalid plugin provider account input",
                    StatusCode::BAD_REQUEST,
                )
            })?;
        let channel_id = request.channel_id.unwrap_or_default();
        let (provider, direct_plugin_binding) = if channel_id.is_empty() {
            let provider = request
                .provider
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            if provider.is_empty() {
                return Err(error_response(
                    "An installed provider plugin is required",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ));
            }
            let derived = installed_locks_for(&state, &provider).await?;
            if derived.is_empty() {
                return Err(error_response(
                    "Provider plugin is not installed",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ));
            }
            let recorded: Vec<PluginLock> = recorded_source_locks(&state)
                .await?
                .into_iter()
                .filter(|lock| lock.id() == provider)
                .collect();
            if !source_lock_authorized(&derived, &recorded, &request.source_lock) {
                return Err(error_response(
                    "Source evidence does not match the installed provider plugin",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ));
            }
            (provider, true)
        } else {
            let provider = channel_provider(&state, &channel_id)?;
            if let Some(explicit) = request.provider.as_deref().map(str::trim) {
                if !explicit.is_empty() && explicit != provider {
                    return Err(error_response(
                        "Provider does not match the plugin supply channel",
                        StatusCode::UNPROCESSABLE_ENTITY,
                    ));
                }
            }
            (provider, false)
        };
        let expected_pre_enroll_revision = request.expected_pre_enroll_revision;
        let input = CreateInput {
            tenant_id: request.tenant_id,
            channel_id,
            provider,
            source_lock: request.source_lock,
            pre_enroll_account_id: request.pre_enroll_account_id,
        };
        run(state, move |accounts| {
            // Validate initial settings BEFORE creating so invalid proxy or
            // field values never leave a half-configured account behind.
            if !settings_patch.is_empty() {
                accounts.prepare_settings_patch(&AccountSettings::default(), &settings_patch)?;
            }
            // Write label/group atomically inside the initial revision instead of
            // a follow-up PATCH that would bump revision from 1 to 2.
            let created = accounts.create_gated(
                input,
                expected_pre_enroll_revision,
                actor.clone(),
                now_ms(),
                direct_plugin_binding,
                InitialDisplay {
                    label: label_value,
                    group: group_value,
                },
            )?;
            let account = if !settings_patch.is_empty() {
                accounts.apply_account_patch(
                    created.tenant_id(),
                    created.id(),
                    created.usage_revision(),
                    actor,
                    None,
                    None,
                    settings_patch,
                    now_ms(),
                )?
            } else {
                created
            };
            Ok(serde_json::json!({ "account": account }))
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
            let provider = if account.channel_id().is_empty() {
                account.provider().to_owned()
            } else {
                channel_provider(&channel_state, account.channel_id())
                    .map_err(|_| provider_accounts::Refusal::Conflict)?
            };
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
            StepAction::SmsChangePhone => LoginAction::SmsChangePhone,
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
                captcha: input.captcha,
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

pub(crate) async fn rpm_policy(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Input {
            expected_account_revision: u64,
            expected_policy_revision: u64,
            max_rpm: u16,
        }
        let update = if request.method() == axum::http::Method::PUT {
            let i: Input = read_json(request, 2048).await?;
            Some((
                i.expected_account_revision,
                i.expected_policy_revision,
                i.max_rpm,
            ))
        } else {
            None
        };
        run(state, move |accounts| {
            accounts.rpm_policy(&id, update, actor)
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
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
        // `renew_flow` mutates the book; run it on the handler's own tokio
        // runtime (never inside spawn_blocking) so the shared worker permit
        // is released once the flow settles.
        let accounts =
            ProviderAccounts::new(&store, data_dir).map_err(|error| registry_error(&error))?;
        let tenant = accounts
            .tenant_of(&id)
            .map_err(|error| registry_error(&error))?;
        let action = ActionInput {
            expected_revision,
            actor,
        };
        let value = match accounts
            .renew_flow(&tenant, &id, action, driver, options)
            .await
        {
            Ok(account) => serde_json::json!({ "account": account }),
            Err(error) => return Err(flow_failure(error)),
        };
        ok_data(value)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, id);
        Err(unavailable())
    }
}

// ─── POST /api/plugins/provider-accounts/:id/refresh ──────────────────────
//
// A2A's "refresh token" is the same upstream credential renewal AIGX calls
// "renew". Refreshing a single account is the existing renew flow, so both
// verbs share one handler (callers pick whichever name matches the UI copy).

pub(crate) async fn refresh(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    renew(State(state), Path(id), request).await
}

// ─── POST /api/plugins/provider-accounts/refresh-expiring ────────────────
//
// Batch renewal of every ACTIVE account whose credential has expired or is
// about to (no pending login session, driver ready). Each account carries its
// own revision fence; a per-row failure never aborts the rest. Without a
// login driver nothing can be refreshed, so the whole call reports
// runner_unavailable rather than a misleading "0 refreshed".

#[cfg(feature = "sqlite-kv")]
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RefreshExpiringRequest {
    /// Accounts whose credential expires within this many milliseconds are
    /// considered "expiring". Defaults to 24h, clamped to [1min, 30d].
    #[serde(default)]
    window_ms: Option<u64>,
}

pub(crate) async fn refresh_expiring(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RefreshExpiringRequest = read_json_optional(request, 1024).await?;
        let window = input
            .window_ms
            .unwrap_or(24 * 60 * 60 * 1000)
            .clamp(60_000, 30 * 24 * 60 * 60 * 1000);
        let Some(driver) = provider_accounts::login_driver() else {
            return Err(runner_unavailable());
        };
        let list = run_value(state.clone(), move |accounts| {
            let now = now_ms();
            let rows: Vec<Value> = accounts
                .list(now)?
                .iter()
                .filter(|account| account.status() == provider_accounts::Status::Active)
                .filter(|account| account.credential_present())
                .filter(|account| account.login_session().is_none())
                .filter(|account| {
                    account
                        .credential_expires_at_ms()
                        .is_some_and(|expires| expires <= now.saturating_add(window))
                })
                .map(|account| {
                    serde_json::json!({
                        "id": account.id(),
                        "revision": account.usage_revision(),
                    })
                })
                .collect();
            Ok(serde_json::json!({ "targets": rows }))
        })
        .await?;
        let targets: Vec<(String, u64)> = list["targets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                Some((
                    row.get("id")?.as_str()?.to_owned(),
                    row.get("revision")?.as_u64()?,
                ))
            })
            .collect();
        let mut rows = Vec::with_capacity(targets.len());
        for (id, revision) in targets {
            let (status, Json(mut body)) =
                renew_one(&state, &id, revision, &actor, driver.clone()).await;
            if status.is_success() {
                body["id"] = serde_json::json!(id);
                body["ok"] = serde_json::json!(true);
                rows.push(body);
                continue;
            }
            let error = body
                .get("blockers")
                .and_then(Value::as_array)
                .and_then(|list| list.first())
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("http_{}", status.as_u16()));
            rows.push(serde_json::json!({
                "id": id, "ok": false, "error": error,
            }));
        }
        let refreshed = rows
            .iter()
            .filter(|row| row.get("ok").and_then(Value::as_bool) == Some(true))
            .count();
        let failed = rows.len() - refreshed;
        ok_data(serde_json::json!({
            "results": rows,
            "candidates": refreshed + failed,
            "refreshed": refreshed,
            "failed": failed,
            "window_ms": window,
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(unavailable())
    }
}

/// Single-account renew + error mapping, shared by the `renew`, `refresh` and
/// `refresh-expiring` handlers. Always returns `(StatusCode, Json<Value>)`;
/// success carries `{account}` in `data`.
#[cfg(feature = "sqlite-kv")]
async fn renew_one(
    state: &AppState,
    id: &str,
    expected_revision: u64,
    actor: &str,
    driver: std::sync::Arc<dyn crate::plugin_package::provider_accounts::ProviderLoginDriver>,
) -> (StatusCode, Json<Value>) {
    let store = state.alert_store.clone();
    let data_dir = crate::crypto::secret::data_dir();
    let id = id.to_owned();
    let actor = actor.to_owned();
    let accounts = match ProviderAccounts::new(&store, data_dir) {
        Ok(accounts) => accounts,
        Err(error) => return registry_error(&error),
    };
    let tenant = match accounts.tenant_of(&id) {
        Ok(tenant) => tenant,
        Err(error) => return registry_error(&error),
    };
    let action = ActionInput {
        expected_revision,
        actor,
    };
    let options = FlowOptions {
        now_ms: now_ms(),
        timeout: FLOW_DRIVER_TIMEOUT,
    };
    match accounts
        .renew_flow(&tenant, &id, action, driver, options)
        .await
    {
        Ok(account) => (
            StatusCode::OK,
            Json(serde_json::json!({ "account": account })),
        ),
        Err(error) => flow_failure(error),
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

#[cfg(feature = "sqlite-kv")]
async fn resolve_provider_lock(
    state: &AppState,
    provider: &str,
) -> Result<
    Option<crate::plugin_package::source_match::source_locks::Lock>,
    (StatusCode, Json<Value>),
> {
    use crate::plugin_package::source_match::source_locks;

    let installs =
        super::center::call_registry(state, None, |registry| registry.list_installs()).await?;
    let store = state.alert_store.clone();
    let provider_owned = provider.to_owned();
    let recorded_locks = tokio::task::spawn_blocking(move || source_locks::list(store.as_ref()))
        .await
        .map_err(|_| {
            error_response(
                "Could not load plugin source locks",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?
        .map_err(|error| create_options_error(&error))?;

    for install in &installs {
        if install.plugin_id != provider_owned {
            continue;
        }
        if installed_provider_record(install).is_none() {
            continue;
        }
        let derived = installed_plugin_locks(install);
        let merged = merge_plugin_locks(
            derived,
            recorded_locks
                .iter()
                .filter(|lock| lock.id() == provider_owned)
                .cloned(),
        );
        if let Some(lock) = merged.into_iter().next() {
            return Ok(Some(lock));
        }
    }
    Ok(None)
}

/// GET /api/plugins/provider-accounts/login-methods?provider=...&locale=...
pub(crate) async fn login_methods_by_provider(
    State(state): State<AppState>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let provider = params
            .get("provider")
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                error_response(
                    "provider query parameter is required",
                    StatusCode::BAD_REQUEST,
                )
            })?;
        let locale = params.get("locale").cloned();
        let Some(lock) = resolve_provider_lock(&state, &provider).await? else {
            return ok_data(serde_json::json!({
                "provider": provider,
                "has_installed_plugin": false,
                "methods": [],
            }));
        };
        let Some(driver) = provider_accounts::login_driver() else {
            return ok_data(serde_json::json!({
                "provider": provider,
                "has_installed_plugin": true,
                "methods": [],
                "unavailable_reason": "runner_unavailable",
            }));
        };
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        match ProviderAccounts::login_methods_for_provider(&provider, lock, locale, driver, options)
            .await
        {
            Ok(methods) => ok_data(serde_json::json!({
                "provider": provider,
                "has_installed_plugin": true,
                "methods": methods,
            })),
            Err(FlowError::DriverFailed {
                code: "unsupported",
            }) => ok_data(serde_json::json!({
                "provider": provider,
                "has_installed_plugin": true,
                "methods": [],
                "unavailable_reason": "legacy_login_fallback",
            })),
            Err(error) => Err(flow_failure(error)),
        }
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = params;
        Err(unavailable())
    }
}

/// POST /api/plugins/provider-accounts/login-prompts
pub(crate) async fn login_prompts(State(state): State<AppState>, request: Request) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PromptsRequest {
            provider: String,
            #[serde(alias = "method_index")]
            method_index: u64,
            #[serde(default)]
            inputs: std::collections::BTreeMap<String, String>,
            #[serde(default)]
            locale: Option<String>,
        }
        let input: PromptsRequest = read_json(request, 64 * 1024).await?;
        let provider = input.provider.trim().to_owned();
        if provider.is_empty() {
            return Err(error_response(
                "provider is required",
                StatusCode::BAD_REQUEST,
            ));
        }
        let Some(lock) = resolve_provider_lock(&state, &provider).await? else {
            return ok_data(serde_json::json!({ "prompts": [] }));
        };
        let Some(driver) = provider_accounts::login_driver() else {
            return Err(runner_unavailable());
        };
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let inputs_value = if input.inputs.is_empty() {
            Value::Null
        } else {
            serde_json::json!(input.inputs)
        };
        match ProviderAccounts::refresh_login_prompts_for_provider(
            &provider,
            lock,
            input.method_index,
            inputs_value,
            input.locale,
            driver,
            options,
        )
        .await
        {
            Ok(prompts) => ok_data(serde_json::json!({ "prompts": prompts })),
            Err(FlowError::DriverFailed {
                code: "unsupported",
            }) => ok_data(serde_json::json!({ "prompts": [] })),
            Err(error) => Err(flow_failure(error)),
        }
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = request;
        Err(unavailable())
    }
}

/// 批量导入已提取的 JSON 账号记录（供 `/api/plugins/provider-accounts/batch-import`
/// 和 `/api/import/zcode-switch` 复用）。
#[cfg(feature = "sqlite-kv")]
pub(crate) async fn import_records_batch(
    state: &AppState,
    actor: &str,
    provider: &str,
    records: Vec<Value>,
    label_prefix: &str,
    group: &str,
    other_provider_skipped: usize,
) -> Result<Value, (StatusCode, Json<Value>)> {
    use crate::plugin_package::provider_accounts::CreateInput;

    let Some(lock) = resolve_provider_lock(state, provider).await? else {
        return Err(error_response(
            "该提供商未安装可用插件，无法执行批量导入",
            StatusCode::BAD_REQUEST,
        ));
    };
    let Some(driver) = provider_accounts::login_driver() else {
        return Err(runner_unavailable());
    };
    let total = records.len();
    let mut added = 0usize;
    let updated = 0usize;
    let skipped = 0usize;
    let mut failed = 0usize;
    let mut errors: Vec<Value> = Vec::new();
    let mut accounts_out: Vec<Value> = Vec::new();

    for (index, record) in records.into_iter().enumerate() {
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let record_name = record
            .get("name")
            .or_else(|| record.get("label"))
            .or_else(|| record.get("email"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                if label_prefix.trim().is_empty() {
                    s.to_owned()
                } else {
                    format!("{}-{s}", label_prefix.trim())
                }
            })
            .unwrap_or_else(|| {
                if label_prefix.trim().is_empty() {
                    format!("{provider}-{}", index + 1)
                } else {
                    format!("{}-{}", label_prefix.trim(), index + 1)
                }
            });
        let content = match serde_json::to_string(&record) {
            Ok(text) => text,
            Err(error) => {
                failed += 1;
                errors.push(serde_json::json!({ "index": index, "name": record_name, "error": error.to_string() }));
                continue;
            }
        };
        let created = {
            let store_c = store.clone();
            let data_dir_c = data_dir.clone();
            let provider_c = provider.to_owned();
            let lock_c = lock.clone();
            let actor_c = actor.to_owned();
            let name_c = record_name.clone();
            let group_c = group.trim().to_owned();
            tokio::task::spawn_blocking(move || {
                let accounts = ProviderAccounts::new(store_c.as_ref(), data_dir_c)?;
                accounts.create_gated(
                    CreateInput {
                        tenant_id: None,
                        channel_id: String::new(),
                        provider: provider_c,
                        source_lock: lock_c,
                        pre_enroll_account_id: None,
                    },
                    None,
                    actor_c,
                    now_ms(),
                    true,
                    provider_accounts::InitialDisplay {
                        label: (!name_c.trim().is_empty()).then_some(name_c),
                        group: (!group_c.is_empty()).then_some(group_c),
                    },
                )
            })
            .await
            .map_err(|_| {
                error_response(
                    "batch import join failed",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            })?
        };
        let account = match created {
            Ok(acc) => acc,
            Err(error) => {
                failed += 1;
                errors.push(serde_json::json!({ "index": index, "name": record_name, "error": error.to_string() }));
                continue;
            }
        };
        let account_id = account.id().to_owned();
        let tenant = account.tenant_id().to_owned();
        let revision = account.usage_revision();
        let options = FlowOptions {
            now_ms: now_ms(),
            timeout: FLOW_DRIVER_TIMEOUT,
        };
        let import_result = async {
            let accounts = ProviderAccounts::new(&store, data_dir.clone())
                .map_err(|error| registry_error(&error))?;
            accounts
                .import_credential_flow(
                    &tenant,
                    &account_id,
                    ActionInput {
                        expected_revision: revision,
                        actor: actor.to_owned(),
                    },
                    ImportSource::FileText {
                        method_index: None,
                        content,
                        file_name: None,
                        bundle_password: None,
                        inputs: Value::Null,
                    },
                    driver.clone(),
                    options,
                )
                .await
                .map_err(flow_failure)
        }
        .await;
        match import_result {
            Ok(LoginFlowResult::Authorized(authed)) => {
                let group_opt = (!group.trim().is_empty()).then(|| group.trim().to_owned());
                let label_opt = (!record_name.trim().is_empty()).then(|| record_name.clone());
                if label_opt.is_some() || group_opt.is_some() {
                    if let Ok(accounts) = ProviderAccounts::new(&store, data_dir.clone()) {
                        let _ = accounts.apply_account_patch(
                            &tenant,
                            &account_id,
                            authed.usage_revision(),
                            actor.to_owned(),
                            label_opt,
                            group_opt,
                            crate::plugin_package::provider_accounts::settings::SettingsPatch::default(),
                            now_ms(),
                        );
                    }
                }
                added += 1;
                if let Ok(val) = serde_json::to_value(&authed) {
                    accounts_out.push(val);
                }
            }
            Ok(LoginFlowResult::Challenge(_)) => {
                failed += 1;
                errors.push(serde_json::json!({ "index": index, "name": record_name, "error": "需要交互式登录完成验证" }));
            }
            Err((_, Json(err_body))) => {
                failed += 1;
                let msg = err_body
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("导入失败")
                    .to_owned();
                errors
                    .push(serde_json::json!({ "index": index, "name": record_name, "error": msg }));
            }
        }
    }

    Ok(serde_json::json!({
        "batch": true,
        "total": total,
        "added": added,
        "updated": updated,
        "skipped": skipped,
        "other_provider_skipped": other_provider_skipped,
        "failed": failed,
        "errors": errors,
        "accounts": accounts_out,
    }))
}

/// POST /api/plugins/provider-accounts/batch-import
pub(crate) async fn batch_import(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct BatchImportRequest {
            provider: String,
            content: String,
            #[serde(default)]
            bundle_password: Option<String>,
            #[serde(default)]
            label_prefix: String,
            #[serde(default)]
            group: String,
        }
        let input: BatchImportRequest = read_json(request, 24 * 1024 * 1024).await?;
        let provider = input.provider.trim();
        if provider.is_empty() {
            return Err(error_response(
                "provider is required",
                StatusCode::BAD_REQUEST,
            ));
        }
        let parsed: Value = serde_json::from_str(&input.content)
            .map_err(|_| error_response("导出文件内容不是有效的 JSON", StatusCode::BAD_REQUEST))?;
        let all_records = crate::plugin_package::zcode_import::extract_bundle_accounts(
            &parsed,
            input.bundle_password.as_deref(),
        )
        .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
        if all_records.len() > 200 {
            return Err(error_response(
                "单次批量导入最多 200 个账号",
                StatusCode::BAD_REQUEST,
            ));
        }
        let mut records = Vec::new();
        let mut other_provider_skipped = 0usize;
        for record in all_records {
            if let Some(rec_provider) = record.get("provider").and_then(Value::as_str) {
                let rp = rec_provider.trim();
                if !rp.is_empty() && rp != provider {
                    other_provider_skipped += 1;
                    continue;
                }
            }
            records.push(record);
        }
        let summary = import_records_batch(
            &state,
            &actor,
            provider,
            records,
            &input.label_prefix,
            &input.group,
            other_provider_skipped,
        )
        .await?;
        ok_data(summary)
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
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
        let input: ImportRequest = read_json(request, 24 * 1024 * 1024).await?;
        let expected_revision = input.expected_revision;
        let inputs_value = if input.inputs.is_empty() {
            Value::Null
        } else {
            serde_json::json!(input.inputs)
        };
        let source = if input.guest == Some(true) {
            ImportSource::Guest {
                method_index: input.method_index,
                inputs: inputs_value,
            }
        } else if let Some(b64) = input.auth_file_b64.filter(|s| !s.trim().is_empty()) {
            ImportSource::FileBase64 {
                method_index: input.method_index,
                content_b64: b64,
                file_name: input.auth_file_name,
                bundle_password: input.bundle_password,
                inputs: inputs_value,
            }
        } else if let Some(content) = input.auth_file_content.filter(|s| !s.trim().is_empty()) {
            ImportSource::FileText {
                method_index: input.method_index,
                content,
                file_name: input.auth_file_name,
                bundle_password: input.bundle_password,
                inputs: inputs_value,
            }
        } else {
            match input.source {
                ImportSourceKind::Manual => {
                    let method_index = input.method_index.ok_or_else(|| {
                        error_response(
                            "Invalid plugin provider account input",
                            StatusCode::BAD_REQUEST,
                        )
                    })?;
                    ImportSource::Manual {
                        method_index,
                        inputs: inputs_value,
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
                ImportSourceKind::Guest => ImportSource::Guest {
                    method_index: input.method_index,
                    inputs: inputs_value,
                },
                ImportSourceKind::File | ImportSourceKind::FileBase64 => {
                    return Err(error_response(
                        "File import requires auth_file_content or auth_file_b64",
                        StatusCode::BAD_REQUEST,
                    ));
                }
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

/// `DELETE /api/plugins/provider-accounts/:id` — delete the account outright.
///
/// Returns the removed account's pre-deletion view (same envelope as `revoke`)
/// so the client can drop the row without a follow-up read.
pub(crate) async fn remove(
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
        let value = run_value(state.clone(), move |accounts| {
            let tenant = accounts.tenant_of(&account_id)?;
            let action = ActionInput {
                expected_revision: input.expected_revision,
                actor,
            };
            Ok(serde_json::json!({
                "account": accounts.remove(&tenant, &account_id, action, now_ms())?
            }))
        })
        .await?;
        cancel_account_inflight(&id);
        let store = state.alert_store.clone();
        let pre_enroll = value["account"]["pre_enroll_account_id"]
            .as_str()
            .map(str::to_owned);
        let removed_id = id.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(route) = pre_enroll {
                let _ = crate::plugin_package::provider_accounts::rpm::clear_for_owner(
                    &store,
                    &route,
                    &removed_id,
                );
            }
            let _ = store.delete(&usage_receipt_key(&removed_id));
            let _ = store.delete(&window_readings::key(&removed_id));
            for slot in 0..daily_history::DAYS {
                let _ = store.delete(&daily_history::key(&removed_id, slot));
            }
        })
        .await;
        usage_jobs::remove_schedule(&state, &id).await;
        ok_data(value)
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
        let input: UpdateRequest = read_json(request, 128 * 1024).await?;
        let (label, group) = input.metadata_patch()?;
        run(state, move |accounts| {
            let tenant = accounts.tenant_of(&id)?;
            let settings_patch = input.settings_patch();
            let account = accounts.apply_account_patch(
                &tenant,
                &id,
                input.expected_revision,
                actor,
                label,
                group,
                settings_patch,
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

// ─── POST /api/plugins/provider-accounts/:id/reveal-credentials ───────────

#[cfg(feature = "sqlite-kv")]
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RevealRequest {
    #[serde(default)]
    probe: bool,
    #[serde(default)]
    confirm: bool,
}

/// Best-effort plaintext credential for export. A generation mismatch or a
/// non-active account yields `None` rather than an error so one bad row does
/// not abort a provider-wide export.
#[cfg(feature = "sqlite-kv")]
fn reveal_once(
    accounts: &ProviderAccounts<'_>,
    tenant: &str,
    id: &str,
    generation: u64,
) -> Option<String> {
    accounts
        .reveal_credential(tenant, id, generation)
        .ok()
        .map(|material| material.as_str().to_owned())
}

/// Reveal the decrypted credential for one account. AIGX has no separate
/// panel-password gate (the admin session is the only gate), so the caller
/// must send `confirm: true`; `probe: true` reports the contract without ever
/// returning the secret.
pub(crate) async fn reveal_credentials(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: RevealRequest = read_json_optional(request, 2048).await?;
        if input.probe {
            return ok_data(serde_json::json!({
                "requiresPassword": false,
                "requiresConfirm": true,
            }));
        }
        if !input.confirm {
            return Err(error_response(
                "Please confirm before revealing credentials",
                StatusCode::BAD_REQUEST,
            ));
        }
        let store = state.alert_store.clone();
        let data_dir = crate::crypto::secret::data_dir();
        let id_owned = id.clone();
        let revealed = tokio::task::spawn_blocking(move || {
            let accounts = ProviderAccounts::new(&store, data_dir)?;
            let view = accounts.get(&id_owned, now_ms())?;
            let tenant = view.tenant_id().to_owned();
            let material = accounts.reveal_credential(&tenant, &id_owned, view.generation())?;
            Ok::<_, anyhow::Error>((view.provider().to_owned(), material.as_str().to_owned()))
        })
        .await
        .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?
        .map_err(|error| registry_error(&error))?;
        let (provider, value) = revealed;
        ok_data(serde_json::json!({
            "id": id,
            "provider": provider,
            "fields": [{ "key": "credential", "label": "Credential", "value": value }],
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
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

/// `GET /api/plugins/provider-accounts/groups` — 自定义分组列表（按 order 升序，
/// 附成员数）。只读，不查上游、不补登。
pub(crate) async fn groups(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, |accounts| {
            Ok(serde_json::json!({ "groups": accounts.list_groups()? }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

/// `POST /api/plugins/provider-accounts/groups` — 新建分组（重名 409、非法名 400）。
pub(crate) async fn create_group(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: GroupCreateRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            Ok(serde_json::json!({ "groups": accounts.create_group(input.name, actor, now_ms())? }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(unavailable())
    }
}

/// `PATCH /api/plugins/provider-accounts/groups/:name` — 分组改名（同步改写成员
/// 账号的 `group`）或改显示顺序。路径里是**旧名**（前端负责 URL-encode）。
pub(crate) async fn update_group(
    State(state): State<AppState>,
    Path(name): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: GroupUpdateRequest = read_json(request, 4 * 1024).await?;
        run(state, move |accounts| {
            Ok(serde_json::json!({ "groups": accounts.update_group(
                name,
                input.name,
                input.order,
                input.expected_revision,
                actor,
                now_ms(),
            )? }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, name, request);
        Err(unavailable())
    }
}

/// `DELETE /api/plugins/provider-accounts/groups/:name` — 删除分组并把成员账号的
/// `group` 清空（账号不删）。
pub(crate) async fn delete_group(
    State(state): State<AppState>,
    Path(name): Path<String>,
    request: Request,
) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        run(state, move |accounts| {
            Ok(serde_json::json!({ "groups": accounts.delete_group(name, actor, now_ms())? }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, name, request);
        Err(unavailable())
    }
}

/// `GET /api/plugins/provider-accounts/connections` — 账号级活跃连接数。
///
/// 数据来源是**网关数据面进程内的在途表**（`InflightRegistry`）：插件账号候选
/// 在选路时被压成合成渠道 id，派发链路已把其中拆出的账号 id 回填到在途条目
/// （见 `InflightGuard::set_route` 与 `plugin_account_id_of_channel`）。这里只
/// 统计**有账号归属**的条目，`active > 0` 的账号才出现——没有账号归属的渠道型
/// 在途请求不会被记到任何账号头上。
pub(crate) async fn connections(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let connections: Vec<Value> = state
            .inflight
            .active_by_account()
            .into_iter()
            .filter(|(_, active)| *active > 0)
            .map(|(account_id, active)| serde_json::json!({ "account_id": account_id, "active": active }))
            .collect();
        ok_data(serde_json::json!({ "connections": connections }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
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
        if matches!(
            action,
            BatchAction::Disable | BatchAction::Revoke | BatchAction::Remove
        ) {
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

/// Like [`read_json`] but an empty body falls back to `T::default()`. JSON
/// content-type is still enforced when a body is present.
#[cfg(feature = "sqlite-kv")]
async fn read_json_optional<T: serde::de::DeserializeOwned + Default>(
    request: Request,
    limit: usize,
) -> Result<T, (StatusCode, Json<Value>)> {
    let length = request
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(1);
    if length == 0 {
        return Ok(T::default());
    }
    read_json(request, limit).await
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
    run_value_with(&WORK, state, operation).await
}

/// Run one book operation under an explicit semaphore. Batch helpers acquire
/// the same shared semaphore once and call this so nested calls never contend
/// with themselves (a 4-permit pool would otherwise deadlock at 4 concurrent
/// outer callers that each spawn an inner task).
#[cfg(feature = "sqlite-kv")]
async fn run_value_with(
    work: &std::sync::Arc<tokio::sync::Semaphore>,
    state: AppState,
    operation: impl FnOnce(ProviderAccounts<'_>) -> anyhow::Result<Value> + Send + 'static,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let permit = work.clone().acquire_owned().await.map_err(|_| {
        error_response(
            "Plugin provider accounts are busy",
            StatusCode::TOO_MANY_REQUESTS,
        )
    })?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let accounts =
            ProviderAccounts::new(&state.alert_store, crate::crypto::secret::data_dir())?;
        let mut value = operation(accounts)?;
        enrich_accounts_value(&state, &mut value);
        Ok(value)
    })
    .await
    .map_err(|_| registry_error(&anyhow::anyhow!("provider account task failed")))?;
    result.map_err(|error| registry_error(&error))
}

#[cfg(feature = "sqlite-kv")]
pub(super) fn cached_account_balance(
    store: &crate::storage::FileStore,
    account_id: &str,
    generation: u64,
) -> Option<f64> {
    let receipt = store
        .get::<UsageReceipt>(&usage_receipt_key(account_id))
        .ok()
        .flatten()?;
    if receipt.generation != generation || !receipt.supported {
        return None;
    }
    receipt
        .balance
        .as_ref()
        .and_then(serde_json::Number::as_f64)
}

/// Persist one `UsageReceipt` for a query result, letting a newer generation or
/// later-started query win the slot (same `newer_than` guard the single-account
/// read path uses). Best-effort: a persistence failure is swallowed so a batch
/// query never fails because one account's receipt could not be written.
///
/// Used by the batch `usage()` endpoint and the scheduled `usage_jobs` worker so
/// that the snapshot, `dailyBurn` and the cached balance column all see the same
/// real read the dialog just displayed.
#[cfg(feature = "sqlite-kv")]
fn save_usage_receipt(
    store: &crate::storage::FileStore,
    account: &crate::plugin_package::provider_accounts::AccountView,
    started_at_ms: u64,
    checked_at_ms: u64,
    value: &Value,
) {
    if value["account_id"].as_str() != Some(account.id())
        || value["provider"].as_str() != Some(account.provider())
        || !value["supported"]
            .as_bool()
            .is_some_and(|ok| !ok || value["usage"].is_object())
        || started_at_ms == 0
        || checked_at_ms < started_at_ms
    {
        return;
    }
    let current = ProviderAccounts::new(store, crate::crypto::secret::data_dir())
        .and_then(|book| book.get(account.id(), now_ms()));
    if !current.is_ok_and(|row| {
        row.generation() == account.generation()
            && row.tenant_id() == account.tenant_id()
            && row.provider() == account.provider()
            && row.status() == provider_accounts::Status::Active
            && row.credential_present()
    }) {
        return;
    }
    let receipt = UsageReceipt::project(account.generation(), started_at_ms, checked_at_ms, value);
    // Publish a matching, redacted window snapshot in the same transaction.
    // Job history stays in the actor-scoped ledger, not the explicit daily ring.
    let windows = window_readings::project(value);
    let _ = daily_history::save(store, account.id(), receipt, windows, None);
}

#[cfg(feature = "sqlite-kv")]
fn enrich_accounts_value(state: &AppState, value: &mut Value) {
    use crate::plugin_package::provider_accounts::{runtime_stats, settings};
    let now = now_ms();
    let store = state.alert_store.as_ref();
    let conn_map: std::collections::BTreeMap<String, u64> = state
        .inflight
        .active_by_account()
        .into_iter()
        .filter(|(_, active)| *active > 0)
        .map(|(id, active)| (id, active as u64))
        .collect();
    let breaker_snaps = state.channel_store.circuit_breaker().snapshot_all();

    let apply_row = |row: &mut Value| {
        let Some(obj) = row.as_object_mut() else {
            return;
        };
        let Some(id) = obj.get("id").and_then(Value::as_str).map(str::to_owned) else {
            return;
        };
        let generation = obj.get("generation").and_then(Value::as_u64).unwrap_or(0);
        let status_active = obj.get("status").and_then(Value::as_str) == Some("active");

        let mut limits = runtime_stats::rate_limits_map(store, &id, now);
        for snap in &breaker_snaps {
            if crate::api::openai::resolve::plugin_account_id_of_channel(&snap.channel_id)
                != Some(id.as_str())
            {
                continue;
            }
            if snap.rate_limit_remaining_secs > 0 {
                let reset = now.saturating_add(snap.rate_limit_remaining_secs.saturating_mul(1000));
                limits
                    .entry("__gateway_rate_limit__".to_owned())
                    .or_insert_with(|| {
                        serde_json::json!({
                            "status": 429, "resetAt": reset, "reset_at_ms": reset,
                            "at": now, "message": "gateway rate-limit window active",
                            "timeSource": "circuit_breaker", "kind": "rate_limit",
                        })
                    });
            }
            if snap.state == "open" && snap.cooldown_remaining_secs > 0 {
                let reset = now.saturating_add(snap.cooldown_remaining_secs.saturating_mul(1000));
                limits
                    .entry("__gateway_cooldown__".to_owned())
                    .or_insert_with(|| {
                        serde_json::json!({
                            "status": 503, "resetAt": reset, "reset_at_ms": reset,
                            "at": now, "message": "gateway channel cooldown open",
                            "timeSource": "circuit_breaker", "kind": "cooldown",
                        })
                    });
            }
        }
        let cooldown_until = limits
            .values()
            .filter_map(|v| v.get("resetAt").and_then(Value::as_u64))
            .max();

        let receipt = store
            .get::<UsageReceipt>(&usage_receipt_key(&id))
            .ok()
            .flatten()
            .filter(|r| r.generation == generation && r.supported);
        let balance = receipt
            .as_ref()
            .and_then(|r| r.balance.as_ref())
            .and_then(serde_json::Number::as_f64);
        let groups = obj
            .get("limiterGroups")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let (states, blocked) = settings::evaluate_limiter_groups(&groups, balance, now);
        let limited = !limits.is_empty() || blocked;
        let daily = runtime_stats::daily_burn_summary(store, &id, now);
        let active_conn = conn_map.get(&id).copied().unwrap_or(0);

        obj.insert("rateLimits".to_owned(), Value::Object(limits.clone()));
        obj.insert("rate_limits".to_owned(), Value::Object(limits));
        obj.insert(
            "cooldownUntil".to_owned(),
            cooldown_until.map(Value::from).unwrap_or(Value::Null),
        );
        obj.insert(
            "cooldown_until".to_owned(),
            cooldown_until.map(Value::from).unwrap_or(Value::Null),
        );
        obj.insert(
            "upstreamCooldownUntil".to_owned(),
            cooldown_until.map(Value::from).unwrap_or(Value::Null),
        );
        obj.insert("listLimited".to_owned(), Value::Bool(limited));
        obj.insert("limited".to_owned(), Value::Bool(limited));
        obj.insert("limiterStates".to_owned(), Value::Array(states.clone()));
        obj.insert("limiter_states".to_owned(), Value::Array(states));
        obj.insert("dailyBurn".to_owned(), daily.clone().unwrap_or(Value::Null));
        obj.insert(
            "daily_burn".to_owned(),
            daily.clone().unwrap_or(Value::Null),
        );
        obj.insert(
            "dailyBurnSupported".to_owned(),
            Value::Bool(daily.is_some()),
        );
        obj.insert(
            "daily_burn_supported".to_owned(),
            Value::Bool(daily.is_some()),
        );
        let burn_reason = if daily.is_some() {
            Value::Null
        } else {
            Value::String("no_balance_samples_today".to_owned())
        };
        obj.insert("dailyBurnReason".to_owned(), burn_reason.clone());
        obj.insert("daily_burn_reason".to_owned(), burn_reason);
        obj.insert("activeConnections".to_owned(), Value::from(active_conn));
        obj.insert("active_connections".to_owned(), Value::from(active_conn));
        let snap_json = if status_active {
            receipt
                .as_ref()
                .and_then(|r| serde_json::to_value(r).ok())
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        obj.insert("usageSnapshot".to_owned(), snap_json.clone());
        obj.insert("usage_snapshot".to_owned(), snap_json);
    };

    if let Some(row) = value.get_mut("account") {
        apply_row(row);
    }
    if let Some(rows) = value.get_mut("accounts").and_then(Value::as_array_mut) {
        for row in rows.iter_mut() {
            apply_row(row);
        }
    }
    if let Some(items) = value.get_mut("items").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            if let Some(acc) = item.get_mut("account") {
                apply_row(acc);
            }
        }
    }
    if value.get("summary").is_some() {
        if let Some(map) = value.as_object_mut() {
            let conn_json: serde_json::Map<String, Value> = conn_map
                .iter()
                .map(|(k, v)| (k.clone(), Value::from(*v)))
                .collect();
            map.insert("connections".to_owned(), Value::Object(conn_json));
        }
    }
}

// ─── POST /api/plugins/provider-accounts/:id/rate-limits/clear ────────────────

#[cfg(feature = "sqlite-kv")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClearRateLimitsRequest {
    #[serde(default)]
    model: Option<String>,
    #[serde(default, rename = "includeProvider", alias = "include_provider")]
    include_provider: Option<bool>,
    #[serde(default, alias = "expectedRevision")]
    expected_revision: Option<u64>,
}

pub(crate) async fn rate_limits_clear(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Reply {
    let _ = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        let input: ClearRateLimitsRequest = read_json(request, 4 * 1024).await?;
        if let Some(m) = &input.model {
            if m.chars().count() > 128 {
                return Err(error_response("model is too long", StatusCode::BAD_REQUEST));
            }
        }
        let include_provider = input.include_provider.unwrap_or(false);
        let _expected = input.expected_revision;
        let store = state.alert_store.clone();
        let clear_state = state.clone();
        run(state, move |accounts| {
            use crate::plugin_package::provider_accounts::runtime_stats;
            let _exists = accounts.get(&id, now_ms())?;
            let model_ref = input
                .model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut cleared = runtime_stats::clear_rate_limits(&store, &id, model_ref)?;
            if model_ref.is_none() || include_provider {
                let clear_model = if include_provider { None } else { model_ref };
                cleared += clear_state
                    .channel_store
                    .clear_plugin_account_cooldowns(&id, clear_model);
            }
            let account = accounts.get(&id, now_ms())?;
            Ok(serde_json::json!({ "cleared": cleared, "account": account }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (id, request);
        Err(unavailable())
    }
}

// ─── GET /api/plugins/provider-accounts/metrics ───────────────────────────────

pub(crate) async fn metrics(State(state): State<AppState>, headers: HeaderMap) -> Reply {
    let _ = authorized(&state, &headers).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::runtime_stats;
        let state_for_job = state.clone();
        run(state, move |accounts| {
            let now = now_ms();
            let store = state_for_job.alert_store.as_ref();
            let mut connections = serde_json::Map::new();
            for (cid, active) in state_for_job.inflight.active_by_account() {
                if active > 0 {
                    connections.insert(cid, Value::from(active as u64));
                }
            }
            let mut rate_limits = serde_json::Map::new();
            let mut daily_burn = serde_json::Map::new();
            let mut usage_snapshots = serde_json::Map::new();
            let snaps = state_for_job.channel_store.circuit_breaker().snapshot_all();
            for a in accounts.list(now)? {
                let id = a.id();
                let mut limits = runtime_stats::rate_limits_map(store, id, now);
                let mut list_limited = !limits.is_empty();
                for snap in &snaps {
                    if crate::api::openai::resolve::plugin_account_id_of_channel(&snap.channel_id) != Some(id) {
                        continue;
                    }
                    if snap.rate_limit_remaining_secs > 0 {
                        let reset = now.saturating_add(snap.rate_limit_remaining_secs * 1000);
                        limits.insert("__gateway_rate_limit__".to_owned(), serde_json::json!({
                            "status": 429, "resetAt": reset, "reset_at_ms": reset,
                            "at": now, "message": "gateway rate-limit window active",
                            "timeSource": "circuit_breaker", "kind": "rate_limit",
                        }));
                        list_limited = true;
                    }
                }
                let cooldown_until = limits
                    .values()
                    .filter_map(|v| v.get("resetAt").and_then(Value::as_u64))
                    .max();
                rate_limits.insert(
                    id.to_owned(),
                    serde_json::json!({
                        "rateLimits": limits,
                        "cooldownUntil": cooldown_until,
                        "listLimited": list_limited,
                    }),
                );
                let burn = runtime_stats::daily_burn_summary(store, id, now);
                let has_burn = burn.is_some();
                daily_burn.insert(
                    id.to_owned(),
                    serde_json::json!({
                        "dailyBurn": burn,
                        "supported": has_burn,
                        "reason": if has_burn { Value::Null } else { Value::String("no_balance_samples_today".to_owned()) },
                    }),
                );
                if let Ok(Some(receipt)) = store.get::<UsageReceipt>(&usage_receipt_key(id)) {
                    if receipt.generation == a.generation() && a.status() == crate::plugin_package::provider_accounts::Status::Active {
                        if let Ok(v) = serde_json::to_value(&receipt) {
                            usage_snapshots.insert(id.to_owned(), v);
                        }
                    }
                }
            }
            Ok(serde_json::json!({
                "at_ms": now,
                "connections": connections,
                "rate_limits": rate_limits,
                "daily_burn": daily_burn,
                "usage_snapshots": usage_snapshots,
            }))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    Err(unavailable())
}

// ─── GET /api/plugins/provider-accounts/credit-report ─────────────────────────

/// 积分消耗「使用 vs 过期」按日拆分报表（A2A v3.7.6 `/api/stats/credits` 语义）。
/// 只基于真实余额差值采样与过期归因，不按 0 伪造无数据的账号/自然日。
pub(crate) async fn credit_report(
    State(state): State<AppState>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Reply {
    let _ = authorized(&state, &headers).await?;
    let range = query.get("range").map(String::as_str).unwrap_or("7d");
    let days = match range {
        "7d" => 7u64,
        "14d" => 14u64,
        _ => {
            return Err(error_response(
                "range 仅支持 7d 或 14d",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    #[cfg(feature = "sqlite-kv")]
    {
        use crate::plugin_package::provider_accounts::runtime_stats;
        let store_state = state.alert_store.clone();
        run(state, move |accounts| {
            let now = now_ms();
            let store = store_state.as_ref();
            let mut rows = Vec::new();
            for a in accounts.list(now)? {
                let label = a
                    .label()
                    .map(str::to_owned)
                    .unwrap_or_else(|| a.id().to_owned());
                rows.push((a.id().to_owned(), label, a.provider().to_owned()));
            }
            Ok(runtime_stats::credit_expiry_report(store, &rows, days, now))
        })
        .await
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = days;
        Err(unavailable())
    }
}

// ─── POST /api/plugins/provider-accounts/import-batch ─────────────────────────

#[cfg(feature = "sqlite-kv")]
struct BatchImportPlan {
    items: Vec<serde_json::Map<String, Value>>,
    default_provider: String,
    common_lock: Option<PluginLock>,
    common_method: Option<u64>,
    desktop: bool,
}

#[cfg(feature = "sqlite-kv")]
fn import_item_from_text(text: &str) -> anyhow::Result<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(anyhow::anyhow!("empty credential content"));
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if let Some(arr) = v.as_array() {
            return Ok(serde_json::json!({ "__expanded": arr }));
        }
        if let Some(obj) = v.as_object() {
            if let Some(accounts) = obj.get("accounts").and_then(Value::as_array) {
                return Ok(serde_json::json!({ "__expanded": accounts }));
            }
            return Ok(v);
        }
    }
    Ok(serde_json::json!({ "credential": trimmed }))
}

#[cfg(feature = "sqlite-kv")]
fn append_expanded(
    raw_val: &Value,
    out: &mut Vec<serde_json::Map<String, Value>>,
) -> anyhow::Result<()> {
    let obj = raw_val
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("each import item must be an object"))?;
    if let Some(arr) = obj.get("__expanded").and_then(Value::as_array) {
        for sub in arr {
            out.push(sub.as_object().cloned().unwrap_or_default());
        }
        return Ok(());
    }
    let m = obj.clone();
    if m.get("credential").is_none() && m.get("inputs").is_none() {
        if let Some(content) = m.get("content").and_then(Value::as_str) {
            if content.trim_start().starts_with('{') || content.trim_start().starts_with('[') {
                if let Ok(parsed) = import_item_from_text(content) {
                    if let Some(arr) = parsed.get("__expanded").and_then(Value::as_array) {
                        for sub in arr {
                            if let Some(sm) = sub.as_object() {
                                out.push(sm.clone());
                            }
                        }
                        return Ok(());
                    }
                }
            }
        }
    }
    out.push(m);
    Ok(())
}

#[cfg(feature = "sqlite-kv")]
fn parse_import_plan(raw: &Value) -> anyhow::Result<BatchImportPlan> {
    let (raw_items, default_provider, common_lock, common_method, desktop) = match raw {
        Value::Array(arr) => (arr.clone(), String::new(), None, None, false),
        Value::Object(obj) => {
            let dp = obj
                .get("default_provider")
                .or_else(|| obj.get("provider"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("")
                .to_owned();
            let lock = obj
                .get("source_lock")
                .cloned()
                .map(serde_json::from_value::<PluginLock>)
                .transpose()
                .map_err(|_| anyhow::anyhow!("invalid common source_lock"))?;
            let method = obj.get("method_index").and_then(Value::as_u64);
            let desktop = obj.get("source").and_then(Value::as_str) == Some("desktop");
            let raw_items = if let Some(items) = obj.get("items").and_then(Value::as_array) {
                items.clone()
            } else if let Some(accounts) = obj.get("accounts").and_then(Value::as_array) {
                accounts.clone()
            } else if let Some(files) = obj.get("files").and_then(Value::as_array) {
                let mut expanded = Vec::new();
                for file in files {
                    let text = if let Some(s) = file.get("content").and_then(Value::as_str) {
                        s.to_owned()
                    } else if let Some(b64) = file.get("authFileB64").and_then(Value::as_str) {
                        use base64::Engine;
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(b64)
                            .map_err(|_| anyhow::anyhow!("invalid authFileB64"))?;
                        String::from_utf8(bytes)
                            .map_err(|_| anyhow::anyhow!("authFileB64 not UTF-8"))?
                    } else {
                        return Err(anyhow::anyhow!(
                            "file entry requires content or authFileB64"
                        ));
                    };
                    expanded.push(import_item_from_text(&text)?);
                }
                expanded
            } else if obj.contains_key("provider")
                || obj.contains_key("credential")
                || obj.contains_key("inputs")
            {
                vec![Value::Object(obj.clone())]
            } else {
                Vec::new()
            };
            (raw_items, dp, lock, method, desktop)
        }
        _ => return Err(anyhow::anyhow!("import body must be an object or array")),
    };
    let mut items = Vec::new();
    for v in &raw_items {
        append_expanded(v, &mut items)?;
    }
    if items.is_empty() {
        return Err(anyhow::anyhow!("import batch is empty"));
    }
    if items.len() > 64 {
        return Err(anyhow::anyhow!("import batch exceeds 64 items"));
    }
    Ok(BatchImportPlan {
        items,
        default_provider,
        common_lock,
        common_method,
        desktop,
    })
}

#[cfg(feature = "sqlite-kv")]
fn flow_error_text(e: &crate::plugin_package::provider_accounts::FlowError) -> String {
    e.to_string()
}

#[cfg(feature = "sqlite-kv")]
async fn import_batch_item(
    state: &AppState,
    actor: &str,
    raw_item: serde_json::Map<String, Value>,
    default_provider: &str,
    common_lock: Option<&PluginLock>,
    common_method: Option<u64>,
    desktop: bool,
) -> Value {
    use crate::plugin_package::provider_accounts::{
        settings::{AccountSettings, SettingsPatch},
        ActionInput, CreateInput, FlowOptions, ImportSource, LoginFlowResult, ProviderAccounts,
        FLOW_DRIVER_TIMEOUT,
    };
    use std::time::Duration;

    let provider = raw_item
        .get("provider")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_provider)
        .to_owned();
    if provider.is_empty() {
        return serde_json::json!({ "ok": false, "error": "provider is required" });
    }

    let mut merged_settings = serde_json::Map::new();
    let mut settings_label: Option<String> = None;
    let mut settings_group: Option<String> = None;
    if let Some(sm) = raw_item.get("settings").and_then(Value::as_object) {
        for (k, v) in sm {
            if k == "label" {
                settings_label = v.as_str().map(str::to_owned);
                continue;
            }
            if k == "group" {
                settings_group = v.as_str().map(str::to_owned);
                continue;
            }
            merged_settings.insert(k.clone(), v.clone());
        }
    }
    for key in crate::plugin_package::provider_accounts::settings::SETTINGS_KEYS {
        if let Some(v) = raw_item.get(*key) {
            merged_settings.insert(key.to_string(), v.clone());
        }
    }
    let patch = match SettingsPatch::from_json_map(&merged_settings, false) {
        Ok(p) => p,
        Err(e) => return serde_json::json!({ "ok": false, "error": format!("{e}") }),
    };
    let label = match raw_item.get("label") {
        None | Some(Value::Null) => settings_label,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return serde_json::json!({ "ok": false, "error": "label must be string" }),
    };
    let group = match raw_item.get("group") {
        None | Some(Value::Null) => settings_group,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return serde_json::json!({ "ok": false, "error": "group must be string" }),
    };

    let lock: PluginLock = if let Some(lk) = raw_item.get("source_lock") {
        match serde_json::from_value::<PluginLock>(lk.clone()) {
            Ok(l) => l,
            Err(_) => return serde_json::json!({ "ok": false, "error": "invalid source_lock" }),
        }
    } else if let Some(lk) = common_lock {
        lk.clone()
    } else {
        match installed_locks_for(state, &provider).await {
            Ok(locks) => match locks.into_iter().next() {
                Some(first) => first,
                None => {
                    return serde_json::json!({ "ok": false, "error": format!("provider '{provider}' is not installed") })
                }
            },
            Err(_) => {
                return serde_json::json!({ "ok": false, "error": "failed to load installed source locks" })
            }
        }
    };

    let store = state.alert_store.clone();
    let data_dir = crate::crypto::secret::data_dir();
    // Pre-validate settings so a bad field never leaves a stray account.
    let check_store = store.clone();
    let check_dir = data_dir.clone();
    let check_patch = patch.clone();
    let check = tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let accounts = ProviderAccounts::new(&check_store, check_dir)?;
        accounts.prepare_settings_patch(&AccountSettings::default(), &check_patch)?;
        Ok(())
    })
    .await;
    match check {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return serde_json::json!({ "ok": false, "error": format!("{e}") }),
        Err(_) => return serde_json::json!({ "ok": false, "error": "settings validation failed" }),
    }

    let pre_enroll = raw_item
        .get("pre_enroll_account_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let expected_pre_rev = raw_item
        .get("expected_pre_enroll_revision")
        .and_then(Value::as_u64);
    if pre_enroll.is_some() && expected_pre_rev.is_none() {
        return serde_json::json!({ "ok": false, "error": "expected_pre_enroll_revision required with pre_enroll_account_id" });
    }
    let tenant_opt = raw_item
        .get("tenant_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let provider_create = provider.clone();
    let actor_create = actor.to_owned();
    let create_out = run_value(state.clone(), move |accounts| {
        let view = accounts.create_plugin_bound(
            CreateInput {
                tenant_id: tenant_opt,
                channel_id: String::new(),
                provider: provider_create,
                source_lock: lock,
                pre_enroll_account_id: pre_enroll,
            },
            expected_pre_rev,
            actor_create,
            now_ms(),
        )?;
        Ok(serde_json::json!({ "account": view }))
    })
    .await;
    let created_account = match create_out {
        Ok(v) => v["account"].clone(),
        Err((_, body)) => {
            return serde_json::json!({
                "ok": false,
                "error": format!("create failed: {}", body["error"].as_str().unwrap_or("unknown")),
            });
        }
    };
    let account_id = created_account
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let tenant = created_account
        .get("tenant_id")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_owned();

    // Apply label/group/settings now (keeps label on the row even if import fails).
    let rev_after_create = created_account
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let id_for_settings = account_id.clone();
    let tenant_for_settings = tenant.clone();
    let patch_for_settings = patch.clone();
    let label_for_settings = label.clone();
    let group_for_settings = group.clone();
    let actor_settings = actor.to_owned();
    let _ = run(state.clone(), move |accounts| {
        let acc = accounts.apply_account_patch(
            &tenant_for_settings,
            &id_for_settings,
            rev_after_create,
            actor_settings,
            label_for_settings,
            group_for_settings,
            patch_for_settings,
            now_ms(),
        )?;
        Ok(serde_json::json!({ "account": acc }))
    })
    .await;

    let Some(driver) = provider_accounts::login_driver() else {
        return serde_json::json!({
            "ok": false,
            "account_id": account_id,
            "account": created_account,
            "code": "runner_unavailable",
            "error": "Plugin authorization runner is unavailable",
        });
    };

    let options = FlowOptions {
        now_ms: now_ms(),
        timeout: FLOW_DRIVER_TIMEOUT.min(Duration::from_secs(60)),
    };
    let lookup_options = FlowOptions {
        now_ms: options.now_ms,
        timeout: options.timeout,
    };
    let mut method_index = raw_item
        .get("method_index")
        .and_then(Value::as_u64)
        .or(common_method);
    let explicit_inputs = raw_item.get("inputs").and_then(Value::as_object).cloned();
    let mut inputs_obj = explicit_inputs;
    let mut resolved_prompt_key: Option<String> = None;

    let credential_text = raw_item
        .get("credential")
        .or_else(|| raw_item.get("authFileContent"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            raw_item
                .get("authFileB64")
                .and_then(Value::as_str)
                .and_then(|b64| {
                    use base64::Engine;
                    base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .ok()
                        .and_then(|b| String::from_utf8(b).ok())
                })
        });

    if !desktop && (method_index.is_none() || inputs_obj.is_none()) {
        let lookup_accounts = ProviderAccounts::new(&store, data_dir.clone());
        if let Ok(acc) = lookup_accounts {
            let fut =
                acc.login_methods_for(&tenant, &account_id, None, driver.clone(), lookup_options);
            if let Ok(Ok(methods)) = tokio::time::timeout(Duration::from_secs(20), fut).await {
                if let Ok(Value::Array(mvals)) = serde_json::to_value(&methods) {
                    if method_index.is_none() {
                        let chosen = mvals
                            .iter()
                            .find(|m| m.get("kind").and_then(Value::as_str) == Some("api"))
                            .or_else(|| {
                                mvals.iter().find(|m| {
                                    m.get("kind").and_then(Value::as_str) != Some("oauth")
                                })
                            })
                            .or_else(|| mvals.first());
                        if let Some(c) = chosen {
                            method_index =
                                c.get("method_index").and_then(Value::as_u64).or(Some(0));
                        }
                    }
                    let chosen_method = mvals
                        .iter()
                        .find(|m| m.get("method_index").and_then(Value::as_u64) == method_index)
                        .or_else(|| mvals.first());
                    if let Some(prompts) = chosen_method
                        .and_then(|m| m.get("prompts"))
                        .and_then(Value::as_array)
                    {
                        for key in [
                            "credential",
                            "token",
                            "authFileContent",
                            "authFile",
                            "apiKey",
                            "api_key",
                            "content",
                        ] {
                            if prompts
                                .iter()
                                .any(|p| p.get("key").and_then(Value::as_str) == Some(key))
                            {
                                resolved_prompt_key = Some(key.to_owned());
                                break;
                            }
                        }
                        if resolved_prompt_key.is_none() {
                            resolved_prompt_key = prompts
                                .iter()
                                .find(|p| p.get("optional").and_then(Value::as_bool) != Some(true))
                                .or_else(|| prompts.first())
                                .and_then(|p| p.get("key").and_then(Value::as_str))
                                .map(str::to_owned);
                        }
                    }
                }
            }
        }
    }

    let import_source = if desktop {
        Ok(ImportSource::Desktop)
    } else {
        if inputs_obj.is_none() {
            let Some(cred) = credential_text.filter(|s| !s.trim().is_empty()) else {
                return serde_json::json!({
                    "ok": false, "account_id": account_id, "account": created_account,
                    "code": "credential_required",
                    "error": "item requires credential, authFileContent, or inputs",
                });
            };
            let mut built = serde_json::Map::new();
            let mut used_map = false;
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&cred) {
                if !map.is_empty()
                    && map.len() <= 32
                    && map.values().all(|v| v.is_string())
                    && map
                        .keys()
                        .all(|k| k.bytes().next().is_some_and(|b| b.is_ascii_alphabetic()))
                {
                    // Only adopt raw map directly when it matches an expected prompt key
                    // or no prompt metadata was available to guide key choice.
                    if resolved_prompt_key
                        .as_deref()
                        .is_none_or(|pk| map.contains_key(pk))
                    {
                        used_map = true;
                        built = map;
                    }
                }
            }
            if !used_map {
                built.insert(
                    resolved_prompt_key.unwrap_or_else(|| "credential".to_owned()),
                    Value::String(cred),
                );
            }
            inputs_obj = Some(built);
        }
        Ok::<ImportSource, String>(ImportSource::Manual {
            method_index: method_index.unwrap_or(0),
            inputs: inputs_obj.map(Value::Object).unwrap_or(Value::Null),
        })
    };
    let source = match import_source {
        Ok(s) => s,
        Err(e) => {
            return serde_json::json!({ "ok": false, "account_id": account_id, "error": e });
        }
    };

    let flow_res = async {
        let accounts =
            ProviderAccounts::new(&store, data_dir.clone()).map_err(|e| e.to_string())?;
        let current = accounts
            .get(&account_id, now_ms())
            .map_err(|e| e.to_string())?;
        accounts
            .import_credential_flow(
                &tenant,
                &account_id,
                ActionInput {
                    expected_revision: current.usage_revision(),
                    actor: actor.to_owned(),
                },
                source,
                driver,
                options,
            )
            .await
            .map_err(|e| flow_error_text(&e))
    };
    let imported = match tokio::time::timeout(Duration::from_secs(70), flow_res).await {
        Ok(Ok(LoginFlowResult::Authorized(view))) => Ok(view),
        Ok(Ok(LoginFlowResult::Challenge(_))) => {
            Err("import returned interactive challenge".to_owned())
        }
        Ok(Err(e)) => Err(e),
        Err(_) => Err("import timed out".to_owned()),
    };

    match imported {
        Ok(final_view) => {
            let serial = serde_json::to_value(&final_view).unwrap_or(Value::Null);
            serde_json::json!({
                "ok": true,
                "account_id": account_id,
                "account": serial,
            })
        }
        Err(err) => {
            let latest = run_value(state.clone(), {
                let aid = account_id.clone();
                move |accounts| {
                    let v = accounts.get(&aid, now_ms())?;
                    Ok(serde_json::json!(v))
                }
            })
            .await
            .ok()
            .unwrap_or(Value::Null);
            serde_json::json!({
                "ok": false,
                "account_id": account_id,
                "account": latest,
                "error": err,
            })
        }
    }
}

pub(crate) async fn import_batch(State(state): State<AppState>, request: Request) -> Reply {
    let actor = authorized(&state, request.headers()).await?;
    #[cfg(feature = "sqlite-kv")]
    {
        if provider_accounts::login_driver().is_none() {
            return Err(runner_unavailable());
        }
        let raw: Value = read_json(request, 2 * 1024 * 1024).await?;
        let plan = parse_import_plan(&raw).map_err(|e| {
            error_response(
                &format!("Invalid import batch: {e}"),
                StatusCode::BAD_REQUEST,
            )
        })?;
        let total = plan.items.len();
        let mut results: Vec<Value> = Vec::with_capacity(total);
        for (index, item) in plan.items.into_iter().enumerate() {
            let mut outcome = import_batch_item(
                &state,
                &actor,
                item,
                &plan.default_provider,
                plan.common_lock.as_ref(),
                plan.common_method,
                plan.desktop,
            )
            .await;
            outcome["index"] = Value::from(index);
            results.push(outcome);
        }
        let succeeded = results
            .iter()
            .filter(|r| r.get("ok").and_then(Value::as_bool) == Some(true))
            .count();
        ok_data(serde_json::json!({
            "total": total,
            "succeeded": succeeded,
            "failed": total - succeeded,
            "results": results,
        }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = (actor, request);
        Err(unavailable())
    }
}

#[cfg(feature = "sqlite-kv")]
fn registry_error(error: &anyhow::Error) -> (StatusCode, Json<Value>) {
    use crate::plugin_package::provider_accounts::Refusal;
    if let Some(se) =
        error.downcast_ref::<crate::plugin_package::provider_accounts::settings::SettingsError>()
    {
        let status = if se.unprocessable {
            StatusCode::UNPROCESSABLE_ENTITY
        } else {
            StatusCode::BAD_REQUEST
        };
        return (
            status,
            Json(serde_json::json!({
                "success": false,
                "error": se.to_string(),
                "field": se.field,
            })),
        );
    }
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
    fn metadata_patch_distinguishes_omitted_null_and_text() {
        let parse = |value| serde_json::from_value::<UpdateRequest>(value).unwrap();
        let group = parse(serde_json::json!({"expected_revision":1, "group":null}));
        let (g_label, g_group) = group.metadata_patch().unwrap();
        assert!(g_label.is_none());
        assert_eq!(g_group.as_deref(), Some(""));
        let label = parse(serde_json::json!({"expected_revision":1, "label":"alias"}));
        let (l_label, l_group) = label.metadata_patch().unwrap();
        assert_eq!(l_label.as_deref(), Some("alias"));
        assert!(l_group.is_none());
        // 非字符串/非 null 的元数据在 metadata_patch 处 400（而非静默忽略）。
        let bad = parse(serde_json::json!({"expected_revision":1,"group":42}));
        assert!(bad.metadata_patch().is_err());
        // Routing/setting fields are now captured and applied instead of 501.
        let concurrency = parse(serde_json::json!({"expected_revision":1,"maxConcurrent":4}));
        assert_eq!(
            concurrency.settings_patch().max_concurrent,
            Some(serde_json::json!(4))
        );
        let plain = parse(serde_json::json!({"expected_revision":1,"label":"x"}));
        assert!(plain.settings_patch().is_empty());
        // snake_case aliases and explicit null proxy (reset to system) work.
        let snake =
            parse(serde_json::json!({"expected_revision":2,"max_concurrent":0,"proxy":null}));
        assert_eq!(
            snake.settings_patch().max_concurrent,
            Some(serde_json::json!(0))
        );
        assert!(matches!(snake.settings_patch().proxy, Some(Value::Null)));
        // Unknown fields remain rejected.
        assert!(serde_json::from_value::<UpdateRequest>(
            serde_json::json!({"expected_revision":1,"bogusField":1})
        )
        .is_err());
    }

    #[test]
    fn summary_view_counts_statuses_without_a_fake_balance() {
        use crate::plugin_package::provider_accounts::{CreateInput, ProviderAccounts};
        use crate::plugin_package::source_match::source_locks::Lock;
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        let lock: Lock = serde_json::from_value(serde_json::json!({
            "id": "agent2api-wasm-summary",
            "version": "0.1.0",
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "a".repeat(64),
            "archive_sha256": "b".repeat(64),
            "archive_bytes": 5,
        }))
        .unwrap();
        store
            .put(
                "plugin_source_locks:v1",
                &serde_json::json!({"schema":1,"entries":[lock.clone()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let create = |provider: &str, now: u64| {
            accounts
                .create_plugin_bound(
                    CreateInput {
                        tenant_id: None,
                        channel_id: String::new(),
                        provider: provider.to_owned(),
                        source_lock: lock.clone(),
                        pre_enroll_account_id: None,
                    },
                    None,
                    "fixture-admin".into(),
                    now,
                )
                .unwrap()
        };
        let _a = create("provider-a", 1_000);
        let _b = create("provider-a", 1_001);
        let _c = create("provider-b", 1_002);
        let rows = accounts.list(1_003).unwrap();
        let refs: Vec<&crate::plugin_package::provider_accounts::AccountView> =
            rows.iter().collect();
        let summary = summary_view(&refs);
        assert_eq!(summary["total"], serde_json::json!(3));
        assert_eq!(summary["pending"], serde_json::json!(3));
        assert_eq!(summary["enabled"], serde_json::json!(0));
        assert_eq!(
            summary["providers"]["provider-a"]["total"],
            serde_json::json!(2)
        );
        assert_eq!(
            summary["providers"]["provider-b"]["pending"],
            serde_json::json!(1)
        );
        // No fabricated balance: the field is explicitly null with a reason.
        assert!(summary["balance"].is_null());
        assert_eq!(
            summary["reason"],
            serde_json::json!("provider_account_balance_requires_live_usage_runner")
        );
    }

    #[test]
    fn filter_accounts_returns_display_order_subset() {
        use crate::plugin_package::provider_accounts::{CreateInput, ProviderAccounts};
        use crate::plugin_package::source_match::source_locks::Lock;
        let dir = tempfile::tempdir().unwrap();
        let store = crate::storage::FileStore::open(dir.path().to_path_buf()).unwrap();
        let lock: Lock = serde_json::from_value(serde_json::json!({
            "id": "agent2api-wasm-filter",
            "version": "0.1.0",
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "a".repeat(64),
            "archive_sha256": "b".repeat(64),
            "archive_bytes": 5,
        }))
        .unwrap();
        store
            .put(
                "plugin_source_locks:v1",
                &serde_json::json!({"schema":1,"entries":[lock.clone()]}),
            )
            .unwrap();
        let accounts = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
        let make = |provider: &str, now: u64| {
            accounts
                .create_plugin_bound(
                    CreateInput {
                        tenant_id: None,
                        channel_id: String::new(),
                        provider: provider.to_owned(),
                        source_lock: lock.clone(),
                        pre_enroll_account_id: None,
                    },
                    None,
                    "fixture-admin".into(),
                    now,
                )
                .unwrap()
                .id()
                .to_owned()
        };
        let a1 = make("provider-a", 1_000);
        let _b1 = make("provider-b", 1_001);
        let a2 = make("provider-a", 1_002);
        let rows = accounts.list(1_003).unwrap();
        let q = ListQuery {
            provider: Some("provider-a".into()),
            ..Default::default()
        };
        let (ids, total) = filter_accounts(&rows, &q, &[]);
        assert_eq!(total, 2);
        assert_eq!(ids, vec![a1.as_str(), a2.as_str()]);
        // `all` is treated as no filter.
        let (all, total) = filter_accounts(
            &rows,
            &ListQuery {
                provider: Some("all".into()),
                ..Default::default()
            },
            &[],
        );
        assert_eq!(total, 3);
        assert_eq!(all.len(), 3);
    }

    /// 快照投影：没有回执 → `at: null, results: []`（不伪造读数）；
    /// 有多轮 → 只取 `started_at_ms` 最大的那一轮；`started_at_ms == 0`
    /// 的探测回执不算一轮；`account_id` 过滤只筛读数、不改 `at`。
    #[test]
    fn jobs_and_warmup_never_inherit_interactive_retries() {
        assert_eq!(UsageRead::SingleAttempt.attempts(3), 1);
        assert_eq!(UsageRead::SingleAttempt.attempts(10), 1);
        assert_eq!(UsageRead::Interactive.attempts(3), 4);
        assert_eq!(UsageRead::Interactive.attempts(0), 1);
        assert_eq!(UsageRead::Interactive.attempts(12), 11);
    }

    #[test]
    fn usage_snapshot_projects_only_the_latest_real_round() {
        // 空：不假装有快照，也不拿当前时间冒充 at。
        assert_eq!(latest_usage_round(Vec::new(), None), (None, Vec::new()));

        let receipt = |generation: u64, started: u64, checked: u64, balance: u64| UsageReceipt {
            generation,
            started_at_ms: started,
            checked_at_ms: checked,
            supported: true,
            reason: None,
            balance: Some(serde_json::Number::from(balance)),
            unit: Some("credits".to_owned()),
        };
        // 只有「定时探测」回执（started=0）→ 仍然没有一轮可用读数。
        assert_eq!(
            latest_usage_round(
                vec![("acc-a".to_owned(), "prov-a".to_owned(), receipt(1, 0, 0, 7))],
                None
            ),
            (None, Vec::new())
        );

        // 两轮：上一轮 started=1000，最近一轮 started=2000，只取最近一轮。
        let rows = vec![
            (
                "acc-a".to_owned(),
                "prov-a".to_owned(),
                receipt(1, 1_000, 1_050, 10),
            ),
            (
                "acc-b".to_owned(),
                "prov-b".to_owned(),
                receipt(1, 1_000, 1_050, 20),
            ),
            (
                "acc-a".to_owned(),
                "prov-a".to_owned(),
                receipt(1, 2_000, 2_050, 11),
            ),
        ];
        let (at, results) = latest_usage_round(rows.clone(), None);
        assert_eq!(at, Some(2_000));
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].account_id, "acc-a");
        assert!(results[0].supported);
        assert_eq!(
            results[0].fields.get("balance").and_then(Value::as_u64),
            Some(11)
        );
        let body = serde_json::to_value(&results).unwrap();
        assert_eq!(body[0]["fields"]["unit"], "credits");

        // account_id 过滤：只筛读数，`at` 仍是那一轮的时间。
        let (at, filtered) = latest_usage_round(rows, Some("acc-b"));
        assert_eq!(at, Some(2_000));
        assert!(
            filtered.is_empty(),
            "acc-b 最近一轮没有读数（它的回执在上一轮）"
        );

        // 不支持的回执：supported=false + reason 如实透出，不给假余额。
        let unsupported = UsageReceipt::project(
            1,
            3_000,
            3_010,
            &serde_json::json!({"supported": false, "reason": "provider_usage_query_unsupported"}),
        );
        let (at, results) = latest_usage_round(
            vec![("acc-c".to_owned(), "prov-c".to_owned(), unsupported)],
            None,
        );
        assert_eq!(at, Some(3_000));
        assert_eq!(
            results[0].reason.as_deref(),
            Some("provider_usage_query_unsupported")
        );
        let body = serde_json::to_value(&results).unwrap();
        assert!(body[0]["fields"].get("balance").is_none());
    }

    #[test]
    fn usage_receipt_is_bounded_generation_scoped_and_never_invents_zero() {
        let raw = serde_json::json!({"supported":true,"usage":{"available":0,"unit":"积分","user":"private-marker","opaque":{"token":"private-marker"}}});
        let valid = UsageReceipt::project(2, 100, 120, &raw);
        assert_eq!(valid.balance.as_ref().and_then(|n| n.as_u64()), Some(0));
        assert_eq!(valid.unit.as_deref(), Some("积分"));
        assert!(!serde_json::to_string(&valid)
            .unwrap()
            .contains("private-marker"));
        let missing = UsageReceipt::project(
            2,
            99,
            150,
            &serde_json::json!({"supported":true,"usage":{"credits":[]}}),
        );
        assert!(missing.balance.is_none() && !missing.newer_than(&valid));
        let failed = UsageReceipt::project(
            3,
            90,
            110,
            &serde_json::json!({"supported":false,"reason":"private-marker","usage":{"balance":0}}),
        );
        assert_eq!(failed.reason.as_deref(), Some("query_failed"));
        assert!(failed.balance.is_none() && failed.newer_than(&valid));
    }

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

    fn version_record(category: &str, installed: bool) -> serde_json::Value {
        serde_json::json!({
            "version": "1.0.0",
            "package_kind": "provider_wasm",
            "category": category,
            "source_id": "source-a",
            "source_revision": 1,
            "snapshot_revision": 1,
            "catalog_sha256": "a".repeat(64),
            "archive_sha256": "b".repeat(64),
            "archive_bytes": 10,
            "module_sha256": "c".repeat(64),
            "module_bytes": 5,
            "signature_state": "verified",
            "signature_detail": "ok",
            "verification_state": "verified",
            "permissions": {},
            "permissions_digest": "d".repeat(64),
            "approval": {
                "approved_by": "admin",
                "approved_at_utc_ms": 1,
                "revision": 1,
                "permissions_digest": "d".repeat(64),
                "archive_sha256": "b".repeat(64),
                "module_sha256": "c".repeat(64),
                "signature_state": "verified",
                "permission_change_confirmed": false
            },
            "installed": installed,
            "installed_at_utc_ms": 1,
            "last_activated_at_utc_ms": 1
        })
    }

    fn install_record(
        state: &str,
        active: Option<&str>,
        versions: &[(&str, &str, bool)],
    ) -> crate::plugin_package::center::InstallRecord {
        let versions = versions
            .iter()
            .map(|(version, category, installed)| {
                let mut record = version_record(category, *installed);
                record["version"] = serde_json::json!(version);
                ((*version).to_owned(), record)
            })
            .collect::<std::collections::BTreeMap<_, _>>();
        serde_json::from_value(serde_json::json!({
            "plugin_id": "plugin-a",
            "revision": 1,
            "state": state,
            "active_version": active,
            "versions": versions
        }))
        .unwrap()
    }

    #[test]
    fn installed_provider_record_only_accepts_installed_provider_versions() {
        let enabled = install_record("enabled", Some("1.0.0"), &[("1.0.0", "agent", true)]);
        let (version, record) = installed_provider_record(&enabled).unwrap();
        assert_eq!(version, "1.0.0");
        assert_eq!(
            record.category,
            crate::plugin_package::center::Category::Agent
        );

        let web = install_record("enabled", Some("2.0.0"), &[("2.0.0", "web", true)]);
        assert_eq!(installed_provider_record(&web).unwrap().0, "2.0.0");

        // Uninstalled installs and non-provider categories are excluded.
        let uninstalled = install_record("uninstalled", Some("1.0.0"), &[("1.0.0", "agent", true)]);
        assert!(installed_provider_record(&uninstalled).is_none());
        let task = install_record(
            "enabled",
            Some("1.0.0"),
            &[("1.0.0", "scheduled_task", true)],
        );
        assert!(installed_provider_record(&task).is_none());
        let collector = install_record(
            "enabled",
            Some("1.0.0"),
            &[("1.0.0", "local_collector", true)],
        );
        assert!(installed_provider_record(&collector).is_none());
        let not_installed = install_record("approved", Some("1.0.0"), &[("1.0.0", "agent", false)]);
        assert!(installed_provider_record(&not_installed).is_none());

        // Without an installed active version, the newest installed one is used.
        let fallback = install_record(
            "enabled",
            Some("9.9.9"),
            &[("1.0.0", "agent", true), ("1.1.0", "agent", true)],
        );
        assert_eq!(installed_provider_record(&fallback).unwrap().0, "1.1.0");
    }

    #[test]
    fn installed_plugin_locks_derive_exact_evidence_and_reject_tampering() {
        let enabled = install_record("enabled", Some("1.0.0"), &[("1.0.0", "agent", true)]);
        let derived = installed_plugin_locks(&enabled);
        assert_eq!(derived.len(), 1);
        let lock = &derived[0];
        let value = serde_json::to_value(lock).unwrap();
        assert_eq!(value["id"], "plugin-a");
        assert_eq!(value["version"], "1.0.0");
        assert_eq!(value["target"], "wasm32-unknown-unknown");
        assert_eq!(value["catalog_sha256"], "a".repeat(64));
        assert_eq!(value["archive_sha256"], "b".repeat(64));
        assert_eq!(value["archive_bytes"], 10);
        // The derived lock is accepted with an empty recorded KV list
        // (production shape: installs come from catalog/upstream discovery).
        assert!(source_lock_authorized(&derived, &[], lock));

        // Tampered version / digests / byte count are rejected field by field.
        for tampered in [
            serde_json::json!({"id": "plugin-a", "version": "1.0.1", "target": "wasm32-unknown-unknown", "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 10}),
            serde_json::json!({"id": "plugin-a", "version": "1.0.0", "target": "wasm32-unknown-unknown", "catalog_sha256": "c".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 10}),
            serde_json::json!({"id": "plugin-a", "version": "1.0.0", "target": "wasm32-unknown-unknown", "catalog_sha256": "a".repeat(64), "archive_sha256": "d".repeat(64), "archive_bytes": 10}),
            serde_json::json!({"id": "plugin-a", "version": "1.0.0", "target": "wasm32-unknown-unknown", "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 11}),
            serde_json::json!({"id": "plugin-b", "version": "1.0.0", "target": "wasm32-unknown-unknown", "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 10}),
        ] {
            let tampered: PluginLock = serde_json::from_value(tampered).unwrap();
            assert!(!source_lock_authorized(&derived, &[], &tampered));
        }

        // Non-provider categories and non-installed/uninstalled records derive nothing.
        for skip in [
            install_record(
                "enabled",
                Some("1.0.0"),
                &[("1.0.0", "scheduled_task", true)],
            ),
            install_record(
                "enabled",
                Some("1.0.0"),
                &[("1.0.0", "local_collector", true)],
            ),
            install_record("uninstalled", Some("1.0.0"), &[("1.0.0", "agent", true)]),
            install_record("approved", Some("1.0.0"), &[("1.0.0", "agent", false)]),
        ] {
            assert!(installed_plugin_locks(&skip).is_empty());
        }

        // Every installed provider version derives its own lock; recorded KV
        // locks merge in deduped by (id, version, target).
        let multiple = install_record(
            "enabled",
            Some("1.1.0"),
            &[("1.0.0", "agent", true), ("1.1.0", "web", true)],
        );
        let derived = installed_plugin_locks(&multiple);
        let versions: Vec<_> = derived.iter().map(|lock| lock.version()).collect();
        assert_eq!(versions, ["1.0.0", "1.1.0"]);
        let duplicate: PluginLock = serde_json::from_value(serde_json::json!({
            "id": "plugin-a", "version": "1.0.0", "target": "wasm32-unknown-unknown",
            "catalog_sha256": "a".repeat(64), "archive_sha256": "b".repeat(64), "archive_bytes": 10,
        }))
        .unwrap();
        let extra: PluginLock = serde_json::from_value(serde_json::json!({
            "id": "plugin-a", "version": "0.9.0", "target": "wasm32-unknown-unknown",
            "catalog_sha256": "e".repeat(64), "archive_sha256": "f".repeat(64), "archive_bytes": 99,
        }))
        .unwrap();
        let merged = merge_plugin_locks(derived.clone(), [duplicate.clone(), extra.clone()]);
        let versions: Vec<_> = merged.iter().map(|lock| lock.version()).collect();
        assert_eq!(versions, ["0.9.0", "1.0.0", "1.1.0"]);
        assert!(source_lock_authorized(
            &derived,
            std::slice::from_ref(&extra),
            &extra
        ));
        assert!(source_lock_authorized(
            &derived,
            std::slice::from_ref(&extra),
            &duplicate
        ));
        // A recorded-only lock is not derivable from the install record, but is
        // still authorized through the recorded KV evidence list.
        assert!(!source_lock_authorized(&derived, &[], &extra));
    }
}
