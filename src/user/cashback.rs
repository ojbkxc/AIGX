//! Payout receipts are part of the wallet snapshot, so the credited balance,
//! audit event and customer-facing history agree after a crash or replay.

use anyhow::Result;
use serde::Serialize;
use std::cmp::Reverse;

use super::{wallet, UserStore, WalletChange, WalletEventKind};
use crate::payment::cashback::{
    cashback_quota, mask_email, CashbackInstruction, CashbackReceipt, RATE_PERCENT,
};

const RECENT_CASHBACK_LIMIT: usize = 50;

#[derive(Serialize)]
pub(crate) struct CashbackHistory {
    rate_percent: i64,
    total_quota: u64,
    count: usize,
    items: Vec<CashbackReceipt>,
}

impl UserStore {
    pub(crate) fn cashback_instruction(
        &self,
        invitee_id: &str,
        paid_cents: i64,
        quota_per_yuan: f64,
    ) -> Option<CashbackInstruction> {
        let users = self.by_id.read();
        let invitee = users.get(invitee_id)?;
        let inviter = users.get(&invitee.inviter_id)?;
        if inviter.id == invitee.id {
            return None;
        }
        let Some(cashback_quota) = cashback_quota(paid_cents, quota_per_yuan) else {
            tracing::warn!("Referral cashback amount exceeds supported precision or range");
            return None;
        };
        (cashback_quota > 0).then(|| CashbackInstruction {
            inviter_id: inviter.id.clone(),
            receipt: CashbackReceipt {
                created_at: chrono::Utc::now().timestamp(),
                invitee: mask_email(&invitee.email),
                paid_cents,
                cashback_quota,
            },
        })
    }

    pub(crate) fn credit_cashback_once(
        &self,
        order_no: &str,
        instruction: CashbackInstruction,
    ) -> Result<()> {
        let CashbackInstruction {
            inviter_id,
            receipt,
        } = instruction;
        anyhow::ensure!(
            receipt.cashback_quota > 0 && receipt.paid_cents > 0,
            "invalid cashback"
        );
        let mut users = self.by_id.write();
        let user = users
            .get_mut(&inviter_id)
            .ok_or_else(|| anyhow::anyhow!("cashback recipient no longer exists"))?;
        let change = WalletChange::new(user, WalletEventKind::ReferralCashback, None);
        let mut next = user.clone();
        let order_no = order_no.to_owned();
        let saved = wallet::mutate(&self.store, &inviter_id, move |durable| {
            if let Some(previous) = durable.cashback_receipts.get(&order_no) {
                anyhow::ensure!(previous == &receipt, "conflicting cashback receipt");
                return Ok((durable.clone(), None));
            }
            anyhow::ensure!(
                durable.version <= next.version && next.follows_topup_receipts_of(durable),
                "cashback recipient snapshot is behind storage"
            );
            anyhow::ensure!(
                !next.cashback_receipts.contains_key(&order_no),
                "cashback receipt missing from storage"
            );
            next.quota = next
                .quota
                .checked_add(receipt.cashback_quota)
                .ok_or_else(|| anyhow::anyhow!("cashback quota overflow"))?;
            next.version = next
                .version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("cashback user version overflow"))?;
            next.cashback_receipts.insert(order_no, receipt);
            Ok((next, Some(change)))
        })?;
        if saved.version >= user.version {
            *user = saved;
        }
        Ok(())
    }

    pub(crate) fn cashback_history(&self, user_id: &str) -> Option<CashbackHistory> {
        let users = self.by_id.read();
        let user = users.get(user_id)?;
        let mut ordered: Vec<_> = user.cashback_receipts.iter().collect();
        ordered.sort_unstable_by_key(|(key, receipt)| (Reverse(receipt.created_at), *key));
        let total_quota = ordered.iter().fold(0_u64, |sum, (_, item)| {
            sum.saturating_add(item.cashback_quota as u64)
        });
        let count = ordered.len();
        let items = ordered
            .into_iter()
            .take(RECENT_CASHBACK_LIMIT)
            .map(|(_, receipt)| receipt.clone())
            .collect();
        Some(CashbackHistory {
            rate_percent: RATE_PERCENT,
            count,
            total_quota,
            items,
        })
    }
}
