//! Non-runnable supplier plugin metadata for an explicitly local instance.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::catalog_runtime::RuntimeCatalogModels;
use super::provider_accounts::CatalogCredentialFence;
use super::source_match::source_locks::{self, Lock};
use crate::bridge::plugin::{PluginRouteBinding, PluginRouteMode, PluginRouteRole};
use crate::storage::FileStore;

mod route_history;
mod route_impact;
#[cfg(test)]
mod tests;

pub(super) const KEY: &str = "plugin_account_pre_enrollments:v1";
const AUDIT: &str = "plugin_account_pre_enrollment_audit:v1";
const MAX_ACCOUNTS: usize = 128;
// Align with the A2A provider catalog contract (up to 4096 records, ids up to
// 512 bytes) while keeping a bounded per-account draft: CodeArts caps its own
// catalog at 1024 entries and upstream persists at most 256 KiB per account.
pub(crate) const MAX_MODELS: usize = 1024;
pub(crate) const MAX_MODEL_ID_BYTES: usize = 512;
const MAX_MODEL_BYTES: usize = 256 * 1024;
const MAX_ALIASES: usize = MAX_MODELS;
const MAX_ALIAS_BYTES: usize = 256 * 1024;
const MAX_SYNC_ERROR_BYTES: usize = 64;
const MAX_CATALOG_REVISION: u16 = 4096;
const MAX_ROUTE_CHANNELS: usize = 32;
const MAX_ROUTE_ACCOUNTS: usize = 64;
const MAX_ROUTE_ID_BYTES: usize = 64;
const MAX_ROUTE_PRIORITY: i64 = 1_000_000;
const MAX_ROUTE_WEIGHT: u32 = 1_000;
const ROUTE_AUDIT: &str = "plugin_account_route_audit:v1";
#[allow(dead_code)] // shared contract used by tests and the UI blocker list
pub(crate) const PUBLICATION_BLOCKERS: [&str; 3] = [
    "runner_unavailable",
    "validation_missing",
    "shared_authority_unavailable",
];

