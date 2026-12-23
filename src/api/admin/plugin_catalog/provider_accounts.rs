//! Admin-only provider account lifecycle bound to plugin supply channels or
//! directly to installed provider plugins. Credentials and login context stay
//! server-side; responses never include them.
pub(crate) mod usage_jobs;

use axum::{
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    Json,
};
#[cfg(feature = "sqlite-kv")]
use axum::extract::Query;
#[cfg(feature = "sqlite-kv")]
use serde::{Deserialize, Serialize};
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
    /// Omitted preserves; null/blank explicitly clears the respective field.
    #[serde(default, deserialize_with = "metadata_patch_field")]
    label: Option<String>,
    #[serde(default, deserialize_with = "metadata_patch_field")]
    group: Option<String>,
}

#[cfg(feature = "sqlite-kv")]
fn metadata_patch_field<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    // Only called for a present key; default (missing) stays None.
    Option::<String>::deserialize(deserializer).map(|value| Some(value.unwrap_or_default()))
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
    expected_revision: Option<u64>,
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
        ok_data(serde_json::json!({ "providers": providers }))
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        Err(unavailable())
    }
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
                serde_json::json!({"account": account, "usage_snapshot": receipt,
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
#[derive(Clone, Deserialize, Serialize)]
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
async fn query_single_account_usage(
    account: &crate::plugin_package::provider_accounts::AccountView,
) -> Value {
    use std::time::Duration;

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
    let binding = ProviderAuthBinding {
        tenant_id: account.tenant_id().to_owned(),
        account_id: account.id().to_owned(),
        account_generation: account.generation(),
        plugin_id: lock.id().to_owned(),
        plugin_version: lock.version().to_owned(),
        package_sha256: Some(lock.archive_sha256().to_owned()),
        source_lock: None,
    };
    let call = ProviderAuthCall::new(
        binding,
        METHOD_USAGE_QUERY,
        serde_json::json!({ "account": account.id() }),
        Duration::from_secs(15),
    );
    match invoke_provider_checkin_readonly(&lease, call).await {
        Ok(outcome) => serde_json::json!({
            "account_id": account.id(),
            "provider": account.provider(),
            "supported": true,
            "usage": outcome.result,
        }),
        Err(failure) => {
            let reason = match failure.code.as_str() {
                "unsupported" | "no_method" | "method_not_found" => {
                    "provider_usage_query_unsupported"
                }
                other => other,
            };
            serde_json::json!({
                "account_id": account.id(),
                "provider": account.provider(),
                "supported": false,
                "reason": reason,
                "message": failure.message,
            })
        }
    }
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
        let semaphore = Arc::new(tokio::sync::Semaphore::new(4));
        let mut results_by_id: std::collections::HashMap<String, Value> =
            std::collections::HashMap::with_capacity(account_count);
        let pending_meta: Vec<(String, String)> = rows
            .iter()
            .map(|a| (a.id().to_owned(), a.provider().to_owned()))
            .collect();
        let mut tasks = futures::stream::FuturesUnordered::new();
        for account in rows {
            let semaphore = semaphore.clone();
            tasks.push(async move {
                let _permit = semaphore.acquire_owned().await.ok();
                let id = account.id().to_owned();
                let provider = account.provider().to_owned();
                let value = match tokio::time::timeout(
                    Duration::from_secs(20),
                    query_single_account_usage(&account),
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
        let mut result = query_single_account_usage(&account).await;
        let receipt = UsageReceipt::project(account.generation(), started, now_ms(), &result);
        let store = state.alert_store.clone();
        let generation = account.generation();
        let account_id = account.id().to_owned();
        let key = usage_receipt_key(&account_id);
        // Never retry the upstream request on a persistence failure. A newer
        // generation or later-started query always wins the receipt slot.
        let saved = run_value(state, move |accounts| {
            let current = accounts.get(&account_id, now_ms())?;
            if current.status() != provider_accounts::Status::Active
                || !current.credential_present()
                || current.generation() != generation
            {
                return Ok(Value::Null);
            }
            let winner = store.mutate::<UsageReceipt, _>(&key, move |previous| {
                Ok(match previous {
                    Some(previous) if !receipt.newer_than(&previous) => previous,
                    _ => receipt,
                })
            })?;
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
                .into_iter()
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
            Ok::<_, anyhow::Error>(latest_usage_round(receipts, wanted.as_deref()))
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
        use crate::plugin_package::provider_accounts::{CreateInput, CreateRequest};
        let request: CreateRequest = read_json(request, 8 * 1024).await?;
        let channel_id = request.channel_id.unwrap_or_default();
        let (provider, direct_plugin_binding) = if channel_id.is_empty() {
            // A2A parity: bind directly to an installed provider plugin.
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
            // Legacy plugin supply channel binding stays supported and still
            // requires a locally recorded KV source lock.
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
            let account = if direct_plugin_binding {
                accounts.create_plugin_bound(
                    input,
                    expected_pre_enroll_revision,
                    actor,
                    now_ms(),
                )?
            } else {
                accounts.create_with_mapping_revision(
                    input,
                    expected_pre_enroll_revision,
                    actor,
                    now_ms(),
                )?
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
                    group: input.group,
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
    fn metadata_patch_distinguishes_omitted_null_and_text() {
        let parse = |value| serde_json::from_value::<UpdateRequest>(value).unwrap();
        let group = parse(serde_json::json!({"expected_revision":1, "group":null}));
        assert!(group.label.is_none());
        assert_eq!(group.group.as_deref(), Some(""));
        let label = parse(serde_json::json!({"expected_revision":1, "label":"alias"}));
        assert_eq!(label.label.as_deref(), Some("alias"));
        assert!(label.group.is_none());
        assert!(serde_json::from_value::<UpdateRequest>(
            serde_json::json!({"expected_revision":1,"group":42})
        )
        .is_err());
    }

    /// 快照投影：没有回执 → `at: null, results: []`（不伪造读数）；
    /// 有多轮 → 只取 `started_at_ms` 最大的那一轮；`started_at_ms == 0`
    /// 的探测回执不算一轮；`account_id` 过滤只筛读数、不改 `at`。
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
