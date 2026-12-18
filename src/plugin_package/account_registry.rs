//! Non-runnable supplier plugin metadata for an explicitly local instance.
use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::source_match::source_locks::{self, Lock};
use crate::storage::FileStore;

const KEY: &str = "plugin_account_pre_enrollments:v1";
const AUDIT: &str = "plugin_account_pre_enrollment_audit:v1";
const MAX_ACCOUNTS: usize = 128;
const MAX_MODELS: usize = 32;
const MAX_MODEL_ID_BYTES: usize = 128;
const MAX_MODEL_BYTES: usize = 2048;
const MAX_CATALOG_REVISION: u16 = 256;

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
    #[error("plugin account revision changed or account already revoked")]
    Conflict,
    #[error("plugin account metadata capacity reached")]
    Capacity,
    #[error("plugin account metadata integrity error")]
    Corrupt,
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

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CatalogDraft {
    catalog_revision: u16,
    model_ids: Vec<String>,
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
    published: bool,
}

impl Catalog {
    fn from_account(account: &Account, draft: Option<CatalogDraft>) -> Self {
        let (catalog_revision, model_ids) = draft
            .map(|record| (record.catalog_revision, record.model_ids))
            .unwrap_or_default();
        Self {
            instance_id: account.instance_id.clone(),
            account_id: account.id.clone(),
            account_revision: account.revision,
            source_lock: account.source_lock.clone(),
            catalog_revision,
            model_ids,
            origin: "manual_staging",
            published: false,
        }
    }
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
    // The same account book transaction binds drafts to immutable source
    // locks and removes them when revocation writes its tombstone.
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
                let account = book.catalog_account(&account_id)?;
                let prior_rev = book
                    .catalogs
                    .get(&account_id)
                    .map_or(0, |draft| draft.catalog_revision);
                anyhow::ensure!(
                    account.revision == input.expected_account_revision
                        && prior_rev == input.expected_catalog_revision,
                    Refusal::Conflict
                );
                if book
                    .catalogs
                    .get(&account_id)
                    .map_or(input.model_ids.is_empty(), |draft| {
                        draft.model_ids == input.model_ids
                    })
                {
                    return Ok((book, Vec::new()));
                }
                anyhow::ensure!(prior_rev < MAX_CATALOG_REVISION, Refusal::Capacity);
                let new_rev = prior_rev + 1;
                let model_count = input.model_ids.len();
                let (key, mut event) = audit(account, &actor, "catalog_staged");
                let event_key = format!("{key}:catalog:{new_rev}");
                event["catalog_revision"] = json!(new_rev);
                event["model_count"] = json!(model_count);
                event["source_lock"] = json!(account.source_lock);
                book.catalogs.insert(
                    account_id,
                    CatalogDraft {
                        catalog_revision: new_rev,
                        model_ids: input.model_ids,
                    },
                );
                Ok((book, vec![(event_key, event)]))
            })?;
        let account = book.catalog_account(&return_id)?;
        let draft = book.catalogs.get(&return_id).cloned();
        Ok(Catalog::from_account(account, draft))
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
        book.accounts
            .into_iter()
            .find(|account| account.id == expected_id)
            .ok_or_else(|| Refusal::Corrupt.into())
    }
}
