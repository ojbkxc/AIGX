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
    #[error(
        "plugin model publication requires a runner, validation and a shared account authority"
    )]
    PublicationBlocked,
    #[error("plugin account metadata capacity reached")]
    Capacity,
    #[error("plugin account metadata integrity error")]
    Corrupt,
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
    Revoke,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CatalogChangeInput {
    expected_account_revision: u64,
    expected_catalog_revision: u16,
    action: CatalogAction,
    model_ids: Option<Vec<String>>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
enum CatalogReview {
    #[default]
    Draft,
    Approved {
        model_ids: Vec<String>,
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
}

#[derive(Serialize)]
struct ModelRoutePreflight {
    model_id: String,
    route_eligible: bool,
    reason: &'static str,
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
    // Administrative explanation for this exact account, source lock and
    // catalog revision; not an authorization or customer-visible route.
    route_preflight: Vec<ModelRoutePreflight>,
    publication_blockers: [&'static str; 3],
    published: bool,
    customer_visible: bool,
    route_eligible: bool,
}

impl Catalog {
    fn from_account(account: &Account, draft: Option<CatalogDraft>) -> Self {
        let (catalog_revision, model_ids, state, approved_model_ids) = match draft {
            None => (0, Vec::new(), "not_staged", Vec::new()),
            Some(record) => {
                let (state, approved) = match record.review {
                    CatalogReview::Draft => ("draft", Vec::new()),
                    CatalogReview::Approved { model_ids } => ("approved", model_ids),
                    CatalogReview::Revoked => ("revoked", Vec::new()),
                };
                (record.catalog_revision, record.model_ids, state, approved)
            }
        };
        let route_preflight = model_ids
            .iter()
            .map(|id| ModelRoutePreflight {
                model_id: id.clone(),
                route_eligible: false,
                reason: if state == "revoked" {
                    "review_revoked"
                } else if approved_model_ids.contains(id) {
                    "publication_blocked"
                } else {
                    "model_not_approved"
                },
            })
            .collect();
        Self {
            instance_id: account.instance_id.clone(),
            account_id: account.id.clone(),
            account_revision: account.revision,
            source_lock: account.source_lock.clone(),
            catalog_revision,
            model_ids,
            origin: "manual_staging",
            state,
            approved_model_ids,
            route_preflight,
            publication_blockers: PUBLICATION_BLOCKERS,
            published: false,
            customer_visible: false,
            route_eligible: false,
        }
    }
}

fn valid_approval(ids: &[String], staged: &[String]) -> bool {
    let mut normalized = HashSet::new();
    !ids.is_empty()
        && valid_models(ids)
        && ids
            .iter()
            .all(|id| staged.contains(id) && normalized.insert(id.to_ascii_lowercase()))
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
}

impl Book {
    fn new() -> Self {
        Self {
            schema: 1,
            instance_id: Uuid::new_v4().to_string(),
            accounts: Vec::new(),
            catalogs: BTreeMap::new(),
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
                        && match &draft.review {
                            CatalogReview::Approved { model_ids } => {
                                draft.catalog_revision < MAX_CATALOG_REVISION
                                    && valid_approval(model_ids, &draft.model_ids)
                            }
                            CatalogReview::Draft | CatalogReview::Revoked => true,
                        }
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

    pub(crate) fn get(&self, account_id: &str) -> anyhow::Result<Account> {
        anyhow::ensure!(canonical_uuid(account_id), Refusal::Input);
        let book = self.store.get::<Book>(KEY)?.ok_or(Refusal::NotFound)?;
        book.validate()?;
        book.accounts
            .into_iter()
            .find(|account| account.id == account_id)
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
        Ok(Catalog::from_account(
            account,
            book.catalogs.get(account_id).cloned(),
        ))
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
                let (account, draft) = book.checked_catalog(
                    &account_id,
                    input.expected_account_revision,
                    input.expected_catalog_revision,
                )?;
                if draft.map_or(input.model_ids.is_empty(), |record| {
                    record.model_ids == input.model_ids
                }) {
                    return Ok((book, Vec::new()));
                }
                let prior_rev = input.expected_catalog_revision;
                anyhow::ensure!(prior_rev < MAX_CATALOG_REVISION, Refusal::Capacity);
                let new_rev = prior_rev + 1;
                let event = catalog_audit(
                    account,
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
                    },
                );
                Ok((book, vec![event]))
            })?;
        let account = book.catalog_account(&return_id)?;
        let draft = book.catalogs.get(&return_id).cloned();
        Ok(Catalog::from_account(account, draft))
    }

    pub(crate) fn change_catalog(
        &self,
        account_id: String,
        input: CatalogChangeInput,
        actor: String,
    ) -> anyhow::Result<Catalog> {
        anyhow::ensure!(
            canonical_uuid(&account_id)
                && actor_valid(&actor)
                && input.expected_account_revision != 0
                && matches!(input.action, CatalogAction::Approve) == input.model_ids.is_some(),
            Refusal::Input
        );
        let return_id = account_id.clone();
        let book = self
            .store
            .mutate_with_writes(KEY, move |prior: Option<Book>| {
                let mut book = prior.ok_or(Refusal::NotFound)?;
                book.validate()?;
                let (account, prior) = book.checked_catalog(
                    &account_id,
                    input.expected_account_revision,
                    input.expected_catalog_revision,
                )?;
                let mut draft = prior.cloned().ok_or(Refusal::Conflict)?;
                let (action, model_count) = match input.action {
                    CatalogAction::Approve => {
                        let model_ids = input.model_ids.ok_or(Refusal::Input)?;
                        anyhow::ensure!(valid_approval(&model_ids, &draft.model_ids), Refusal::Input);
                        if matches!(&draft.review, CatalogReview::Approved { model_ids: approved } if *approved == model_ids) {
                            return Ok((book, Vec::new()));
                        }
                        // Reserve the final revision for withdrawing an approval.
                        anyhow::ensure!(draft.catalog_revision < MAX_CATALOG_REVISION - 1, Refusal::Capacity);
                        let model_count = model_ids.len();
                        draft.review = CatalogReview::Approved { model_ids };
                        ("catalog_approved", model_count)
                    }
                    CatalogAction::Publish => {
                        anyhow::ensure!(matches!(draft.review, CatalogReview::Approved { .. }), Refusal::Conflict);
                        return Err(Refusal::PublicationBlocked.into());
                    }
                    CatalogAction::Revoke => {
                        let model_count = match &draft.review {
                            CatalogReview::Approved { model_ids } => model_ids.len(),
                            CatalogReview::Revoked => return Ok((book, Vec::new())),
                            CatalogReview::Draft => return Err(Refusal::Conflict.into()),
                        };
                        draft.review = CatalogReview::Revoked;
                        ("catalog_approval_revoked", model_count)
                    }
                };
                draft.catalog_revision += 1;
                let event = catalog_audit(account, &actor, action, draft.catalog_revision, model_count);
                book.catalogs.insert(account_id, draft);
                Ok((book, vec![event]))
            })?;
        let account = book.catalog_account(&return_id)?;
        Ok(Catalog::from_account(
            account,
            book.catalogs.get(&return_id).cloned(),
        ))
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
                Ok((book, vec![event]))
            })?;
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
