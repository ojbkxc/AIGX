//! Non-runnable supplier plugin metadata for an explicitly local instance.
use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::source_match::source_locks::{self, Lock};
use crate::storage::FileStore;

const KEY: &str = "plugin_account_pre_enrollments:v1";
const AUDIT: &str = "plugin_account_pre_enrollment_audit:v1";
const MAX_ACCOUNTS: usize = 128;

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

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    schema: u8,
    instance_id: String,
    accounts: Vec<Account>,
}

impl Book {
    fn new() -> Self {
        Self {
            schema: 1,
            instance_id: Uuid::new_v4().to_string(),
            accounts: Vec::new(),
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
        }
        Ok(())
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
                Ok((book, vec![event]))
            })?;
        book.accounts
            .into_iter()
            .find(|account| account.id == expected_id)
            .ok_or_else(|| Refusal::Corrupt.into())
    }
}
