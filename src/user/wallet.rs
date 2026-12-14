//! Wallet book entries, not gross request costs. Holds affect available quota
//! but not the book balance. Historical transactions are not reconstructed.

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::storage::FileStore;

use super::{User, UserStore};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WalletEventKind {
    Topup,
    WalletUsage,
    SubscriptionPurchase,
    SubscriptionRefund,
    Redemption,
    Referral,
    ReferralCashback,
    Checkin,
    ManualAdjustment,
    OtherAdjustment,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct WalletEntry {
    /// Fixed-width sequence is the persisted per-user version for order and cursor stability.
    id: String,
    kind: WalletEventKind,
    delta_quota: String,
    balance_before_quota: String,
    balance_after_quota: String,
    created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(super) struct WalletJournal {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_book_balance: Option<String>,
    #[serde(default)]
    pub(super) gap: bool,
    // For standalone JSON: one atomic snapshot can carry both balance and a
    // bounded recent journal. On migration these rows remain readable.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    fallback_entries: Vec<WalletEntry>,
    #[serde(default)]
    truncated: bool,
}

impl WalletJournal {
    pub(super) fn is_empty(&self) -> bool {
        self.last_book_balance.is_none() && !self.gap && self.fallback_entries.is_empty()
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct WalletLedgerPage {
    entries: Vec<WalletEntry>,
    next_cursor: Option<String>,
    available_quota: String,
    reserved_quota: String,
    book_balance_quota: String,
    coverage: &'static str,
    reconciliation: &'static str,
    truncated: bool,
}

#[derive(Debug, Clone)]
pub(super) struct WalletChange {
    before: i128,
    kind: WalletEventKind,
    reference: Option<String>,
}

pub(super) fn book_balance(user: &User) -> i128 {
    i128::from(user.quota) - i128::from(user.used_quota)
}

impl WalletChange {
    pub(super) fn new(before: &User, kind: WalletEventKind, reference: Option<String>) -> Self {
        Self {
            before: book_balance(before),
            kind,
            reference,
        }
    }
}

#[cfg(feature = "sqlite-kv")]
fn event_prefix(user_id: &str) -> String {
    format!("wallet_event:v1:{}:", hex::encode(user_id.as_bytes()))
}

fn new_entry(
    durable_before: &User,
    target: &mut User,
    change: WalletChange,
) -> Option<WalletEntry> {
    // A prior charge may have accrued in memory when persistence was unavailable.
    // Never hide that gap by anchoring a new transaction to a changed balance.
    target.wallet_journal.gap |= durable_before.wallet_journal.gap;
    let after = book_balance(target);
    if change.before == after {
        return None;
    }
    target.wallet_journal.gap |= book_balance(durable_before) != change.before
        || durable_before
            .wallet_journal
            .last_book_balance
            .as_deref()
            .is_some_and(|last| last != change.before.to_string().as_str());
    let after = after.to_string();
    let entry = WalletEntry {
        id: format!("{:020}", target.version),
        kind: change.kind,
        delta_quota: (book_balance(target) - change.before).to_string(),
        balance_before_quota: change.before.to_string(),
        balance_after_quota: after.clone(),
        created_at: chrono::Utc::now().timestamp(),
        reference: change.reference,
    };
    target.wallet_journal.last_book_balance = Some(after);
    Some(entry)
}

/// Run a wallet mutation exactly once with its event. A replay may return the
/// original durable snapshot (without an event) rather than append a duplicate.
pub(super) fn mutate(
    store: &FileStore,
    user_id: &str,
    f: impl FnOnce(&User) -> Result<(User, Option<WalletChange>)> + Send + 'static,
) -> Result<User> {
    let key = format!("user:{user_id}");
    #[cfg(feature = "sqlite-kv")]
    {
        let prefix = event_prefix(user_id);
        store.mutate_with_writes::<User, _>(&key, move |current| {
            let current = current.ok_or_else(|| anyhow::anyhow!("user no longer exists"))?;
            let (mut target, change) = f(&current)?;
            let writes =
                if let Some(entry) = change.and_then(|c| new_entry(&current, &mut target, c)) {
                    vec![(
                        format!("{prefix}{}", entry.id),
                        serde_json::to_value(&entry)?,
                    )]
                } else {
                    Vec::new()
                };
            Ok((target, writes))
        })
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        const JSON_RECENT_LIMIT: usize = 256;
        store.mutate::<User, _>(&key, move |current| {
            let current = current.ok_or_else(|| anyhow::anyhow!("user no longer exists"))?;
            let (mut target, change) = f(&current)?;
            if let Some(entry) = change.and_then(|c| new_entry(&current, &mut target, c)) {
                target.wallet_journal.fallback_entries.push(entry);
                if target.wallet_journal.fallback_entries.len() > JSON_RECENT_LIMIT {
                    target.wallet_journal.fallback_entries.remove(0);
                    target.wallet_journal.truncated = true;
                }
            }
            Ok(target)
        })
    }
}

pub(crate) fn parse_cursor(raw: &str) -> Option<u64> {
    let version = raw.strip_prefix("v1-")?;
    (version.len() == 20 && version.bytes().all(|c| c.is_ascii_digit()))
        .then(|| version.parse().ok())
        .flatten()
}

impl UserStore {
    pub(crate) fn wallet_ledger_page(
        &self,
        user_id: &str,
        limit: usize,
        cursor: Option<u64>,
    ) -> Result<Option<WalletLedgerPage>> {
        let Some(user) = self.get_by_id(user_id) else {
            return Ok(None);
        };
        let limit = limit.clamp(1, 100);
        let upper_version = match (user.version.checked_add(1), cursor) {
            (Some(snapshot_bound), Some(cursor_bound)) => Some(snapshot_bound.min(cursor_bound)),
            (bound, None) | (None, bound) => bound,
        };
        let mut entries = Vec::with_capacity(limit + 1);
        #[cfg(feature = "sqlite-kv")]
        {
            let prefix = event_prefix(user_id);
            let upper_key = upper_version.map_or_else(
                || format!("{prefix}\u{10ffff}"),
                |bound| format!("{prefix}{bound:020}"),
            );
            // Even a cursor copied from another user only changes the range within this user's
            // explicit prefix. No external query input ever becomes part of a stored key prefix.
            for key in self.store.list_range_desc(&prefix, &upper_key, limit + 1)? {
                let entry = self
                    .store
                    .get::<WalletEntry>(&key)?
                    .ok_or_else(|| anyhow::anyhow!("wallet journal entry disappeared"))?;
                anyhow::ensure!(
                    key == format!("{prefix}{}", entry.id),
                    "wallet journal key mismatch"
                );
                entries.push(entry);
            }
        }
        // JSON-only deployments store the most recent rows atomically in the user
        // snapshot. Include them after a migration to the SQL KV backend as well.
        for entry in user.wallet_journal.fallback_entries.iter().rev() {
            if upper_version.is_none_or(|bound| {
                parse_cursor(&format!("v1-{}", entry.id)).is_some_and(|v| v < bound)
            }) {
                entries.push(entry.clone());
            }
            if entries.len() > (limit + 1) * 2 {
                break;
            }
        }
        entries.sort_by(|a, b| b.id.cmp(&a.id));
        entries.dedup_by(|a, b| a.id == b.id);
        let has_more = entries.len() > limit;
        entries.truncate(limit);
        let next_cursor = has_more
            .then(|| entries.last().map(|entry| format!("v1-{}", entry.id)))
            .flatten();

        let balance = book_balance(&user).to_string();
        let reconciliation = if user.wallet_journal.gap {
            "gap"
        } else {
            match &user.wallet_journal.last_book_balance {
                Some(last) if last == &balance => "matched",
                Some(_) => "gap",
                None => "unavailable",
            }
        };
        Ok(Some(WalletLedgerPage {
            entries,
            next_cursor,
            available_quota: user.remaining().to_string(),
            reserved_quota: user.reserved_total().to_string(),
            book_balance_quota: balance,
            coverage: "recorded_only",
            reconciliation,
            truncated: user.wallet_journal.truncated,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::user::Role;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn store(tmp: &TempDir) -> UserStore {
        UserStore::new(Arc::new(FileStore::new(tmp.path().to_owned())))
    }

    #[test]
    fn topup_and_wallet_settlement_survive_reopen_without_double_posting() {
        let tmp = TempDir::new().unwrap();
        let users = store(&tmp);
        let user = users
            .create("wallet-ledger@example.com", "pw", Role::User, 40)
            .unwrap();
        assert_eq!(
            users
                .wallet_ledger_page(&user.id, 25, None)
                .unwrap()
                .unwrap()
                .reconciliation,
            "unavailable"
        );
        assert_eq!(
            users.credit_topup_once(&user.id, "TOPUP-1", 30).unwrap(),
            30
        );
        assert_eq!(
            users.credit_topup_once(&user.id, "TOPUP-1", 99).unwrap(),
            30
        );

        let reserved = users.reserve_quota(&user.id, 20).unwrap();
        let held = users
            .wallet_ledger_page(&user.id, 25, None)
            .unwrap()
            .unwrap();
        assert_eq!(held.entries.len(), 1);
        assert_eq!(held.book_balance_quota, "70");
        assert_eq!(held.available_quota, "50");
        assert_eq!(held.reserved_quota, "20");

        users.settle_quota(&user.id, reserved, 15);
        users.settle_quota(&user.id, reserved, 15);
        let other = users
            .create("different-wallet@example.com", "pw", Role::User, 0)
            .unwrap();
        users.credit_topup_once(&other.id, "OTHER", 8).unwrap();
        drop(users);

        let users = store(&tmp);
        let first = users
            .wallet_ledger_page(&user.id, 1, None)
            .unwrap()
            .unwrap();
        assert_eq!(first.reconciliation, "matched");
        assert_eq!(first.book_balance_quota, "55");
        assert_eq!(first.entries[0].kind, WalletEventKind::WalletUsage);
        assert_eq!(first.entries[0].delta_quota, "-15");
        let cursor = parse_cursor(first.next_cursor.as_deref().unwrap()).unwrap();
        let second = users
            .wallet_ledger_page(&user.id, 1, Some(cursor))
            .unwrap()
            .unwrap();
        assert_eq!(second.entries.len(), 1);
        assert_eq!(second.entries[0].kind, WalletEventKind::Topup);
        assert_eq!(second.entries[0].reference.as_deref(), Some("TOPUP-1"));
        assert!(second.next_cursor.is_none());
        assert!(users
            .wallet_ledger_page("no-such-user", 25, None)
            .unwrap()
            .is_none());
    }

    #[test]
    fn compensation_and_manual_adjustment_are_distinct_reconcilable_entries() {
        let tmp = TempDir::new().unwrap();
        let users = store(&tmp);
        let user = users
            .create("adjust-wallet@example.com", "pw", Role::User, 100)
            .unwrap();
        let debit = users
            .begin_subscription_purchase(&user.id, 30, "premium", "SUB-1")
            .unwrap()
            .unwrap();
        users
            .rollback_subscription_purchase(&user.id, debit)
            .unwrap();
        users
            .adjust_quota(
                &user.id,
                "adj1",
                -20,
                "Private operator reason",
                "admin@example.com",
            )
            .unwrap();
        users
            .adjust_quota(
                &user.id,
                "adj1",
                -20,
                "Private operator reason",
                "admin@example.com",
            )
            .unwrap();
        let page = users
            .wallet_ledger_page(&user.id, 25, None)
            .unwrap()
            .unwrap();
        assert_eq!(page.book_balance_quota, "80");
        assert_eq!(
            (page.entries[0].kind, page.entries[0].delta_quota.as_str()),
            (WalletEventKind::ManualAdjustment, "-20")
        );
        assert_eq!(
            (page.entries[1].kind, page.entries[1].delta_quota.as_str()),
            (WalletEventKind::SubscriptionRefund, "30")
        );
        assert_eq!(
            (page.entries[2].kind, page.entries[2].delta_quota.as_str()),
            (WalletEventKind::SubscriptionPurchase, "-30")
        );
        assert_eq!(page.entries[1].reference, page.entries[2].reference);
        let rendered = serde_json::to_string(&page).unwrap();
        assert!(
            !rendered.contains("Private operator reason")
                && !rendered.contains("admin@example.com")
        );
    }

    #[test]
    fn cursor_requires_a_fixed_width_unsigned_sequence() {
        assert_eq!(parse_cursor("v1-00000000000000000005"), Some(5));
        for malformed in [
            "x-00000000000000000005",
            "v1-5",
            "v1-+0000000000000000005",
            "v1-99999999999999999999",
        ] {
            assert_eq!(parse_cursor(malformed), None);
        }
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn duplicate_journal_key_rolls_back_the_balance_and_idempotency_receipt() {
        let tmp = TempDir::new().unwrap();
        let users = store(&tmp);
        let user = users
            .create("failed-wallet@example.com", "pw", Role::User, 100)
            .unwrap();
        let conflicting_key = format!("{}{:020}", event_prefix(&user.id), user.version + 1);
        users
            .store
            .put(&conflicting_key, &"injected duplicate")
            .unwrap();
        assert!(users
            .credit_topup_once(&user.id, "not-credited", 40)
            .is_err());
        assert_eq!(users.get_by_id(&user.id).unwrap().quota, 100);
        let disk = users
            .store
            .get::<User>(&format!("user:{}", user.id))
            .unwrap()
            .unwrap();
        assert_eq!(disk.quota, 100);
        assert!(!disk.topup_receipts.contains_key("not-credited"));
    }
}