#[derive(Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("local plugin account metadata storage unavailable")]
    Storage,
    #[error("invalid plugin account metadata input")]
    Input,
    #[error("no exact recorded source-lock evidence")]
    EvidenceMissing,
    #[error("plugin account pre-enrollment not found")]
    NotFound,
    #[error("plugin account or catalog changed, or its state does not permit the operation")]
    Conflict,
    #[error("plugin model publication is blocked: {0:?}")]
    PublicationBlocked(Vec<&'static str>),
    #[error("plugin account metadata capacity reached")]
    Capacity,
    #[error("plugin account metadata integrity error")]
    Corrupt,
    #[error("plugin catalog revision exhausted")]
    Exhausted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    PreEnrolled,
    Revoked,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Account {
    pub(crate) id: String,
    pub(crate) instance_id: String,
    pub(crate) revision: u64,
    pub(crate) status: Status,
    pub(crate) source_lock: Lock,
    pub(crate) runtime_authorized: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevokeInput {
    expected_revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CatalogInput {
    expected_account_revision: u64,
    expected_catalog_revision: u16,
    model_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum CatalogAction {
    Approve,
    Publish,
    Unpublish,
    Revoke,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CatalogChangeInput {
    expected_account_revision: u64,
    expected_catalog_revision: u16,
    action: CatalogAction,
    model_ids: Option<Vec<String>>,
    #[serde(default)]
    aliases: Option<Vec<AliasBinding>>,
    #[serde(default)]
    account_id: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SyncInput {
    pub(crate) expected_account_revision: u64,
    pub(crate) expected_catalog_revision: u16,
}

/// Server-derived plugin identity for one sync attempt, read from the
/// account's immutable source lock before invoking the runtime.
#[derive(Clone, Debug)]
pub(crate) struct CatalogSyncTarget {
    account_id: String,
    pub(crate) source_lock: Lock,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ValidationInput {
    pub(crate) expected_account_revision: u64,
    pub(crate) expected_catalog_revision: u16,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RouteChannelInput {
    #[serde(default)]
    pub(crate) use_account_order: Option<bool>,
    pub(crate) expected_revision: u64,
    pub(crate) expected_route_version: Option<u64>,
    pub(crate) expected_impact_token: Option<String>,
    pub(crate) name: String,
    pub(crate) mode: PluginRouteMode,
    pub(crate) accounts: Vec<RouteChannelAccount>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RouteChannelAccount {
    pub(crate) account_id: String,
    pub(crate) role: PluginRouteRole,
    pub(crate) priority: i64,
    pub(crate) weight: u32,
    pub(crate) available: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RouteChannel {
    #[serde(default, skip_serializing_if = "is_false")]
    use_account_order: bool,
    channel_id: String,
    name: String,
    mode: PluginRouteMode,
    accounts: Vec<RouteChannelAccount>,
    revision: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AccountValidation {
    account_id: String,
    account_revision: u64,
    catalog_revision: u16,
    source_lock: Lock,
    model_ids: Vec<String>,
    validated_at_ms: i64,
}

#[derive(Serialize)]
pub(crate) struct ValidationTarget {
    pub(crate) account_id: String,
    pub(crate) account_revision: u64,
    pub(crate) catalog_revision: u16,
    pub(crate) plugin_id: String,
    pub(crate) plugin_version: String,
    pub(crate) target: String,
    pub(crate) model_ids: Vec<String>,
}

#[derive(Serialize)]
pub(crate) struct RouteNetworkChannelAccountView {
    account_id: String,
    role: &'static str,
    priority: i64,
    weight: u32,
    available: bool,
    account_status: &'static str,
    reason: Option<&'static str>,
}

#[derive(Serialize)]
pub(crate) struct RouteNetworkChannelView {
    use_account_order: bool,
    channel_id: String,
    name: String,
    mode: &'static str,
    revision: u64,
    accounts: Vec<RouteNetworkChannelAccountView>,
}

#[derive(Eq, PartialEq, Serialize)]
pub(crate) struct RouteNetworkCandidateView {
    public_model: String,
    model_id: String,
    account_id: String,
    plugin_id: String,
    plugin_version: String,
    target: String,
    catalog_revision: u16,
    route_version: u64,
    channel_id: Option<String>,
    channel_name: Option<String>,
    mode: Option<&'static str>,
    role: Option<&'static str>,
    priority: Option<i64>,
    weight: Option<u32>,
    eligible: bool,
    reason: &'static str,
}

#[derive(Serialize)]
pub(crate) struct RouteNetworkModelView {
    public_model: String,
    candidates: Vec<RouteNetworkCandidateView>,
}

#[derive(Serialize)]
pub(crate) struct RouteNetworkView {
    supports_account_order: bool,
    route_version: u64,
    runner_ready: bool,
    channels: Vec<RouteNetworkChannelView>,
    models: Vec<RouteNetworkModelView>,
}

#[derive(Serialize)]
pub(crate) struct PluginRouteImpactRoute {
    pub(crate) channel_id: String,
    pub(crate) name: String,
    pub(crate) account_count: usize,
}

#[derive(Serialize)]
pub(crate) struct PluginRouteImpact {
    pub(crate) public_aliases: Vec<String>,
    pub(crate) routes: Vec<PluginRouteImpactRoute>,
}

#[derive(Serialize)]
pub(crate) struct RouteDispatchPlanView {
    route_version: u64,
    runner_ready: bool,
    public_model: Option<String>,
    candidates: Vec<RouteNetworkCandidateView>,
}

/// Server-computed result of a runtime model sync attempt. Never accepted
/// from HTTP request bodies.
#[derive(Clone, Debug)]
enum SyncOutcome {
    Synced { model_ids: Vec<String> },
    Failed { error_code: String },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct AliasBinding {
    alias: String,
    model_id: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum CatalogOrigin {
    #[default]
    ManualStaging,
    PluginSync,
}

impl CatalogOrigin {
    fn as_str(self) -> &'static str {
        match self {
            Self::ManualStaging => "manual_staging",
            Self::PluginSync => "plugin_sync",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum CatalogSyncState {
    #[default]
    Manual,
    Fresh,
    Stale,
}

impl CatalogSyncState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Fresh => "fresh",
            Self::Stale => "stale",
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
enum CatalogReview {
    #[default]
    Draft,
    Approved {
        model_ids: Vec<String>,
        #[serde(default)]
        aliases: Vec<AliasBinding>,
        #[serde(default)]
        account_id: String,
    },
    Revoked,
}

impl CatalogReview {
    fn is_draft(&self) -> bool {
        matches!(self, Self::Draft)
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CatalogDraft {
    catalog_revision: u16,
    model_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "CatalogReview::is_draft")]
    review: CatalogReview,
    #[serde(default)]
    origin: CatalogOrigin,
    #[serde(default)]
    sync_state: CatalogSyncState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sync_error: Option<String>,
    #[serde(default)]
    sync_attempt: u64,
    #[serde(default)]
    last_success_revision: u16,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PublishedAccount {
    account_revision: u64,
    catalog_revision: u16,
    source_lock: Lock,
    model_ids: Vec<String>,
    aliases: Vec<AliasBinding>,
    route_version: u64,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RouteBook {
    version: u64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    published: BTreeMap<String, PublishedAccount>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    channels: BTreeMap<String, RouteChannel>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    validations: BTreeMap<String, AccountValidation>,
}

#[derive(Debug, Eq, PartialEq, Serialize)]
struct ModelRoutePreflight {
    model_id: String,
    route_eligible: bool,
    reason: &'static str,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct PublishedModelView {
    public_model: String,
    model_id: String,
    account_id: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct Catalog {
    instance_id: String,
    account_id: String,
    account_revision: u64,
    source_lock: Lock,
    catalog_revision: u16,
    model_ids: Vec<String>,
    origin: &'static str,
    state: &'static str,
    approved_model_ids: Vec<String>,
    approved_aliases: Vec<AliasBinding>,
    sync_state: &'static str,
    sync_error: Option<String>,
    // Administrative explanation for this exact account, source lock and
    // catalog revision; not an authorization or customer-visible route.
    route_preflight: Vec<ModelRoutePreflight>,
    publication_blockers: Vec<&'static str>,
    published: bool,
    customer_visible: bool,
    route_eligible: bool,
    route_version: u64,
    published_models: Vec<PublishedModelView>,
}

impl Catalog {
    fn from_book(book: &Book, account: &Account, runtime_ready: bool) -> Self {
        let draft = book.catalogs.get(&account.id);
        let (
            catalog_revision,
            model_ids,
            state,
            approved_model_ids,
            approved_aliases,
            origin,
            sync_state,
            sync_error,
        ) = match draft {
            None => (
                0,
                Vec::new(),
                "not_staged",
                Vec::new(),
                Vec::new(),
                "manual_staging",
                "manual",
                None,
            ),
            Some(record) => {
                let (state, approved, aliases) = match &record.review {
                    CatalogReview::Draft => ("draft", Vec::new(), Vec::new()),
                    CatalogReview::Approved {
                        model_ids, aliases, ..
                    } => ("approved", model_ids.clone(), aliases.clone()),
                    CatalogReview::Revoked => ("revoked", Vec::new(), Vec::new()),
                };
                (
                    record.catalog_revision,
                    record.model_ids.clone(),
                    state,
                    approved,
                    aliases,
                    record.origin.as_str(),
                    record.sync_state.as_str(),
                    record.sync_error.clone(),
                )
            }
        };
        let route_preflight = model_ids
            .iter()
            .map(|id| book.model_route_preflight(&account.id, id, runtime_ready))
            .collect::<Vec<_>>();
        let published = book.publication_live(&account.id).is_some();
        let published_models: Vec<PublishedModelView> = if published {
            approved_aliases
                .iter()
                .map(|binding| PublishedModelView {
                    public_model: binding.alias.clone(),
                    model_id: binding.model_id.clone(),
                    account_id: account.id.clone(),
                })
                .collect()
        } else {
            Vec::new()
        };
        let route_eligible = route_preflight.iter().any(|row| row.route_eligible);
        let publication_blockers = if published && route_eligible {
            Vec::new()
        } else {
            publication_blockers_for(book, account, draft, runtime_ready)
        };
        let customer_visible = published && route_eligible && !published_models.is_empty();
        Self {
            instance_id: account.instance_id.clone(),
            account_id: account.id.clone(),
            account_revision: account.revision,
            source_lock: account.source_lock.clone(),
            catalog_revision,
            model_ids,
            origin,
            state,
            approved_model_ids,
            approved_aliases,
            sync_state,
            sync_error,
            route_preflight,
            publication_blockers,
            published,
            customer_visible,
            route_eligible,
            route_version: book.routes.version,
            published_models,
        }
    }
}

/// Source descriptor shared by unified account-catalog rows.
#[derive(Clone, Serialize)]
pub(crate) struct AccountCatalogSourceView {
    pub(crate) kind: &'static str,
    pub(crate) account_id: String,
    pub(crate) provider: String,
    pub(crate) plugin_version: String,
    pub(crate) target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) source_label: Option<String>,
}

#[derive(Clone, Serialize)]
pub(crate) struct AccountCatalogModelView {
    pub(crate) model_key: String,
    pub(crate) account_id: String,
    pub(crate) provider: String,
    pub(crate) model_id: String,
    pub(crate) catalog_revision: u16,
    pub(crate) origin: &'static str,
    pub(crate) audited: bool,
    pub(crate) aliases: Vec<String>,
    pub(crate) published: bool,
    pub(crate) published_aliases: Vec<String>,
    pub(crate) route_available: bool,
    pub(crate) reason_code: &'static str,
    pub(crate) publication_blockers: Vec<&'static str>,
    pub(crate) source: AccountCatalogSourceView,
}

#[derive(Clone, Serialize)]
pub(crate) struct AccountCatalogAliasSourceView {
    pub(crate) account_id: String,
    pub(crate) provider: String,
    pub(crate) model_id: String,
    pub(crate) alias: String,
    pub(crate) audited: bool,
    pub(crate) published: bool,
    pub(crate) route_available: bool,
    pub(crate) reason_code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) customer_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) customer_reason_code: Option<&'static str>,
}

#[derive(Serialize)]
pub(crate) struct AccountCatalogAliasView {
    pub(crate) alias_key: String,
    pub(crate) public_model: String,
    pub(crate) route_available: bool,
    pub(crate) conflict: bool,
    pub(crate) sources: Vec<AccountCatalogAliasSourceView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) customer_available: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) customer_reason_code: Option<&'static str>,
}

/// Live publication snapshot version: the exact account/catalog/route
/// revisions dispatch binds for this account.
#[derive(Clone, Serialize)]
pub(crate) struct AccountCatalogPublishedSnapshot {
    pub(crate) account_revision: u64,
    pub(crate) catalog_revision: u16,
    pub(crate) route_version: u64,
    pub(crate) model_ids: Vec<String>,
    pub(crate) aliases: Vec<AliasBinding>,
}

#[derive(Serialize)]
pub(crate) struct AccountCatalogAccountView {
    pub(crate) account_id: String,
    pub(crate) instance_id: String,
    pub(crate) provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) provider_label: Option<String>,
    pub(crate) plugin_version: String,
    pub(crate) target: String,
    pub(crate) source_lock: Lock,
    pub(crate) account_revision: u64,
    pub(crate) account_status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) provider_account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) provider_account_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) account_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) dispatch_eligible: Option<bool>,
    pub(crate) catalog_revision: u16,
    pub(crate) catalog_state: &'static str,
    pub(crate) origin: &'static str,
    pub(crate) sync_state: &'static str,
    pub(crate) sync_error: Option<String>,
    pub(crate) staged_models: Vec<String>,
    pub(crate) audited_model_ids: Vec<String>,
    pub(crate) approved_aliases: Vec<AliasBinding>,
    pub(crate) published: bool,
    /// Exact live publication snapshot (what dispatch currently binds);
    /// absent when the account has no live publication.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) published_snapshot: Option<AccountCatalogPublishedSnapshot>,
    pub(crate) published_models: Vec<PublishedModelView>,
    pub(crate) publication_blockers: Vec<&'static str>,
    pub(crate) route_available: bool,
    pub(crate) models: Vec<AccountCatalogModelView>,
    pub(crate) source: AccountCatalogSourceView,
}

/// Unified account-level catalog + publication/route projection for model
/// management. Every row is keyed by server identity (`account_id` is the
/// pre-enrollment route account; `model_key` is `<account_id>:<model_id>`).
/// Status fields are independent: `audited`, `published`, `route_available`.
/// Customer availability is layered by the API handler (pricing/hidden/group/
/// key gates) using the same predicates as the data plane.
#[derive(Serialize)]
pub(crate) struct UnifiedAccountCatalogView {
    pub(crate) route_version: u64,
    pub(crate) runner_ready: bool,
    pub(crate) accounts: Vec<AccountCatalogAccountView>,
    pub(crate) aliases: Vec<AccountCatalogAliasView>,
}

fn next_catalog_revision(current: u16) -> anyhow::Result<u16> {
    anyhow::ensure!(current < MAX_CATALOG_REVISION, Refusal::Capacity);
    Ok(current + 1)
}

fn valid_approval(ids: &[String], staged: &[String]) -> bool {
    let mut normalized = HashSet::new();
    !ids.is_empty()
        && valid_models(ids)
        && ids
            .iter()
            .all(|id| staged.contains(id) && normalized.insert(id.to_ascii_lowercase()))
}

fn valid_aliases(aliases: &[AliasBinding], approved: &[String]) -> bool {
    if aliases.len() > MAX_ALIASES {
        return false;
    }
    let mut seen = HashSet::new();
    let mut bytes = 0usize;
    aliases.iter().all(|binding| {
        bytes += binding.alias.len();
        (1..=MAX_MODEL_ID_BYTES).contains(&binding.alias.len())
            && bytes <= MAX_ALIAS_BYTES
            && binding.alias.trim() == binding.alias
            && !binding.alias.chars().any(char::is_control)
            && approved.contains(&binding.model_id)
            && seen.insert(binding.alias.to_ascii_lowercase())
    })
}

fn valid_error_code(code: &str) -> bool {
    (1..=MAX_SYNC_ERROR_BYTES).contains(&code.len())
        && code.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
        })
}

pub(crate) fn valid_models(ids: &[String]) -> bool {
    if ids.len() > MAX_MODELS {
        return false;
    }
    let mut seen = HashSet::new();
    let mut bytes = 0;
    ids.iter().all(|id| {
        bytes += id.len();
        (1..=MAX_MODEL_ID_BYTES).contains(&id.len())
            && bytes <= MAX_MODEL_BYTES
            && id.trim() == id
            && !id.chars().any(char::is_control)
            && seen.insert(id.as_str())
    })
}

fn valid_route_channel_id(id: &str) -> bool {
    (1..=MAX_ROUTE_ID_BYTES).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn valid_route_name(name: &str) -> bool {
    (1..=128).contains(&name.len()) && name.trim() == name && !name.chars().any(char::is_control)
}

fn valid_route_accounts(accounts: &[RouteChannelAccount]) -> bool {
    if !(1..=MAX_ROUTE_ACCOUNTS).contains(&accounts.len()) {
        return false;
    }
    let mut seen = HashSet::new();
    accounts.iter().all(|account| {
        canonical_uuid(&account.account_id)
            && seen.insert(account.account_id.as_str())
            && (-MAX_ROUTE_PRIORITY..=MAX_ROUTE_PRIORITY).contains(&account.priority)
            && (1..=MAX_ROUTE_WEIGHT).contains(&account.weight)
    })
}

fn validation_matches(book: &Book, account: &Account, draft: &CatalogDraft) -> bool {
    let Some(validation) = book.routes.validations.get(&account.id) else {
        return false;
    };
    validation.account_id == account.id
        && validation.account_revision == account.revision
        && validation.source_lock == account.source_lock
        && validation.model_ids == draft.model_ids
}

fn membership_order<'a>(
    channel: &'a RouteChannel,
    member: &'a RouteChannelAccount,
) -> (
    u8,
    std::cmp::Reverse<i64>,
    std::cmp::Reverse<u32>,
    &'a str,
    &'a str,
) {
    let role = match member.role {
        PluginRouteRole::Primary => 0,
        PluginRouteRole::Backup => 1,
    };
    (
        role,
        std::cmp::Reverse(member.priority),
        std::cmp::Reverse(member.weight),
        channel.channel_id.as_str(),
        member.account_id.as_str(),
    )
}

fn best_membership<'a>(
    book: &'a Book,
    account_id: &str,
) -> Option<(&'a RouteChannel, &'a RouteChannelAccount)> {
    book.routes
        .channels
        .values()
        .filter_map(|channel| {
            channel
                .accounts
                .iter()
                .find(|member| member.account_id == account_id)
                .map(|member| (channel, member))
        })
        .min_by_key(|(channel, member)| membership_order(channel, member))
}

fn available_membership<'a>(
    book: &'a Book,
    account_id: &str,
) -> Option<(&'a RouteChannel, &'a RouteChannelAccount)> {
    book.routes
        .channels
        .values()
        .filter_map(|channel| {
            channel
                .accounts
                .iter()
                .find(|member| member.account_id == account_id && member.available)
                .map(|member| (channel, member))
        })
        .min_by_key(|(channel, member)| membership_order(channel, member))
}

fn publication_readiness(
    book: &Book,
    account: &Account,
    draft: &CatalogDraft,
    runtime_ready: bool,
) -> Vec<&'static str> {
    let mut blockers = Vec::new();
    if !runtime_ready {
        blockers.push("runner_unavailable");
    }
    if !validation_matches(book, account, draft) {
        blockers.push("validation_missing");
    }
    if available_membership(book, &account.id).is_none() {
        blockers.push("shared_authority_unavailable");
    }
    blockers
}

fn publication_blockers_for(
    book: &Book,
    account: &Account,
    draft: Option<&CatalogDraft>,
    runtime_ready: bool,
) -> Vec<&'static str> {
    let Some(record) = draft else {
        return vec!["not_staged"];
    };
    match &record.review {
        CatalogReview::Revoked => vec!["review_revoked"],
        CatalogReview::Draft => vec!["model_not_approved"],
        CatalogReview::Approved {
            model_ids,
            aliases,
            account_id,
        } => {
            let mut blockers = Vec::new();
            if account_id.is_empty() || account_id != &account.id {
                blockers.push("account_binding_missing");
            }
            if aliases.is_empty() {
                blockers.push("alias_binding_missing");
            }
            if record.origin == CatalogOrigin::PluginSync
                && record.sync_state == CatalogSyncState::Stale
            {
                blockers.push("catalog_stale");
            }
            if (!valid_approval(model_ids, &record.model_ids) || !valid_aliases(aliases, model_ids))
                && !blockers.contains(&"model_not_approved")
            {
                blockers.push("model_not_approved");
            }
            if blockers.is_empty() {
                blockers.extend(publication_readiness(book, account, record, runtime_ready));
            }
            blockers
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Book {
    schema: u8,
    instance_id: String,
    accounts: Vec<Account>,
    // The account book transaction binds drafts and reviews to immutable
    // source locks and removes them when account revocation writes its tombstone.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    catalogs: BTreeMap<String, CatalogDraft>,
    #[serde(default)]
    routes: RouteBook,
}

impl Book {
    fn new() -> Self {
        Self {
            schema: 1,
            instance_id: Uuid::new_v4().to_string(),
            accounts: Vec::new(),
            catalogs: BTreeMap::new(),
            routes: RouteBook::default(),
        }
    }

    // Provider bindings must not make a previously configured route live.
    // Caller reads this book under the same transaction as the provider write.
    pub(super) fn accepts_provider_binding(
        &self,
        account_id: &str,
        expected_revision: u64,
        source_lock: &Lock,
    ) -> anyhow::Result<bool> {
        self.validate()?;
        let matches = self.accounts.iter().any(|account| {
            account.id == account_id
                && account.status == Status::PreEnrolled
                && account.revision == expected_revision
                && &account.source_lock == source_lock
                && !account.runtime_authorized
        });
        let configured = self.routes.channels.values().any(|channel| {
            channel
                .accounts
                .iter()
                .any(|entry| entry.account_id == account_id)
        });
        Ok(matches
            && !configured
            && !self.routes.published.contains_key(account_id)
            && !self.routes.validations.contains_key(account_id))
    }

    pub(super) fn prepare_private_binding(
        prior: Option<Self>,
        source_lock: Lock,
        actor: &str,
    ) -> anyhow::Result<(Self, String, (String, serde_json::Value))> {
        let mut book = prior.unwrap_or_else(Self::new);
        book.validate()?;
        anyhow::ensure!(book.accounts.len() < MAX_ACCOUNTS, Refusal::Capacity);
        let id = Uuid::new_v4().to_string();
        anyhow::ensure!(
            book.accounts.iter().all(|account| account.id != id),
            Refusal::Corrupt
        );
        let account = Account {
            id: id.clone(),
            instance_id: book.instance_id.clone(),
            revision: 1,
            status: Status::PreEnrolled,
            source_lock,
            runtime_authorized: false,
        };
        let event = audit(&account, actor, "pre_enrolled");
        book.accounts.push(account);
        Ok((book, id, event))
    }

    fn publication_live(&self, account_id: &str) -> Option<&PublishedAccount> {
        let account = self.accounts.iter().find(|row| row.id == account_id)?;
        if account.status != Status::PreEnrolled {
            return None;
        }
        let published = self.routes.published.get(account_id)?;
        if published.account_revision != account.revision
            || published.source_lock != account.source_lock
        {
            return None;
        }
        let draft = self.catalogs.get(account_id)?;
        let CatalogReview::Approved {
            model_ids,
            aliases,
            account_id: bound_account,
        } = &draft.review
        else {
            return None;
        };
        if !bound_account.is_empty() && bound_account != account_id {
            return None;
        }
        if published.model_ids != *model_ids || published.aliases != *aliases {
            return None;
        }
        if !valid_approval(model_ids, &draft.model_ids) || !valid_aliases(aliases, model_ids) {
            return None;
        }
        Some(published)
    }

    fn route_eligibility(
        &self,
        account_id: &str,
        model_id: &str,
        public_model: &str,
        runtime_ready: bool,
    ) -> Result<PluginRouteBinding, &'static str> {
        let account = self
            .accounts
            .iter()
            .find(|row| row.id == account_id)
            .ok_or("account_missing")?;
        if account.status != Status::PreEnrolled {
            return Err("account_revoked");
        }
        let draft = self.catalogs.get(account_id).ok_or("not_staged")?;
        let (model_ids, aliases, bound_account) = match &draft.review {
            CatalogReview::Revoked => return Err("review_revoked"),
            CatalogReview::Draft => return Err("model_not_approved"),
            CatalogReview::Approved {
                model_ids,
                aliases,
                account_id: bound_account,
            } => (model_ids, aliases, bound_account),
        };
        if !bound_account.is_empty() && bound_account != account_id {
            return Err("account_binding_mismatch");
        }
        if !model_ids.iter().any(|approved| approved == model_id) {
            return Err("model_not_approved");
        }
        if !aliases.iter().any(|binding| {
            binding.alias.eq_ignore_ascii_case(public_model) && binding.model_id == model_id
        }) {
            return Err("alias_binding_missing");
        }
        if draft.origin == CatalogOrigin::PluginSync && draft.sync_state == CatalogSyncState::Stale
        {
            return Err("catalog_stale");
        }
        let Some(published) = self.routes.published.get(account_id) else {
            return Err("publication_blocked");
        };
        if published.account_revision != account.revision
            || published.source_lock != account.source_lock
            || published.model_ids != *model_ids
            || published.aliases != *aliases
            || self.publication_live(account_id).is_none()
        {
            return Err("publication_stale");
        }
        if !runtime_ready {
            return Err("runner_unavailable");
        }
        if !validation_matches(self, account, draft) {
            return Err("validation_missing");
        }
        let Some((channel, member)) = available_membership(self, account_id) else {
            return Err(if best_membership(self, account_id).is_some() {
                "channel_account_disabled"
            } else {
                "shared_authority_unavailable"
            });
        };
        Ok(PluginRouteBinding {
            public_model: public_model.to_string(),
            model_id: model_id.to_string(),
            account_id: account.id.clone(),
            plugin_id: account.source_lock.id().to_string(),
            plugin_version: account.source_lock.version().to_string(),
            target: account.source_lock.target().to_string(),
            catalog_revision: draft.catalog_revision,
            route_version: self.routes.version,
            channel_id: channel.channel_id.clone(),
            channel_name: channel.name.clone(),
            mode: channel.mode,
            role: member.role,
            priority: member.priority,
            weight: member.weight,
        })
    }

    fn model_route_preflight(
        &self,
        account_id: &str,
        model_id: &str,
        runtime_ready: bool,
    ) -> ModelRoutePreflight {
        let not_eligible = |reason: &'static str| ModelRoutePreflight {
            model_id: model_id.to_string(),
            route_eligible: false,
            reason,
        };
        let Some(account) = self.accounts.iter().find(|row| row.id == account_id) else {
            return not_eligible("account_missing");
        };
        if account.status != Status::PreEnrolled {
            return not_eligible("account_revoked");
        }
        let Some(draft) = self.catalogs.get(account_id) else {
            return not_eligible("not_staged");
        };
        let public_model = match &draft.review {
            CatalogReview::Revoked => return not_eligible("review_revoked"),
            CatalogReview::Draft => return not_eligible("model_not_approved"),
            CatalogReview::Approved {
                model_ids,
                aliases,
                account_id: bound_account,
            } => {
                if !bound_account.is_empty() && bound_account != account_id {
                    return not_eligible("account_binding_mismatch");
                }
                if !model_ids.iter().any(|approved| approved == model_id) {
                    return not_eligible("model_not_approved");
                }
                let Some(alias) = aliases.iter().find(|binding| binding.model_id == model_id)
                else {
                    return not_eligible("alias_binding_missing");
                };
                alias.alias.as_str()
            }
        };
        if self.publication_live(account_id).is_some() {
            match self.route_eligibility(account_id, model_id, public_model, runtime_ready) {
                Ok(_) => ModelRoutePreflight {
                    model_id: model_id.to_string(),
                    route_eligible: true,
                    reason: "eligible",
                },
                Err(reason) => not_eligible(reason),
            }
        } else if self.routes.published.contains_key(account_id) {
            not_eligible("publication_stale")
        } else {
            not_eligible("publication_blocked")
        }
    }

    fn validate(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.schema == 1
                && canonical_uuid(&self.instance_id)
                && self.accounts.len() <= MAX_ACCOUNTS,
            Refusal::Corrupt
        );
        let mut ids = HashSet::new();
        let mut active_ids = HashSet::new();
        for account in &self.accounts {
            anyhow::ensure!(
                canonical_uuid(&account.id)
                    && ids.insert(account.id.as_str())
                    && account.instance_id == self.instance_id
                    && !account.runtime_authorized
                    && matches!(
                        (account.status, account.revision),
                        (Status::PreEnrolled, 1) | (Status::Revoked, 2)
                    ),
                Refusal::Corrupt
            );
            if account.status == Status::PreEnrolled {
                active_ids.insert(account.id.as_str());
            }
        }
        anyhow::ensure!(
            self.catalogs.len() <= self.accounts.len()
                && self.catalogs.iter().all(|(id, draft)| {
                    (1..=MAX_CATALOG_REVISION).contains(&draft.catalog_revision)
                        && valid_models(&draft.model_ids)
                        && active_ids.contains(id.as_str())
                        && draft.last_success_revision <= draft.catalog_revision
                        && draft.sync_error.as_deref().is_none_or(valid_error_code)
                        && match (draft.origin, draft.sync_state) {
                            (CatalogOrigin::ManualStaging, CatalogSyncState::Manual) => {
                                draft.sync_error.is_none()
                            }
                            (CatalogOrigin::PluginSync, CatalogSyncState::Fresh)
                            | (CatalogOrigin::PluginSync, CatalogSyncState::Stale) => true,
                            _ => false,
                        }
                        && match &draft.review {
                            CatalogReview::Approved {
                                model_ids,
                                aliases,
                                account_id,
                            } => {
                                valid_approval(model_ids, &draft.model_ids)
                                    && valid_aliases(aliases, model_ids)
                                    && (account_id.is_empty() || account_id == id)
                            }
                            CatalogReview::Draft | CatalogReview::Revoked => true,
                        }
                }),
            Refusal::Corrupt
        );
        anyhow::ensure!(
            self.routes.published.len() <= self.accounts.len()
                && self.routes.published.iter().all(|(id, published)| {
                    active_ids.contains(id.as_str())
                        && self.accounts.iter().any(|account| {
                            account.id == *id
                                && account.status == Status::PreEnrolled
                                && account.revision == published.account_revision
                                && account.source_lock == published.source_lock
                        })
                        && (1..=MAX_CATALOG_REVISION).contains(&published.catalog_revision)
                        && published.route_version >= 1
                        && published.route_version <= self.routes.version
                        && !published.model_ids.is_empty()
                        && valid_models(&published.model_ids)
                        && valid_approval(&published.model_ids, &published.model_ids)
                        && !published.aliases.is_empty()
                        && valid_aliases(&published.aliases, &published.model_ids)
                        && self.catalogs.get(id).is_some_and(|draft| {
                            draft.catalog_revision >= published.catalog_revision
                        })
                }),
            Refusal::Corrupt
        );
        anyhow::ensure!(
            self.routes.channels.len() <= MAX_ROUTE_CHANNELS
                && self.routes.channels.values().all(|channel| {
                    valid_route_channel_id(&channel.channel_id)
                        && channel.channel_id.len() <= MAX_ROUTE_ID_BYTES
                        && valid_route_name(&channel.name)
                        && channel.revision >= 1
                        && valid_route_accounts(&channel.accounts)
                        && channel
                            .accounts
                            .iter()
                            .all(|member| ids.contains(member.account_id.as_str()))
                }),
            Refusal::Corrupt
        );
        anyhow::ensure!(
            self.routes.validations.len() <= self.accounts.len()
                && self.routes.validations.iter().all(|(id, validation)| {
                    validation.account_id == *id
                        && active_ids.contains(id.as_str())
                        && valid_models(&validation.model_ids)
                        && self.accounts.iter().any(|account| {
                            account.id == *id
                                && account.status == Status::PreEnrolled
                                && account.revision == validation.account_revision
                                && account.source_lock == validation.source_lock
                        })
                }),
            Refusal::Corrupt
        );
        Ok(())
    }

    fn catalog_account(&self, id: &str) -> anyhow::Result<&Account> {
        let account = self
            .accounts
            .iter()
            .find(|row| row.id == id)
            .ok_or(Refusal::NotFound)?;
        anyhow::ensure!(account.status == Status::PreEnrolled, Refusal::Conflict);
        Ok(account)
    }

    fn checked_catalog(
        &self,
        id: &str,
        account_revision: u64,
        catalog_revision: u16,
    ) -> anyhow::Result<(&Account, Option<&CatalogDraft>)> {
        let account = self.catalog_account(id)?;
        let draft = self.catalogs.get(id);
        anyhow::ensure!(
            account.revision == account_revision
                && draft.map_or(0, |record| record.catalog_revision) == catalog_revision,
            Refusal::Conflict
        );
        Ok((account, draft))
    }
}

fn role_rank(role: PluginRouteRole) -> u8 {
    match role {
        PluginRouteRole::Primary => 0,
        PluginRouteRole::Backup => 1,
    }
}

fn compare_bindings(a: &PluginRouteBinding, b: &PluginRouteBinding) -> std::cmp::Ordering {
    a.public_model
        .to_ascii_lowercase()
        .cmp(&b.public_model.to_ascii_lowercase())
        .then_with(|| role_rank(a.role).cmp(&role_rank(b.role)))
        .then_with(|| b.priority.cmp(&a.priority))
        .then_with(|| b.weight.cmp(&a.weight))
        .then_with(|| a.channel_id.cmp(&b.channel_id))
        .then_with(|| a.account_id.cmp(&b.account_id))
}

fn is_false(value: &bool) -> bool {
    !*value
}

type CandidateScope<'a> = (&'a str, &'a str, &'a str, &'a str, &'a str, i64, u32);

/// Permute fixed slots only inside identical authority classes. A conditional
/// pairwise comparator for opt-in channels would not be transitive.
fn order_ties<T>(
    book: &Book,
    rows: &mut [T],
    scope: impl for<'a> Fn(&'a T) -> Option<CandidateScope<'a>>,
) {
    if rows.len() < 2 || !book.routes.channels.values().any(|ch| ch.use_account_order) {
        return;
    }
    // Build once per snapshot, not once per eligible alias/model row.
    let sources: HashMap<&str, usize> = book
        .accounts
        .iter()
        .enumerate()
        .map(|(i, a)| {
            let source = book.accounts[..i]
                .iter()
                .position(|other| other.source_lock == a.source_lock)
                .unwrap_or(i);
            (a.id.as_str(), source)
        })
        .collect();
    let mut ranks = HashMap::new();
    for ch in book
        .routes
        .channels
        .values()
        .filter(|c| c.use_account_order)
    {
        for (rank, member) in ch.accounts.iter().enumerate().filter(|(_, m)| m.available) {
            ranks.insert((ch.channel_id.as_str(), member.account_id.as_str()), rank);
        }
    }
    let mut groups = BTreeMap::new();
    for (slot, row) in rows.iter().enumerate() {
        let Some((id, channel, alias, model, role, priority, weight)) = scope(row) else {
            continue;
        };
        let Some(&rank) = ranks.get(&(channel, id)) else {
            continue;
        };
        let Some(&source) = sources.get(id) else {
            continue;
        };
        groups
            .entry((channel, alias, model, role, priority, weight, source))
            .or_insert_with(Vec::new)
            .push((slot, rank));
    }
    let mut dest: Vec<usize> = (0..rows.len()).collect();
    for (_, mut entries) in groups {
        let slots: Vec<_> = entries.iter().map(|&(slot, _)| slot).collect();
        entries.sort_by_key(|&(_, rank)| rank);
        for ((from, _), to) in entries.into_iter().zip(slots) {
            dest[from] = to;
        }
    }
    for i in 0..rows.len() {
        while dest[i] != i {
            let to = dest[i];
            rows.swap(i, to);
            dest.swap(i, to);
        }
    }
}

