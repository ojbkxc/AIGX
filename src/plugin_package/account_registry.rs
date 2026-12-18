//! Non-runnable supplier plugin metadata for an explicitly local instance.
use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::source_match::source_locks::{self, Lock};
use crate::storage::FileStore;

#[cfg(test)]
mod tests;

const KEY: &str = "plugin_account_pre_enrollments:v1";
const AUDIT: &str = "plugin_account_pre_enrollment_audit:v1";
const MAX_ACCOUNTS: usize = 128;
const MAX_MODELS: usize = 32;
const MAX_MODEL_ID_BYTES: usize = 128;
const MAX_MODEL_BYTES: usize = 2048;
const MAX_ALIASES: usize = 32;
const MAX_SYNC_ERROR_BYTES: usize = 64;
const MAX_CATALOG_REVISION: u16 = 256;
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
enum Status {
    PreEnrolled,
    Revoked,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Account {
    id: String,
    instance_id: String,
    revision: u64,
    status: Status,
    source_lock: Lock,
    runtime_authorized: bool,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SyncInput {
    expected_account_revision: u64,
    expected_catalog_revision: u16,
    plugin_id: String,
    plugin_version: String,
    account_id: String,
    outcome: SyncOutcome,
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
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
}

#[derive(Debug, Eq, PartialEq, Serialize)]
struct ModelRoutePreflight {
    model_id: String,
    route_eligible: bool,
    reason: &'static str,
}

#[derive(Serialize)]
struct PublishedModelView {
    public_model: String,
    model_id: String,
    account_id: String,
}

#[derive(Serialize)]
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
    fn from_book(book: &Book, account: &Account) -> Self {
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
            .map(|id| book.model_route_preflight(&account.id, id))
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
        let publication_blockers = if published {
            Vec::new()
        } else {
            publication_blockers_for(book, account, draft)
        };
        let route_eligible = route_preflight.iter().any(|row| row.route_eligible);
        let customer_visible = published && !published_models.is_empty();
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
            && bytes <= MAX_MODEL_BYTES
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

fn valid_models(ids: &[String]) -> bool {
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

fn publication_readiness(
    _book: &Book,
    _account: &Account,
    _draft: &CatalogDraft,
) -> Vec<&'static str> {
    PUBLICATION_BLOCKERS.to_vec()
}

fn publication_blockers_for(
    book: &Book,
    account: &Account,
    draft: Option<&CatalogDraft>,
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
            if !valid_approval(model_ids, &record.model_ids) || !valid_aliases(aliases, model_ids) {
                if !blockers.contains(&"model_not_approved") {
                    blockers.push("model_not_approved");
                }
            }
            if blockers.is_empty() {
                blockers.extend(publication_readiness(book, account, record));
            }
            blockers
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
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

    fn model_route_preflight(&self, account_id: &str, model_id: &str) -> ModelRoutePreflight {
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
        match &draft.review {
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
                if !aliases.iter().any(|binding| binding.model_id == model_id) {
                    return not_eligible("alias_binding_missing");
                }
            }
        }
        if self.publication_live(account_id).is_some() {
            ModelRoutePreflight {
                model_id: model_id.to_string(),
                route_eligible: true,
                reason: "eligible",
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

pub(crate) struct Registry<'a> {
    store: &'a FileStore,
}

impl<'a> Registry<'a> {
    pub(crate) fn new(store: &'a FileStore) -> anyhow::Result<Self> {
        anyhow::ensure!(store.is_local_sqlite(), Refusal::Storage);
        Ok(Self { store })
    }

    pub(crate) fn list(&self) -> anyhow::Result<Vec<Account>> {
        let Some(book) = self.store.get::<Book>(KEY)? else {
            return Ok(Vec::new());
        };
        book.validate()?;
        Ok(book.accounts)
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
        book.accounts
            .into_iter()
            .last()
            .ok_or_else(|| Refusal::Corrupt.into())
    }

    pub(crate) fn catalog(&self, account_id: &str) -> anyhow::Result<Catalog> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.store.get::<Book>(KEY)?.ok_or(Refusal::NotFound)?;
        book.validate()?;
        let account = book.catalog_account(account_id)?;
        Ok(Catalog::from_book(&book, account))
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
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account))
    }

    pub(crate) fn sync_catalog(
        &self,
        account_id: String,
        input: SyncInput,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.account_id == account_id
                && input.expected_account_revision != 0
                && !input.plugin_id.is_empty()
                && input.plugin_id.len() <= 128
                && !input.plugin_id.chars().any(char::is_control)
                && !input.plugin_version.is_empty()
                && input.plugin_version.len() <= 128
                && !input.plugin_version.chars().any(char::is_control)
                && match &input.outcome {
                    SyncOutcome::Synced { model_ids } => valid_models(model_ids),
                    SyncOutcome::Failed { error_code } => valid_error_code(error_code),
                },
            Refusal::Input
        );
        let return_id = account_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let account = book.catalog_account(&account_id)?.clone();
                anyhow::ensure!(
                    account.revision == input.expected_account_revision
                        && account.source_lock.id() == input.plugin_id
                        && account.source_lock.version() == input.plugin_version,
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
                match input.outcome {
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
                        let event =
                            catalog_audit(&account, &actor, "catalog_synced", new_rev, count);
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
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account))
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
                        let blockers = publication_blockers_for(&book, &account, Some(&draft));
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
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_book(&book, account))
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
                if book.routes.published.remove(&account_id).is_some() {
                    book.routes.version = book
                        .routes
                        .version
                        .checked_add(1)
                        .ok_or(Refusal::Exhausted)?;
                }
                Ok((book, vec![event]))
            })?;
        book.accounts
            .into_iter()
            .find(|account| account.id == expected_id)
            .ok_or_else(|| Refusal::Corrupt.into())
    }
}