fn order_network(book: &Book, candidates: &mut [RouteNetworkCandidateView]) {
    candidates.sort_by(compare_network_candidates);
    order_ties(book, candidates, |c| {
        if !c.eligible {
            return None;
        }
        Some((
            &c.account_id,
            c.channel_id.as_deref()?,
            &c.public_model,
            &c.model_id,
            c.role?,
            c.priority?,
            c.weight?,
        ))
    });
}

fn compare_network_candidates(
    a: &RouteNetworkCandidateView,
    b: &RouteNetworkCandidateView,
) -> std::cmp::Ordering {
    let rank = |role: Option<&str>| match role {
        Some("primary") => 0u8,
        Some("backup") => 1,
        _ => 2,
    };
    rank(a.role)
        .cmp(&rank(b.role))
        .then_with(|| {
            b.priority
                .unwrap_or(i64::MIN)
                .cmp(&a.priority.unwrap_or(i64::MIN))
        })
        .then_with(|| b.weight.unwrap_or(0).cmp(&a.weight.unwrap_or(0)))
        .then_with(|| a.channel_id.cmp(&b.channel_id))
        .then_with(|| a.account_id.cmp(&b.account_id))
}

fn route_network_candidate(
    book: &Book,
    account: &Account,
    alias: &AliasBinding,
    runtime_ready: bool,
) -> RouteNetworkCandidateView {
    match book.route_eligibility(&account.id, &alias.model_id, &alias.alias, runtime_ready) {
        Ok(binding) => RouteNetworkCandidateView {
            public_model: binding.public_model,
            model_id: binding.model_id,
            account_id: binding.account_id,
            plugin_id: binding.plugin_id,
            plugin_version: binding.plugin_version,
            target: binding.target,
            catalog_revision: binding.catalog_revision,
            route_version: binding.route_version,
            channel_id: Some(binding.channel_id),
            channel_name: Some(binding.channel_name),
            mode: Some(binding.mode.as_str()),
            role: Some(binding.role.as_str()),
            priority: Some(binding.priority),
            weight: Some(binding.weight),
            eligible: true,
            reason: "eligible",
        },
        Err(reason) => {
            let membership = best_membership(book, &account.id);
            RouteNetworkCandidateView {
                public_model: alias.alias.clone(),
                model_id: alias.model_id.clone(),
                account_id: account.id.clone(),
                plugin_id: account.source_lock.id().to_string(),
                plugin_version: account.source_lock.version().to_string(),
                target: account.source_lock.target().to_string(),
                catalog_revision: book
                    .catalogs
                    .get(&account.id)
                    .map_or(0, |draft| draft.catalog_revision),
                route_version: book.routes.version,
                channel_id: membership.map(|(channel, _)| channel.channel_id.clone()),
                channel_name: membership.map(|(channel, _)| channel.name.clone()),
                mode: membership.map(|(channel, _)| channel.mode.as_str()),
                role: membership.map(|(_, member)| member.role.as_str()),
                priority: membership.map(|(_, member)| member.priority),
                weight: membership.map(|(_, member)| member.weight),
                eligible: false,
                reason,
            }
        }
    }
}

fn route_network_from_book(book: &Book, runtime_ready: bool) -> RouteNetworkView {
    let mut channels = Vec::new();
    for channel in book.routes.channels.values() {
        let accounts = channel
            .accounts
            .iter()
            .map(|member| {
                let account = book.accounts.iter().find(|row| row.id == member.account_id);
                let account_status = match account {
                    None => "missing",
                    Some(account) if account.status == Status::PreEnrolled => "pre_enrolled",
                    Some(_) => "revoked",
                };
                let reason = match account {
                    None => Some("account_missing"),
                    Some(account) if account.status != Status::PreEnrolled => {
                        Some("account_revoked")
                    }
                    Some(_) if !member.available => Some("channel_account_disabled"),
                    Some(account) => match book.catalogs.get(&member.account_id) {
                        None => Some("not_staged"),
                        Some(draft) => {
                            let blockers =
                                publication_blockers_for(book, account, Some(draft), runtime_ready);
                            if let Some(first) = blockers.first() {
                                Some(*first)
                            } else if book.publication_live(&member.account_id).is_none() {
                                Some("publication_stale")
                            } else {
                                None
                            }
                        }
                    },
                };
                RouteNetworkChannelAccountView {
                    account_id: member.account_id.clone(),
                    role: member.role.as_str(),
                    priority: member.priority,
                    weight: member.weight,
                    available: member.available,
                    account_status,
                    reason,
                }
            })
            .collect();
        channels.push(RouteNetworkChannelView {
            use_account_order: channel.use_account_order,
            channel_id: channel.channel_id.clone(),
            name: channel.name.clone(),
            mode: channel.mode.as_str(),
            revision: channel.revision,
            accounts,
        });
    }
    let mut models_map: BTreeMap<String, Vec<RouteNetworkCandidateView>> = BTreeMap::new();
    for account in &book.accounts {
        if account.status != Status::PreEnrolled {
            continue;
        }
        let Some(draft) = book.catalogs.get(&account.id) else {
            continue;
        };
        let CatalogReview::Approved { aliases, .. } = &draft.review else {
            continue;
        };
        for alias in aliases {
            let candidate = route_network_candidate(book, account, alias, runtime_ready);
            models_map
                .entry(alias.alias.clone())
                .or_default()
                .push(candidate);
        }
    }
    let models = models_map
        .into_iter()
        .map(|(public_model, mut candidates)| {
            order_network(book, &mut candidates);
            RouteNetworkModelView {
                public_model,
                candidates,
            }
        })
        .collect();
    RouteNetworkView {
        supports_account_order: true,
        route_version: book.routes.version,
        runner_ready: runtime_ready,
        channels,
        models,
    }
}

fn route_audit(
    instance_id: &str,
    subject: &str,
    revision: u64,
    actor: &str,
    action: &str,
    count: u64,
) -> (String, serde_json::Value) {
    let id = Uuid::new_v4();
    (
        format!("{ROUTE_AUDIT}:{instance_id}:{subject}:{revision}:{action}:{id}"),
        json!({
            "actor_id": actor,
            "action": action,
            "instance_id": instance_id,
            "subject_id": subject,
            "revision": revision,
            "count": count,
            "timestamp_utc_ms": chrono::Utc::now().timestamp_millis(),
        }),
    )
}

fn canonical_uuid(s: &str) -> bool {
    Uuid::parse_str(s).is_ok_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == s)
}

fn actor_valid(actor: &str) -> bool {
    !actor.is_empty() && actor.len() <= 128 && !actor.chars().any(char::is_control)
}

fn audit(account: &Account, actor: &str, action: &str) -> (String, serde_json::Value) {
    (
        format!(
            "{AUDIT}:{}:{}:{}",
            account.instance_id, account.id, account.revision
        ),
        json!({
            "actor_id": actor, "action": action, "instance_id": account.instance_id,
            "account_id": account.id, "revision": account.revision,
            "timestamp_utc_ms": chrono::Utc::now().timestamp_millis(),
        }),
    )
}

fn catalog_audit(
    account: &Account,
    actor: &str,
    action: &str,
    revision: u16,
    model_count: usize,
) -> (String, serde_json::Value) {
    let (key, mut event) = audit(account, actor, action);
    event["catalog_revision"] = json!(revision);
    event["model_count"] = json!(model_count);
    event["source_lock"] = json!(account.source_lock);
    (format!("{key}:catalog:{revision}"), event)
}

type BookCache = std::sync::RwLock<HashMap<u64, Option<std::sync::Arc<Book>>>>;

fn book_cache() -> &'static BookCache {
    static BOOK_CACHE: std::sync::OnceLock<BookCache> = std::sync::OnceLock::new();
    BOOK_CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
}

pub(super) fn invalidate_cached_book(store: &FileStore) {
    book_cache()
        .write()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&store.cache_id());
}

pub(crate) struct Registry<'a> {
    store: &'a FileStore,
    runtime_ready: bool,
}

impl<'a> Registry<'a> {
    pub(crate) fn new(store: &'a FileStore) -> anyhow::Result<Self> {
        Self::with_runtime(store, false)
    }

    pub(crate) fn with_runtime(store: &'a FileStore, runtime_ready: bool) -> anyhow::Result<Self> {
        anyhow::ensure!(store.supports_plugin_metadata(), Refusal::Storage);
        Ok(Self {
            store,
            runtime_ready,
        })
    }

    /// Load the account book once per concrete store instance, validating it
    /// on a cache miss. Mutating methods invalidate the entry after success;
    /// `runtime_ready` stays per-Registry and is never cached with the book.
    fn cached_book(&self) -> anyhow::Result<Option<std::sync::Arc<Book>>> {
        let cache_id = self.store.cache_id();
        if let Some(cached) = book_cache()
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .get(&cache_id)
            .cloned()
        {
            return Ok(cached);
        }
        let mut cache = book_cache()
            .write()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = cache.get(&cache_id).cloned() {
            return Ok(cached);
        }
        let loaded = self.store.get::<Book>(KEY)?;
        if let Some(book) = &loaded {
            book.validate()?;
        }
        let cached = loaded.map(std::sync::Arc::<Book>::new);
        cache.insert(cache_id, cached.clone());
        Ok(cached)
    }

    fn invalidate_book_cache(&self) {
        invalidate_cached_book(self.store);
    }

    // Advisory candidate selection can use the process-local cache; final rechecks
    // must see changes already committed through other handles or replicas.
    // This is a fresh read, not an atomic fence around the network send.
    fn book_for_recheck(&self) -> Result<Option<Book>, &'static str> {
        let book = self.store.get::<Book>(KEY).map_err(|_| "route_changed")?;
        if let Some(book) = &book {
            book.validate().map_err(|_| "route_corrupt")?;
        }
        Ok(book)
    }

    pub(crate) fn list(&self) -> anyhow::Result<Vec<Account>> {
        let Some(book) = self.cached_book()? else {
            return Ok(Vec::new());
        };
        Ok(book.accounts.clone())
    }

    pub(crate) fn get(&self, account_id: &str) -> anyhow::Result<Account> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        book.accounts
            .iter()
            .find(|account| account.id == account_id)
            .cloned()
            .ok_or_else(|| Refusal::NotFound.into())
    }

    pub(crate) fn create(&self, source_lock: Lock, actor: String) -> anyhow::Result<Account> {
        anyhow::ensure!(actor_valid(&actor), Refusal::Input);
        // The source book is append-only in live operations, including restore.
        anyhow::ensure!(
            source_locks::list(self.store)?.contains(&source_lock),
            Refusal::EvidenceMissing
        );
        let id = Uuid::new_v4().to_string();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.unwrap_or_else(Book::new);
                book.validate()?;
                anyhow::ensure!(book.accounts.len() < MAX_ACCOUNTS, Refusal::Capacity);
                anyhow::ensure!(
                    book.accounts.iter().all(|account| account.id != id),
                    Refusal::Corrupt
                );
                let account = Account {
                    id,
                    instance_id: book.instance_id.clone(),
                    revision: 1,
                    status: Status::PreEnrolled,
                    source_lock,
                    runtime_authorized: false,
                };
                let event = audit(&account, &actor, "pre_enrolled");
                book.accounts.push(account);
                Ok((book, vec![event]))
            })?;
        self.invalidate_book_cache();
        book.accounts
            .into_iter()
            .last()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn catalog(&self, account_id: &str) -> anyhow::Result<Catalog> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let book = book.as_ref();
        let account = book.catalog_account(account_id)?;
        Ok(Catalog::from_book(book, account, self.runtime_ready))
    }

    /// Account-level catalog projection for unified model management. Uses the
    /// exact same route predicate (`Book::route_eligibility`) as the dispatch
    /// resolver and route network, so listed `route_available`/`reason_code`
    /// always match the real routing decision.
    pub(crate) fn unified_catalog_view(&self) -> anyhow::Result<UnifiedAccountCatalogView> {
        let Some(book) = self.cached_book()? else {
            return Ok(UnifiedAccountCatalogView {
                route_version: 0,
                runner_ready: self.runtime_ready,
                accounts: Vec::new(),
                aliases: Vec::new(),
            });
        };
        let book = book.as_ref();
        let runtime_ready = self.runtime_ready;
        let mut accounts = Vec::new();
        let mut alias_map: BTreeMap<String, (String, Vec<AccountCatalogAliasSourceView>)> =
            BTreeMap::new();
        for account in &book.accounts {
            let catalog = Catalog::from_book(book, account, runtime_ready);
            let provider = account.source_lock.id().to_string();
            let plugin_version = account.source_lock.version().to_string();
            let target = account.source_lock.target().to_string();
            let source = AccountCatalogSourceView {
                kind: "plugin_account",
                account_id: account.id.clone(),
                provider: provider.clone(),
                plugin_version: plugin_version.clone(),
                target: target.clone(),
                source_id: None,
                source_label: None,
            };
            let mut models = Vec::with_capacity(catalog.model_ids.len());
            for model_id in &catalog.model_ids {
                let model_aliases: Vec<AliasBinding> = catalog
                    .approved_aliases
                    .iter()
                    .filter(|binding| binding.model_id == *model_id)
                    .cloned()
                    .collect();
                let mut route_ok = false;
                let mut alias_error: Option<&'static str> = None;
                for binding in &model_aliases {
                    match book.route_eligibility(
                        &account.id,
                        model_id,
                        &binding.alias,
                        runtime_ready,
                    ) {
                        Ok(_) => {
                            route_ok = true;
                            break;
                        }
                        Err(reason) => {
                            if alias_error.is_none() {
                                alias_error = Some(reason);
                            }
                        }
                    }
                }
                let preflight_reason = catalog
                    .route_preflight
                    .iter()
                    .find(|row| row.model_id == *model_id)
                    .map(|row| row.reason);
                let reason_code = if route_ok {
                    "eligible"
                } else {
                    preflight_reason
                        .or(alias_error)
                        .unwrap_or("model_not_approved")
                };
                let published_aliases: Vec<String> = catalog
                    .published_models
                    .iter()
                    .filter(|row| row.model_id == *model_id)
                    .map(|row| row.public_model.clone())
                    .collect();
                let published = catalog.published && !published_aliases.is_empty();
                models.push(AccountCatalogModelView {
                    model_key: format!("{}:{}", account.id, model_id),
                    account_id: account.id.clone(),
                    provider: provider.clone(),
                    model_id: model_id.clone(),
                    catalog_revision: catalog.catalog_revision,
                    origin: catalog.origin,
                    audited: catalog
                        .approved_model_ids
                        .iter()
                        .any(|approved| approved == model_id),
                    aliases: model_aliases
                        .iter()
                        .map(|binding| binding.alias.clone())
                        .collect(),
                    published,
                    published_aliases,
                    route_available: route_ok,
                    reason_code,
                    publication_blockers: catalog.publication_blockers.clone(),
                    source: source.clone(),
                });
            }
            for binding in &catalog.approved_aliases {
                let (route_available, reason_code) = match book.route_eligibility(
                    &account.id,
                    &binding.model_id,
                    &binding.alias,
                    runtime_ready,
                ) {
                    Ok(_) => (true, "eligible"),
                    Err(reason) => (false, reason),
                };
                let published = catalog.published
                    && catalog.published_models.iter().any(|row| {
                        row.model_id == binding.model_id
                            && row.public_model.eq_ignore_ascii_case(&binding.alias)
                    });
                let audited = catalog
                    .approved_model_ids
                    .iter()
                    .any(|approved| approved == &binding.model_id);
                alias_map
                    .entry(binding.alias.to_ascii_lowercase())
                    .or_insert_with(|| (binding.alias.clone(), Vec::new()))
                    .1
                    .push(AccountCatalogAliasSourceView {
                        account_id: account.id.clone(),
                        provider: provider.clone(),
                        model_id: binding.model_id.clone(),
                        alias: binding.alias.clone(),
                        audited,
                        published,
                        route_available,
                        reason_code,
                        customer_available: None,
                        customer_reason_code: None,
                    });
            }
            let account_status = match account.status {
                Status::PreEnrolled => "pre_enrolled",
                Status::Revoked => "revoked",
            };
            let published_snapshot = book.publication_live(&account.id).map(|published| {
                AccountCatalogPublishedSnapshot {
                    account_revision: published.account_revision,
                    catalog_revision: published.catalog_revision,
                    route_version: published.route_version,
                    model_ids: published.model_ids.clone(),
                    aliases: published.aliases.clone(),
                }
            });
            accounts.push(AccountCatalogAccountView {
                account_id: account.id.clone(),
                instance_id: account.instance_id.clone(),
                provider,
                provider_label: None,
                plugin_version,
                target,
                source_lock: account.source_lock.clone(),
                account_revision: account.revision,
                account_status,
                provider_account_id: None,
                provider_account_status: None,
                account_label: None,
                tenant_id: None,
                dispatch_eligible: None,
                catalog_revision: catalog.catalog_revision,
                catalog_state: catalog.state,
                origin: catalog.origin,
                sync_state: catalog.sync_state,
                sync_error: catalog.sync_error.clone(),
                staged_models: catalog.model_ids.clone(),
                audited_model_ids: catalog.approved_model_ids.clone(),
                approved_aliases: catalog.approved_aliases.clone(),
                published: catalog.published,
                published_snapshot,
                published_models: catalog.published_models.clone(),
                publication_blockers: catalog.publication_blockers.clone(),
                route_available: catalog.route_eligible,
                models,
                source,
            });
        }
        let aliases = alias_map
            .into_iter()
            .map(|(alias_key, (public_model, mut sources))| {
                sources.sort_by(|left, right| {
                    (
                        !left.route_available,
                        left.account_id.as_str(),
                        left.model_id.as_str(),
                        left.alias.as_str(),
                    )
                        .cmp(&(
                            !right.route_available,
                            right.account_id.as_str(),
                            right.model_id.as_str(),
                            right.alias.as_str(),
                        ))
                });
                let route_available = sources.iter().any(|source| source.route_available);
                let conflict = sources.len() > 1;
                AccountCatalogAliasView {
                    alias_key,
                    public_model,
                    route_available,
                    conflict,
                    sources,
                    customer_available: None,
                    customer_reason_code: None,
                }
            })
            .collect();
        Ok(UnifiedAccountCatalogView {
            route_version: book.routes.version,
            runner_ready: runtime_ready,
            accounts,
            aliases,
        })
    }

    pub(crate) fn stage_catalog(
        &self,
        account_id: String,
        input: CatalogInput,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.expected_account_revision != 0
                && valid_models(&input.model_ids),
            Refusal::Input
        );
        let return_id = account_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let (account, existing) = {
                    let (account, draft) = book.checked_catalog(
                        &account_id,
                        input.expected_account_revision,
                        input.expected_catalog_revision,
                    )?;
                    (account.clone(), draft.cloned())
                };
                if existing.is_none() && input.model_ids.is_empty() {
                    return Ok((book, Vec::new()));
                }
                let unchanged = existing.as_ref().is_some_and(|record| {
                    record.model_ids == input.model_ids
                        && record.origin == CatalogOrigin::ManualStaging
                        && record.sync_state == CatalogSyncState::Manual
                        && record.sync_error.is_none()
                });
                if unchanged {
                    return Ok((book, Vec::new()));
                }
                let new_rev = next_catalog_revision(input.expected_catalog_revision)?;
                let sync_attempt = existing.as_ref().map_or(0, |record| record.sync_attempt);
                let event = catalog_audit(
                    &account,
                    &actor,
                    "catalog_staged",
                    new_rev,
                    input.model_ids.len(),
                );
                book.catalogs.insert(
                    account_id,
                    CatalogDraft {
                        catalog_revision: new_rev,
                        model_ids: input.model_ids,
                        review: CatalogReview::Draft,
                        origin: CatalogOrigin::ManualStaging,
                        sync_state: CatalogSyncState::Manual,
                        sync_error: None,
                        sync_attempt,
                        last_success_revision: new_rev,
                    },
                );
                Ok((book, vec![event]))
            })?;
        self.invalidate_book_cache();
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account, self.runtime_ready))
    }

    pub(crate) fn sync_runtime_catalog(
        &self,
        account_id: String,
        input: SyncInput,
        target: CatalogSyncTarget,
        result: Result<RuntimeCatalogModels, &'static str>,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        let (outcome, fence) = match result {
            Ok(models) => {
                let (model_ids, fence) = models.into_fenced_models().ok_or(Refusal::Conflict)?;
                anyhow::ensure!(
                    fence.matches_target(&account_id, &target.source_lock),
                    Refusal::Conflict
                );
                (SyncOutcome::Synced { model_ids }, Some(fence))
            }
            Err(error) => (
                SyncOutcome::Failed {
                    error_code: error.to_owned(),
                },
                None,
            ),
        };
        self.sync_catalog_inner(account_id, input, target, outcome, fence, actor)
    }

    #[cfg(test)]
    fn sync_catalog(
        &self,
        account_id: String,
        input: SyncInput,
        target: CatalogSyncTarget,
        outcome: SyncOutcome,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        self.sync_catalog_inner(account_id, input, target, outcome, None, actor)
    }

    fn sync_catalog_inner(
        &self,
        account_id: String,
        input: SyncInput,
        target: CatalogSyncTarget,
        outcome: SyncOutcome,
        fence: Option<CatalogCredentialFence>,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.expected_account_revision != 0
                && [target.source_lock.id(), target.source_lock.version()]
                    .iter()
                    .all(|v| !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control))
                && match &outcome {
                    SyncOutcome::Synced { model_ids } => valid_models(model_ids),
                    SyncOutcome::Failed { error_code } => valid_error_code(error_code),
                },
            Refusal::Input
        );
        let return_id = account_id.clone();
        let book = self.commit_catalog_sync(fence, move |prior: Option<Book>| {
            let mut book = prior.ok_or(Refusal::NotFound)?;
            book.validate()?;
            let account = book.catalog_account(&account_id)?.clone();
            anyhow::ensure!(
                account.revision == input.expected_account_revision
                    && account.id == target.account_id
                    && account.source_lock == target.source_lock,
                Refusal::Conflict
            );
            let existing = book.catalogs.get(&account_id).cloned();
            let prior_rev = existing
                .as_ref()
                .map_or(0, |record| record.catalog_revision);
            anyhow::ensure!(
                prior_rev == input.expected_catalog_revision,
                Refusal::Conflict
            );
            match outcome {
                SyncOutcome::Synced { model_ids } => {
                    if existing.as_ref().is_some_and(|record| {
                        record.model_ids == model_ids
                            && record.origin == CatalogOrigin::PluginSync
                            && record.sync_state == CatalogSyncState::Fresh
                            && record.sync_error.is_none()
                    }) {
                        return Ok((book, Vec::new()));
                    }
                    let new_rev = next_catalog_revision(prior_rev)?;
                    let mut review = existing
                        .as_ref()
                        .map(|record| record.review.clone())
                        .unwrap_or_default();
                    if existing
                        .as_ref()
                        .is_none_or(|record| record.model_ids != model_ids)
                    {
                        review = CatalogReview::Draft;
                    } else if let CatalogReview::Approved {
                        model_ids: approved,
                        aliases,
                        account_id: bound,
                    } = &review
                    {
                        if !valid_approval(approved, &model_ids)
                            || !valid_aliases(aliases, approved)
                            || (!bound.is_empty() && bound != &account_id)
                        {
                            review = CatalogReview::Draft;
                        }
                    }
                    let attempt = existing
                        .as_ref()
                        .map_or(0, |record| record.sync_attempt)
                        .checked_add(1)
                        .ok_or(Refusal::Exhausted)?;
                    let count = model_ids.len();
                    let event = catalog_audit(&account, &actor, "catalog_synced", new_rev, count);
                    book.catalogs.insert(
                        account_id,
                        CatalogDraft {
                            catalog_revision: new_rev,
                            model_ids,
                            review,
                            origin: CatalogOrigin::PluginSync,
                            sync_state: CatalogSyncState::Fresh,
                            sync_error: None,
                            sync_attempt: attempt,
                            last_success_revision: new_rev,
                        },
                    );
                    Ok((book, vec![event]))
                }
                SyncOutcome::Failed { error_code } => {
                    if existing.as_ref().is_some_and(|record| {
                        record.origin == CatalogOrigin::PluginSync
                            && record.sync_state == CatalogSyncState::Stale
                            && record.sync_error.as_deref() == Some(error_code.as_str())
                    }) {
                        return Ok((book, Vec::new()));
                    }
                    let new_rev = next_catalog_revision(prior_rev)?;
                    let mut draft = existing.unwrap_or(CatalogDraft {
                        catalog_revision: 0,
                        model_ids: Vec::new(),
                        review: CatalogReview::Draft,
                        origin: CatalogOrigin::PluginSync,
                        sync_state: CatalogSyncState::Stale,
                        sync_error: None,
                        sync_attempt: 0,
                        last_success_revision: 0,
                    });
                    draft.catalog_revision = new_rev;
                    draft.origin = CatalogOrigin::PluginSync;
                    draft.sync_state = CatalogSyncState::Stale;
                    draft.sync_attempt = draft
                        .sync_attempt
                        .checked_add(1)
                        .ok_or(Refusal::Exhausted)?;
                    draft.sync_error = Some(error_code);
                    let count = draft.model_ids.len();
                    let event =
                        catalog_audit(&account, &actor, "catalog_sync_failed", new_rev, count);
                    book.catalogs.insert(account_id, draft);
                    Ok((book, vec![event]))
                }
            }
        })?;
        self.invalidate_book_cache();
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account, self.runtime_ready))
    }

    fn commit_catalog_sync<F>(
        &self,
        fence: Option<CatalogCredentialFence>,
        f: F,
    ) -> anyhow::Result<Book>
    where
        F: FnOnce(Option<Book>) -> anyhow::Result<(Book, Vec<(String, serde_json::Value)>)>
            + Send
            + 'static,
    {
        match fence {
            Some(fence) => fence.mutate_guarding_catalog(self.store, KEY, |prior, unchanged| {
                anyhow::ensure!(unchanged, Refusal::Conflict);
                f(prior)
            }),
            None => self.store.mutate_with_writes(KEY, f),
        }
    }

    pub(crate) fn change_catalog(
        &self,
        account_id: String,
        input: CatalogChangeInput,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        let approve = matches!(input.action, CatalogAction::Approve);
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.expected_account_revision != 0
                && approve == input.model_ids.is_some()
                && approve == input.aliases.is_some()
                && approve == input.account_id.is_some(),
            Refusal::Input
        );
        let return_id = account_id.clone();
        let runtime_ready = self.runtime_ready;
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let (account, prior_draft) = {
                    let (account, prior) = book.checked_catalog(
                        &account_id,
                        input.expected_account_revision,
                        input.expected_catalog_revision,
                    )?;
                    (account.clone(), prior.cloned())
                };
                let mut draft = prior_draft.ok_or(Refusal::Conflict)?;
                let (action, model_count, new_rev) = match input.action {
                    CatalogAction::Approve => {
                        let model_ids = input.model_ids.ok_or(Refusal::Input)?;
                        let aliases = input.aliases.ok_or(Refusal::Input)?;
                        let bound_account = input.account_id.ok_or(Refusal::Input)?;
                        anyhow::ensure!(bound_account == account_id, Refusal::Input);
                        anyhow::ensure!(
                            valid_approval(&model_ids, &draft.model_ids),
                            Refusal::Input
                        );
                        anyhow::ensure!(valid_aliases(&aliases, &model_ids), Refusal::Input);
                        if matches!(
                            &draft.review,
                            CatalogReview::Approved {
                                model_ids: approved,
                                aliases: old_aliases,
                                account_id: old_account,
                            } if *approved == model_ids
                                && *old_aliases == aliases
                                && old_account == &bound_account
                        ) {
                            return Ok((book, Vec::new()));
                        }
                        let new_rev = next_catalog_revision(draft.catalog_revision)?;
                        let count = model_ids.len();
                        draft.review = CatalogReview::Approved {
                            model_ids,
                            aliases,
                            account_id: bound_account,
                        };
                        ("catalog_approved", count, new_rev)
                    }
                    CatalogAction::Publish => {
                        let blockers =
                            publication_blockers_for(&book, &account, Some(&draft), runtime_ready);
                        anyhow::ensure!(blockers.is_empty(), Refusal::PublicationBlocked(blockers));
                        if book.publication_live(&account_id).is_some() {
                            return Ok((book, Vec::new()));
                        }
                        let CatalogReview::Approved {
                            model_ids, aliases, ..
                        } = draft.review.clone()
                        else {
                            return Err(Refusal::Conflict.into());
                        };
                        let new_rev = next_catalog_revision(draft.catalog_revision)?;
                        let route_version = book
                            .routes
                            .version
                            .checked_add(1)
                            .ok_or(Refusal::Exhausted)?;
                        book.routes.version = route_version;
                        book.routes.published.insert(
                            account_id.clone(),
                            PublishedAccount {
                                account_revision: account.revision,
                                catalog_revision: new_rev,
                                source_lock: account.source_lock.clone(),
                                model_ids: model_ids.clone(),
                                aliases: aliases.clone(),
                                route_version,
                            },
                        );
                        let count = model_ids.len();
                        ("catalog_published", count, new_rev)
                    }
                    CatalogAction::Unpublish => {
                        if book.routes.published.remove(&account_id).is_none() {
                            return Ok((book, Vec::new()));
                        }
                        let new_rev = next_catalog_revision(draft.catalog_revision)?;
                        book.routes.version = book
                            .routes
                            .version
                            .checked_add(1)
                            .ok_or(Refusal::Exhausted)?;
                        let count = match &draft.review {
                            CatalogReview::Approved { model_ids, .. } => model_ids.len(),
                            _ => 0,
                        };
                        ("catalog_unpublished", count, new_rev)
                    }
                    CatalogAction::Revoke => {
                        let model_count = match &draft.review {
                            CatalogReview::Approved { model_ids, .. } => model_ids.len(),
                            CatalogReview::Revoked => {
                                if book.routes.published.remove(&account_id).is_some() {
                                    book.routes.version = book
                                        .routes
                                        .version
                                        .checked_add(1)
                                        .ok_or(Refusal::Exhausted)?;
                                }
                                return Ok((book, Vec::new()));
                            }
                            CatalogReview::Draft => return Err(Refusal::Conflict.into()),
                        };
                        let new_rev = next_catalog_revision(draft.catalog_revision)?;
                        if book.routes.published.remove(&account_id).is_some() {
                            book.routes.version = book
                                .routes
                                .version
                                .checked_add(1)
                                .ok_or(Refusal::Exhausted)?;
                        }
                        draft.review = CatalogReview::Revoked;
                        ("catalog_approval_revoked", model_count, new_rev)
                    }
                };
                draft.catalog_revision = new_rev;
                let event = catalog_audit(&account, &actor, action, new_rev, model_count);
                book.catalogs.insert(account_id, draft);
                Ok((book, vec![event]))
            })?;
        self.invalidate_book_cache();
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account, self.runtime_ready))
    }

    pub(crate) fn configure_channel(
        &self,
        channel_id: String,
        input: RouteChannelInput,
        actor: String,
    ) -> anyhow::Result<RouteNetworkView> {
        self.apply_channel(channel_id, input, actor, None)
    }

    fn apply_channel(
        &self,
        channel_id: String,
        input: RouteChannelInput,
        actor: String,
        rollback_from: Option<u64>,
    ) -> anyhow::Result<RouteNetworkView> {
        anyhow::ensure!(actor_valid(&actor), Refusal::Input);
        let runtime_ready = self.runtime_ready;
        let snapshot = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let instance = snapshot.instance_id.clone();
        let evicted = input
            .expected_revision
            .checked_sub(route_history::LIMIT)
            .filter(|revision| *revision > 0)
            .map(|revision| route_history::key(&instance, &channel_id, revision));
        let book = self.store.mutate_with_pruned_history(
            KEY,
            evicted.as_deref(),
            move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                anyhow::ensure!(book.instance_id == instance, Refusal::Conflict);
                let channel = book.proposed_route_channel(&channel_id, &input)?;
                if let Some(expected) = &input.expected_impact_token {
                    anyhow::ensure!(
                        *expected == book.review_token(&channel, runtime_ready, rollback_from)?,
                        Refusal::Conflict
                    );
                }
                let existing = book.routes.channels.get(&channel_id);
                if channel.use_account_order || existing.is_some_and(|old| old.use_account_order) {
                    anyhow::ensure!(
                        input.expected_route_version.is_some()
                            && input.expected_impact_token.is_some(),
                        Refusal::Conflict
                    );
                }
                let revision = channel.revision;
                let account_count = channel.accounts.len() as u64;
                let old = book.routes.channels.insert(channel_id.clone(), channel);
                book.routes.version = book
                    .routes
                    .version
                    .checked_add(1)
                    .ok_or(Refusal::Exhausted)?;
                let mut event = route_audit(
                    &book.instance_id,
                    &channel_id,
                    revision,
                    &actor,
                    if rollback_from.is_some() {
                        "route_channel_rolled_back"
                    } else {
                        "route_channel_configured"
                    },
                    account_count,
                );
                if let Some(restored) = rollback_from {
                    event.1["restored_from_revision"] = json!(restored);
                    event.1["replaced_revision"] = json!(input.expected_revision);
                }
                let mut writes = vec![event];
                if let Some(old) = old {
                    writes.push((
                        route_history::key(&instance, &channel_id, old.revision),
                        serde_json::to_value(old)?,
                    ));
                }
                Ok((book, writes))
            },
        )?;
        self.invalidate_book_cache();
        Ok(route_network_from_book(&book, runtime_ready))
    }

    pub(crate) fn catalog_sync_target(
        &self,
        account_id: &str,
        input: &SyncInput,
    ) -> anyhow::Result<CatalogSyncTarget> {
        anyhow::ensure!(
            canonical_uuid(account_id) && input.expected_account_revision != 0,
            Refusal::Input
        );
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let book = book.as_ref();
        let account = book.catalog_account(account_id)?;
        let prior_rev = book
            .catalogs
            .get(account_id)
            .map_or(0, |record| record.catalog_revision);
        anyhow::ensure!(
            account.revision == input.expected_account_revision
                && prior_rev == input.expected_catalog_revision,
            Refusal::Conflict
        );
        Ok(CatalogSyncTarget {
            account_id: account.id.clone(),
            source_lock: account.source_lock.clone(),
        })
    }

    pub(crate) fn validation_target(
        &self,
        account_id: &str,
        input: &ValidationInput,
    ) -> anyhow::Result<ValidationTarget> {
        anyhow::ensure!(
            canonical_uuid(account_id)
                && input.expected_account_revision != 0
                && input.expected_catalog_revision != 0,
            Refusal::Input
        );
        let book = self.cached_book()?.ok_or(Refusal::NotFound)?;
        let book = book.as_ref();
        let account = book.catalog_account(account_id)?;
        let draft = book.catalogs.get(account_id).ok_or(Refusal::Conflict)?;
        anyhow::ensure!(
            account.revision == input.expected_account_revision
                && draft.catalog_revision == input.expected_catalog_revision,
            Refusal::Conflict
        );
        anyhow::ensure!(
            matches!(draft.review, CatalogReview::Approved { .. }) && !draft.model_ids.is_empty(),
            Refusal::Conflict
        );
        Ok(ValidationTarget {
            account_id: account.id.clone(),
            account_revision: account.revision,
            catalog_revision: draft.catalog_revision,
            plugin_id: account.source_lock.id().to_string(),
            plugin_version: account.source_lock.version().to_string(),
            target: account.source_lock.target().to_string(),
            model_ids: draft.model_ids.clone(),
        })
    }

    pub(crate) fn record_validation(
        &self,
        account_id: String,
        input: ValidationInput,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.expected_account_revision != 0
                && input.expected_catalog_revision != 0,
            Refusal::Input
        );
        let return_id = account_id.clone();
        let runtime_ready = self.runtime_ready;
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let account = book.catalog_account(&account_id)?.clone();
                let draft = book
                    .catalogs
                    .get(&account_id)
                    .cloned()
                    .ok_or(Refusal::Conflict)?;
                anyhow::ensure!(
                    account.revision == input.expected_account_revision
                        && draft.catalog_revision == input.expected_catalog_revision,
                    Refusal::Conflict
                );
                anyhow::ensure!(
                    matches!(draft.review, CatalogReview::Approved { .. })
                        && !draft.model_ids.is_empty(),
                    Refusal::Conflict
                );
                let validation = AccountValidation {
                    account_id: account_id.clone(),
                    account_revision: account.revision,
                    catalog_revision: draft.catalog_revision,
                    source_lock: account.source_lock.clone(),
                    model_ids: draft.model_ids.clone(),
                    validated_at_ms: chrono::Utc::now().timestamp_millis(),
                };
                book.routes
                    .validations
                    .insert(account_id.clone(), validation);
                let event = route_audit(
                    &book.instance_id,
                    &account_id,
                    draft.catalog_revision as u64,
                    &actor,
                    "route_validated",
                    draft.model_ids.len() as u64,
                );
                Ok((book, vec![event]))
            })?;
        self.invalidate_book_cache();
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account, runtime_ready))
    }

    pub(crate) fn route_network(&self) -> anyhow::Result<RouteNetworkView> {
        let Some(book) = self.cached_book()? else {
            return Ok(RouteNetworkView {
                supports_account_order: true,
                route_version: 0,
                runner_ready: self.runtime_ready,
                channels: Vec::new(),
                models: Vec::new(),
            });
        };
        Ok(route_network_from_book(book.as_ref(), self.runtime_ready))
    }

    /// Read-only impact of disabling or uninstalling one plugin on the route
    /// network: which public aliases and routes still reference its candidates.
    /// Never mutates state and never grants or revokes anything.
    pub(crate) fn plugin_route_impact(&self, plugin_id: &str) -> anyhow::Result<PluginRouteImpact> {
        anyhow::ensure!(
            (1..=64).contains(&plugin_id.len())
                && plugin_id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
            Refusal::Input
        );
        let network = self.route_network()?;
        let mut aliases = BTreeSet::new();
        let mut routes: BTreeMap<String, (String, BTreeSet<String>)> = BTreeMap::new();
        for model in &network.models {
            for candidate in &model.candidates {
                if candidate.plugin_id != plugin_id {
                    continue;
                }
                aliases.insert(model.public_model.clone());
                if let (Some(channel_id), Some(channel_name)) =
                    (candidate.channel_id.clone(), candidate.channel_name.clone())
                {
                    let entry = routes
                        .entry(channel_id)
                        .or_insert_with(|| (channel_name, BTreeSet::new()));
                    entry.1.insert(candidate.account_id.clone());
                }
            }
        }
        Ok(PluginRouteImpact {
            public_aliases: aliases.into_iter().collect(),
            routes: routes
                .into_iter()
                .map(|(channel_id, (name, accounts))| PluginRouteImpactRoute {
                    channel_id,
                    name,
                    account_count: accounts.len(),
                })
                .collect(),
        })
    }

    pub(crate) fn route_dispatch_plan(
        &self,
        public_model: Option<&str>,
    ) -> anyhow::Result<RouteDispatchPlanView> {
        let Some(book) = self.cached_book()? else {
            return Ok(RouteDispatchPlanView {
                route_version: 0,
                runner_ready: self.runtime_ready,
                public_model: public_model.map(str::to_string),
                candidates: Vec::new(),
            });
        };
        let network = route_network_from_book(book.as_ref(), self.runtime_ready);
        let mut candidates = Vec::new();
        for model in network.models {
            if public_model.is_some_and(|name| !name.eq_ignore_ascii_case(&model.public_model)) {
                continue;
            }
            candidates.extend(model.candidates);
        }
        Ok(RouteDispatchPlanView {
            route_version: network.route_version,
            runner_ready: network.runner_ready,
            public_model: public_model.map(str::to_string),
            candidates,
        })
    }

    pub(crate) fn eligible_bindings(&self) -> anyhow::Result<Vec<PluginRouteBinding>> {
        let Some(book) = self.cached_book()? else {
            return Ok(Vec::new());
        };
        let book = book.as_ref();
        let mut bindings = Vec::new();
        for account in &book.accounts {
            let Some(draft) = book.catalogs.get(&account.id) else {
                continue;
            };
            let CatalogReview::Approved { aliases, .. } = &draft.review else {
                continue;
            };
            for alias in aliases {
                if let Ok(binding) = book.route_eligibility(
                    &account.id,
                    &alias.model_id,
                    &alias.alias,
                    self.runtime_ready,
                ) {
                    bindings.push(binding);
                }
            }
        }
        bindings.sort_by(compare_bindings);
        order_ties(book, &mut bindings, |b| {
            Some((
                &b.account_id,
                &b.channel_id,
                &b.public_model,
                &b.model_id,
                b.role.as_str(),
                b.priority,
                b.weight,
            ))
        });
        Ok(bindings)
    }

    pub(crate) fn published_bindings_for(
        &self,
        public_model: &str,
    ) -> anyhow::Result<Vec<PluginRouteBinding>> {
        let bindings = self.eligible_bindings()?;
        Ok(bindings
            .into_iter()
            .filter(|binding| binding.public_model.eq_ignore_ascii_case(public_model))
            .collect())
    }

    pub(crate) fn recheck_route_channel(
        &self,
        account_id: &str,
        route_version: u64,
        public_model: &str,
        model_id: &str,
        plugin_id: &str,
    ) -> Result<PluginRouteBinding, &'static str> {
        let book = self.book_for_recheck()?;
        let Some(book) = book else {
            return Err("route_changed");
        };
        if route_version != book.routes.version {
            return Err("route_version_changed");
        }
        let binding =
            book.route_eligibility(account_id, model_id, public_model, self.runtime_ready)?;
        if binding.plugin_id != plugin_id {
            return Err("route_binding_changed");
        }
        Ok(binding)
    }

    #[allow(dead_code)] // exercised by route binding tests and consumed by the runtime transport
    pub(crate) fn recheck_binding(&self, binding: &PluginRouteBinding) -> Result<(), &'static str> {
        let book = self.book_for_recheck()?;
        let Some(book) = book else {
            return Err("route_changed");
        };
        if binding.route_version != book.routes.version {
            return Err("route_version_changed");
        }
        match book.route_eligibility(
            &binding.account_id,
            &binding.model_id,
            &binding.public_model,
            self.runtime_ready,
        ) {
            Ok(current) if current == *binding => Ok(()),
            Ok(_) => Err("route_binding_changed"),
            Err(reason) => Err(reason),
        }
    }

    pub(crate) fn revoke(
        &self,
        account_id: String,
        input: RevokeInput,
        actor: String,
    ) -> anyhow::Result<Account> {
        anyhow::ensure!(
            canonical_uuid(&account_id) && actor_valid(&actor) && input.expected_revision != 0,
            Refusal::Input
        );
        let expected_id = account_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let account = book
                    .accounts
                    .iter_mut()
                    .find(|account| account.id == account_id)
                    .ok_or(Refusal::NotFound)?;
                anyhow::ensure!(
                    account.revision == input.expected_revision
                        && account.status == Status::PreEnrolled,
                    Refusal::Conflict
                );
                account.status = Status::Revoked;
                account.revision = 2;
                let event = audit(account, &actor, "revoked");
                book.catalogs.remove(&account_id);
                book.routes.validations.remove(&account_id);
                if book.routes.published.remove(&account_id).is_some() {
                    book.routes.version = book
                        .routes
                        .version
                        .checked_add(1)
                        .ok_or(Refusal::Exhausted)?;
                }
                Ok((book, vec![event]))
            })?;
        self.invalidate_book_cache();
        if let Err(error) = crate::plugin_package::checkin::on_account_revoked(
            self.store,
            &expected_id,
            chrono::Utc::now().timestamp_millis(),
        ) {
            tracing::warn!(
                "plugin check-in ledger could not be disabled after revocation: {error}"
            );
        }
        book.accounts
            .into_iter()
            .find(|account| account.id == expected_id)
            .ok_or_else(|| Refusal::Corrupt.into())
    }
}
