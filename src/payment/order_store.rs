//! 订单存储 — 基于 FileStore 的 TopUpOrder 持久化。

use anyhow::Result;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::sync::Arc;

use super::{
    cashback::CashbackInstruction, ManualTopUpEvidence, TopUpOrder, TopUpSettlementIntent,
};
use crate::storage::FileStore;
use crate::user::UserStore;

pub struct OrderStore {
    store: Arc<FileStore>,
    by_no: RwLock<HashMap<String, TopUpOrder>>,
}

/// Settlement result: only `Completed` permits a new success notification.
#[derive(Debug)]
pub(crate) enum TopUpSettlement {
    Completed {
        order: Box<TopUpOrder>,
        credited_quota: i64,
    },
    AlreadyPaid,
    NotPending,
    EvidenceConflict,
}

/// Reconcile only the internal order and its durable wallet receipt, not the gateway.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", content = "receipt_quota", rename_all = "snake_case")]
pub(crate) enum TopUpBookCheck {
    Matched(#[serde(serialize_with = "serialize_book_quota")] i64),
    CreditedPending(#[serde(serialize_with = "serialize_book_quota")] i64),
    Mismatch(#[serde(serialize_with = "serialize_book_quota")] i64),
    NotRecorded,
    Unavailable,
}

fn serialize_book_quota<S>(quota: &i64, serializer: S) -> std::result::Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    serializer.serialize_str(&quota.to_string())
}

impl OrderStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_no: RwLock::new(HashMap::new()),
        };
        let _ = s.load();
        s
    }

    pub fn load(&self) -> Result<()> {
        let keys = self.store.list("order:")?;
        let mut by_no = self.by_no.write();
        by_no.clear();
        for key in &keys {
            if let Some(o) = self.store.get::<TopUpOrder>(key)? {
                by_no.insert(o.trade_no.clone(), o);
            }
        }
        Ok(())
    }

    pub fn insert(&self, order: &TopUpOrder) -> Result<()> {
        let mut by_no = self.by_no.write();
        anyhow::ensure!(!by_no.contains_key(&order.trade_no), "order already exists");
        self.store
            .put(&format!("order:{}", order.trade_no), order)?;
        by_no.insert(order.trade_no.clone(), order.clone());
        Ok(())
    }

    pub fn get(&self, trade_no: &str) -> Option<TopUpOrder> {
        self.by_no.read().get(trade_no).cloned()
    }

    /// Read the receipt without holding the global order lock across storage I/O.
    /// Re-read the order afterward: get() waits for a local settlement in flight,
    /// and we discard mismatched snapshots instead of reporting a transient gap.
    pub(crate) fn inspect_topup(
        &self,
        trade_no: &str,
        users: &UserStore,
    ) -> Option<(TopUpOrder, TopUpBookCheck)> {
        self.inspect_topup_for_owner(trade_no, users, None)
    }

    pub(crate) fn inspect_topup_for_owner(
        &self,
        trade_no: &str,
        users: &UserStore,
        owner: Option<&str>,
    ) -> Option<(TopUpOrder, TopUpBookCheck)> {
        let get = || {
            self.get(trade_no)
                .filter(|order| owner.is_none_or(|id| order.user_id == id))
        };
        let mut order = get()?;
        for _ in 0..2 {
            let receipt = users.persisted_topup_receipt(&order.user_id, trade_no);
            let after = get()?;
            if after.status != order.status
                || after.user_id != order.user_id
                || after.credited_quota != order.credited_quota
            {
                order = after;
                continue;
            }
            let check = match receipt {
                Ok(Some(quota)) if quota > 0 => match after.status.as_str() {
                    "paid" if after.credited_quota == Some(quota) => TopUpBookCheck::Matched(quota),
                    "pending" if after.credited_quota.is_none() => {
                        TopUpBookCheck::CreditedPending(quota)
                    }
                    _ => TopUpBookCheck::Mismatch(quota),
                },
                Ok(Some(quota)) => TopUpBookCheck::Mismatch(quota),
                Ok(None) => TopUpBookCheck::NotRecorded,
                Err(_) => TopUpBookCheck::Unavailable,
            };
            return Some((after, check));
        }
        Some((order, TopUpBookCheck::Unavailable))
    }

    /// Credit (idempotently) first, then persist and publish the paid state.
    ///
    /// The callback must atomically write the balance and an order receipt in
    /// the user record. A failure/crash after credit but before the order write
    /// leaves an unpaid order that can safely retry from the durable receipt.
    /// Hold the order write lock across both operations so notify/return/admin
    /// cannot concurrently settle the same order or send duplicate notices.
    #[cfg(test)]
    pub(crate) fn settle_topup(
        &self,
        trade_no: &str,
        evidence: Option<ManualTopUpEvidence>,
        credit_once: impl FnOnce(&TopUpOrder) -> Result<i64>,
    ) -> Result<TopUpSettlement> {
        self.settle_topup_with_cashback(
            trade_no,
            evidence,
            |order| Ok(order.quota),
            |order, _| credit_once(order),
            |_| None,
        )
    }

    pub(crate) fn settle_topup_with_cashback(
        &self,
        trade_no: &str,
        evidence: Option<ManualTopUpEvidence>,
        quota_for: impl FnOnce(&TopUpOrder) -> Result<i64>,
        credit_once: impl FnOnce(&TopUpOrder, i64) -> Result<i64>,
        cashback: impl FnOnce(&TopUpOrder) -> Option<CashbackInstruction>,
    ) -> Result<TopUpSettlement> {
        let mut by_no = self.by_no.write();
        let Some(current) = by_no.get(trade_no) else {
            return Ok(TopUpSettlement::NotPending);
        };
        if !matches!(current.status.as_str(), "pending" | "paid")
            || (current.payment_method == super::MANUAL_TOPUP_METHOD && evidence.is_none())
        {
            return Ok(TopUpSettlement::NotPending);
        }
        if let Some(proposed) = &evidence {
            let expected_cents = (current.money * 100.0).round();
            let evidence_conflicts = current.manual_evidence.as_ref().is_some_and(|previous| {
                previous.reference != proposed.reference
                    || previous.reason != proposed.reason
                    || previous.paid_cents != proposed.paid_cents
            });
            if !expected_cents.is_finite()
                || proposed.paid_cents <= 0
                || expected_cents != proposed.paid_cents as f64
                || current.quota <= 0
                || evidence_conflicts
                || by_no.values().any(|other| {
                    other.trade_no != trade_no
                        && other.payment_method == current.payment_method
                        && other.manual_evidence.as_ref().is_some_and(|previous| {
                            previous.reference.eq_ignore_ascii_case(&proposed.reference)
                        })
                })
            {
                return Ok(TopUpSettlement::EvidenceConflict);
            }
        }
        if current.status == "paid" {
            return Ok(TopUpSettlement::AlreadyPaid);
        }
        let order = by_no
            .get_mut(trade_no)
            .expect("order exists under write lock");
        if order.pending_settlement.is_none() {
            // Persist the validated evidence, credit terms and any referral
            // instruction before touching the wallet. If the final order write
            // fails, the scheduled recovery will have both the intent and proof.
            let mut prepared = order.clone();
            if prepared.manual_evidence.is_none() {
                prepared.manual_evidence = evidence;
            }
            prepared.pending_settlement = Some(TopUpSettlementIntent {
                quota: quota_for(&prepared)?,
                cashback: cashback(&prepared),
            });
            self.store.put(&format!("order:{trade_no}"), &prepared)?;
            *order = prepared;
        }
        let quota = order
            .pending_settlement
            .as_ref()
            .expect("prepared order must have a settlement intent")
            .quota;
        // A pre-upgrade order can already have a receipt calculated by older
        // terms. The authenticated callback still honors that credited amount.
        let credited_quota = credit_once(order, quota)?;
        let paid = self.finish_prepared_topup(order, credited_quota)?;
        Ok(TopUpSettlement::Completed {
            order: Box::new(paid),
            credited_quota,
        })
    }

    fn finish_prepared_topup(
        &self,
        order: &mut TopUpOrder,
        credited_quota: i64,
    ) -> Result<TopUpOrder> {
        let mut paid = order.clone();
        let intent = paid.pending_settlement.take();
        paid.status = "paid".into();
        paid.credited_quota = Some(credited_quota);
        paid.paid_time = Some(chrono::Utc::now().timestamp());
        if credited_quota > 0 {
            paid.pending_cashback = intent.and_then(|prepared| prepared.cashback);
        }
        self.store.put(&format!("order:{}", paid.trade_no), &paid)?;
        *order = paid.clone();
        Ok(paid)
    }

    /// Never initiate a wallet credit from the background. Only finish an order
    /// that already has a positive, exact, durable receipt for its frozen terms.
    fn recover_credited_topup(&self, trade_no: &str, users: &UserStore) -> Result<bool> {
        let mut by_no = self.by_no.write();
        let Some(order) = by_no
            .get_mut(trade_no)
            .filter(|order| order.status == "pending")
        else {
            return Ok(false);
        };
        let Some(intent) = order
            .pending_settlement
            .as_ref()
            .filter(|intent| intent.quota > 0)
        else {
            return Ok(false);
        };
        let quota = intent.quota;
        if users.persisted_topup_receipt(&order.user_id, trade_no)? != Some(quota) {
            return Ok(false);
        }
        self.finish_prepared_topup(order, quota)?;
        Ok(true)
    }

    pub(crate) fn recover_credited_topups(&self, users: &UserStore) -> u64 {
        // The in-memory receipt only narrows candidates. The authoritative
        // persistent receipt is independently read under the order lock.
        let candidates: Vec<_> = self
            .by_no
            .read()
            .values()
            .filter_map(|order| {
                let pending = order.pending_settlement.as_ref()?;
                (order.status == "pending"
                    && pending.quota > 0
                    && users.has_topup_receipt_hint(&order.user_id, &order.trade_no, pending.quota))
                .then(|| order.trade_no.clone())
            })
            .collect();
        candidates.iter().fold(0, |completed, trade_no| {
            match self.recover_credited_topup(trade_no, users) {
                Ok(done) => completed + u64::from(done),
                Err(error) => {
                    tracing::warn!(%error, "Top-up order recovery will be retried");
                    completed
                }
            }
        })
    }

    pub(crate) fn try_cashback(&self, trade_no: &str, users: &UserStore) -> Result<bool> {
        let mut orders = self.by_no.write();
        let Some(order) = orders
            .get_mut(trade_no)
            .filter(|order| order.status == "paid")
        else {
            return Ok(false);
        };
        let Some(instruction) = order.pending_cashback.clone() else {
            return Ok(false);
        };
        anyhow::ensure!(
            instruction.inviter_id != order.user_id,
            "self-referral cashback instruction"
        );
        users.credit_cashback_once(trade_no, instruction)?;
        // Even if clearing the instruction fails after the inviter wallet has
        // committed, another attempt sees the receipt and will not pay twice.
        let mut completed = order.clone();
        completed.pending_cashback = None;
        self.store.put(&format!("order:{trade_no}"), &completed)?;
        *order = completed;
        Ok(true)
    }

    pub(crate) fn retry_cashback(&self, users: &UserStore) -> u64 {
        let pending: Vec<_> = self
            .by_no
            .read()
            .values()
            .filter(|order| order.pending_cashback.is_some() && order.status == "paid")
            .map(|order| order.trade_no.clone())
            .collect();
        pending.iter().fold(0, |completed, trade_no| {
            match self.try_cashback(trade_no, users) {
                Ok(done) => completed + u64::from(done),
                Err(error) => {
                    tracing::warn!(%error, "Referral cashback is queued for retry");
                    completed
                }
            }
        })
    }

    /// Archive affects admin visibility only, never settlement or lookup.
    pub fn archive(&self, trade_no: &str) -> Result<bool> {
        let mut by_no = self.by_no.write();
        let Some(order) = by_no.get_mut(trade_no) else {
            return Ok(false);
        };
        if order.archived_at.is_none() {
            let mut archived = order.clone();
            archived.archived_at = Some(chrono::Utc::now().timestamp());
            self.store.put(&format!("order:{trade_no}"), &archived)?;
            *order = archived;
        }
        Ok(true)
    }

    pub fn list_by_user(&self, user_id: &str) -> Vec<TopUpOrder> {
        let mut list: Vec<TopUpOrder> = self
            .by_no
            .read()
            .values()
            .filter(|o| o.user_id == user_id)
            .cloned()
            .collect();
        list.sort_by_key(|b| std::cmp::Reverse(b.create_time));
        list
    }

    pub fn list_all(&self) -> Vec<TopUpOrder> {
        let mut list: Vec<TopUpOrder> = self.by_no.read().values().cloned().collect();
        list.sort_by_key(|b| std::cmp::Reverse(b.create_time));
        list
    }

    /// 分页 + 关键字/状态筛选（管理端全量订单）。
    ///
    /// 对齐 new-api PageInfo：返回 (items, total)；keyword 匹配 trade_no/user_id/支付方式，
    /// status 精确匹配（pending/paid/expired，空/None = 不过滤）。total 为过滤后总数。
    #[cfg(test)]
    pub fn list_paged(
        &self,
        keyword: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<TopUpOrder>, usize) {
        self.list_paged_matching(keyword, status, page, page_size, |_, matches| matches)
    }

    pub fn list_paged_matching(
        &self,
        keyword: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
        include: impl Fn(&str, bool) -> bool,
    ) -> (Vec<TopUpOrder>, usize) {
        let all = self.list_all();
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        let st = status.unwrap_or("").trim().to_lowercase();
        let filtered: Vec<TopUpOrder> = all
            .into_iter()
            .filter(|o| {
                let keyword_matches = kw.is_empty()
                    || o.trade_no.to_lowercase().contains(&kw)
                    || o.user_id.to_lowercase().contains(&kw)
                    || o.payment_method.to_lowercase().contains(&kw)
                    || o.remark
                        .as_deref()
                        .is_some_and(|note| note.to_lowercase().contains(&kw))
                    || o.manual_evidence.as_ref().is_some_and(|e| {
                        e.reason != "Administrator confirmed receipt"
                            && e.reason.to_lowercase().contains(&kw)
                    });
                if !include(&o.user_id, keyword_matches) {
                    return false;
                }
                if st == "archived" {
                    return o.archived_at.is_some();
                }
                o.archived_at.is_none() && (st.is_empty() || o.status.to_lowercase() == st)
            })
            .collect();
        let total = filtered.len();
        let page = page.max(1);
        let page_size = page_size.max(1);
        let start = page.saturating_sub(1).saturating_mul(page_size);
        let items = if start >= total {
            Vec::new()
        } else {
            let end = (start + page_size).min(total);
            filtered[start..end].to_vec()
        };
        (items, total)
    }

    /// 用户自己的订单分页 + 关键字搜索。
    pub fn list_paged_by_user(
        &self,
        user_id: &str,
        keyword: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<TopUpOrder>, usize) {
        let orders = self.by_no.read();
        let mut all: Vec<_> = orders.values().filter(|o| o.user_id == user_id).collect();
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        if !kw.is_empty() {
            all.retain(|o| {
                o.trade_no.to_lowercase().contains(&kw)
                    || o.payment_method.to_lowercase().contains(&kw)
            });
        }
        // Same-second orders need a stable tie-break between pages. Clone
        // only the requested rows, not the user's full history.
        all.sort_unstable_by(|a, b| {
            b.create_time
                .cmp(&a.create_time)
                .then_with(|| b.trade_no.cmp(&a.trade_no))
        });
        let total = all.len();
        let size = page_size.max(1);
        let start = page.saturating_sub(1).saturating_mul(size);
        let items = all.into_iter().skip(start).take(size).cloned().collect();
        (items, total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store(dir: &TempDir) -> OrderStore {
        OrderStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())))
    }

    fn order(no: &str, user: &str, status: &str, created: i64) -> TopUpOrder {
        TopUpOrder {
            trade_no: no.into(),
            user_id: user.into(),
            amount: 10,
            money: 1.0,
            quota: 100,
            payment_method: "epay".into(),
            status: status.into(),
            create_time: created,
            paid_time: None,
            archived_at: None,
            credited_quota: None,
            manual_evidence: None,
            pending_cashback: None,
            pending_settlement: None,
            remark: None,
        }
    }

    #[test]
    fn insert_get_and_reload_from_disk() {
        let dir = TempDir::new().unwrap();
        {
            let s = store(&dir);
            s.insert(&order("t1", "u1", "pending", 100)).unwrap();
            assert_eq!(s.get("t1").unwrap().status, "pending");
            assert!(s.get("missing").is_none());
        }
        // 新实例从磁盘重建索引，订单不丢
        let s2 = store(&dir);
        let got = s2.get("t1").expect("persisted order must reload");
        assert_eq!(got.user_id, "u1");
        assert_eq!(got.quota, 100);
    }

    #[test]
    fn background_recovers_only_exactly_credited_prepared_orders_after_restart() {
        use crate::user::Role;
        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let (buyer_id, inviter_id) = {
            let users = UserStore::new(Arc::clone(&db));
            let orders = OrderStore::new(Arc::clone(&db));
            let buyer = users
                .create("recover-buyer@test.com", "test-only", Role::User, 50)
                .unwrap();
            let inviter = users
                .create("recover-inviter@test.com", "test-only", Role::User, 0)
                .unwrap();
            users
                .update(&buyer.id, |account| account.inviter_id = inviter.id.clone())
                .unwrap();
            for number in ["complete", "no-receipt", "wrong-quota", "legacy"] {
                orders
                    .insert(&order(number, &buyer.id, "pending", 100))
                    .unwrap();
            }
            assert_eq!(
                users.credit_topup_once(&buyer.id, "legacy", 100).unwrap(),
                100
            );
            for (number, amount) in [
                ("complete", Some(100)),
                ("no-receipt", None),
                ("wrong-quota", Some(99)),
            ] {
                let stopped = orders.settle_topup_with_cashback(
                    number,
                    None,
                    |_| Ok(100),
                    |order, _| {
                        if let Some(amount) = amount {
                            users.credit_topup_once(&order.user_id, number, amount)?;
                        }
                        // Simulate interruption before writing the final order status.
                        anyhow::bail!("test interruption")
                    },
                    |order| users.cashback_instruction(&order.user_id, 100, 200.0),
                );
                assert!(stopped.is_err());
                assert_eq!(orders.get(number).unwrap().status, "pending");
            }
            assert_eq!(users.get_by_id(&buyer.id).unwrap().quota, 349);
            (buyer.id, inviter.id)
        };
        {
            let users = UserStore::new(Arc::clone(&db));
            let orders = OrderStore::new(Arc::clone(&db));
            assert_eq!(orders.recover_credited_topups(&users), 1);
            assert_eq!(orders.recover_credited_topups(&users), 0);
            let paid = orders.get("complete").unwrap();
            assert_eq!(paid.credited_quota, Some(100));
            assert!(paid.pending_settlement.is_none());
            assert!(paid.pending_cashback.is_some());
            assert_eq!(orders.retry_cashback(&users), 1);
            assert_eq!(orders.retry_cashback(&users), 0);
            assert_eq!(users.get_by_id(&buyer_id).unwrap().quota, 349);
            assert_eq!(users.get_by_id(&inviter_id).unwrap().quota, 10);
            for number in ["no-receipt", "wrong-quota", "legacy"] {
                assert_eq!(orders.get(number).unwrap().status, "pending");
            }
        }
        let users = UserStore::new(Arc::clone(&db));
        let orders = OrderStore::new(db);
        assert_eq!(orders.recover_credited_topups(&users), 0);
        assert_eq!(orders.retry_cashback(&users), 0);
        assert_eq!(users.get_by_id(&buyer_id).unwrap().quota, 349);
        assert_eq!(users.get_by_id(&inviter_id).unwrap().quota, 10);
        assert_eq!(orders.get("complete").unwrap().status, "paid");
    }

    #[test]
    fn cashback_survives_secondary_failure_and_restart_without_duplicate_credit() {
        use crate::user::Role;

        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let users = UserStore::new(Arc::clone(&db));
        let inviter = users
            .create("inviter@test.com", "test-only", Role::User, i64::MAX)
            .unwrap();
        let buyer = users
            .create("buyer@test.com", "test-only", Role::User, 50)
            .unwrap();
        let stranger = users
            .create("stranger@test.com", "test-only", Role::User, 0)
            .unwrap();
        users
            .update(&buyer.id, |account| account.inviter_id = inviter.id.clone())
            .unwrap();

        let orders = OrderStore::new(Arc::clone(&db));
        let number = "USR-cashback-replay";
        orders
            .insert(&order(number, &buyer.id, "pending", 100))
            .unwrap();
        assert!(matches!(
            orders
                .settle_topup_with_cashback(
                    number,
                    None,
                    |_| Ok(100),
                    |order, quota| users.credit_topup_once(&order.user_id, number, quota),
                    |order| users.cashback_instruction(&order.user_id, 100, 200.0),
                )
                .unwrap(),
            TopUpSettlement::Completed {
                credited_quota: 100,
                ..
            }
        ));
        // The inviter wallet would overflow; the buyer is still credited and
        // the paid order retains the instruction while history stays empty.
        assert!(orders.try_cashback(number, &users).is_err());
        assert_eq!(users.get_by_id(&buyer.id).unwrap().quota, 150);
        let history =
            |users: &UserStore, id| serde_json::to_value(users.cashback_history(id)).unwrap();
        assert_eq!(history(&users, &inviter.id)["count"], 0);
        drop(orders);
        drop(users);

        let users = UserStore::new(Arc::clone(&db));
        let orders = OrderStore::new(Arc::clone(&db));
        assert_eq!(orders.get(number).unwrap().status, "paid");
        users
            .update(&inviter.id, |account| account.quota = 100)
            .unwrap();
        // Simulate a crash after the payout committed but before the outbox clear.
        let pending = orders.get(number).unwrap().pending_cashback.unwrap();
        users.credit_cashback_once(number, pending).unwrap();
        drop(users);
        drop(orders);

        let orders = OrderStore::new(Arc::clone(&db));
        let users = UserStore::new(db);
        assert_eq!(orders.retry_cashback(&users), 1);
        assert_eq!(orders.retry_cashback(&users), 0);
        assert_eq!(users.get_by_id(&inviter.id).unwrap().quota, 110);
        let data = history(&users, &inviter.id);
        assert_eq!(data["rate_percent"], 5);
        assert_eq!(data["total_quota"], 10);
        assert_eq!(data["count"], 1);
        assert_eq!(data["items"][0]["paid_cents"], 100);
        assert_eq!(data["items"][0]["cashback_quota"], 10);
        assert_eq!(data["items"][0]["invitee"], "b***@***");
        let text = data.to_string();
        assert!(!text.contains(&buyer.id));
        assert!(!text.contains(number));
        assert!(!text.contains(&buyer.email));
        assert_eq!(history(&users, &buyer.id)["count"], 0);
        assert_eq!(history(&users, &stranger.id)["count"], 0);
    }

    #[test]
    fn pre_feature_paid_orders_and_self_referrals_are_never_paid_out() {
        use crate::user::Role;
        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let users = UserStore::new(Arc::clone(&db));
        let orders = OrderStore::new(db);
        let buyer = users
            .create("buyer@test.com", "test-only", Role::User, 50)
            .unwrap();
        users
            .update(&buyer.id, |account| account.inviter_id = buyer.id.clone())
            .unwrap();
        assert!(users.cashback_instruction(&buyer.id, 1000, 200.0).is_none());
        orders
            .insert(&order("already-paid", &buyer.id, "paid", 100))
            .unwrap();
        assert!(matches!(
            orders
                .settle_topup_with_cashback(
                    "already-paid",
                    None,
                    |_| panic!("must not compute a new quote"),
                    |_, _| panic!("must not credit buyer again"),
                    |_| panic!("must not create a new referral obligation"),
                )
                .unwrap(),
            TopUpSettlement::AlreadyPaid
        ));
        assert!(!orders.try_cashback("already-paid", &users).unwrap());
    }

    #[test]
    fn cashback_basis_excludes_undocumented_manual_and_stripe_orders() {
        use crate::payment::cashback::CashbackBasis;
        let mut manual = order("MANUAL-1", "buyer", "pending", 100);
        manual.payment_method = super::super::MANUAL_TOPUP_METHOD.into();
        manual.manual_evidence = Some(ManualTopUpEvidence {
            reference: "internal-order:MANUAL-1".into(),
            reason: "Administrator confirmed receipt".into(),
            paid_cents: 100,
            admin_id: "admin".into(),
        });
        assert_eq!(CashbackBasis::DocumentedManual.paid_cents(&manual), None);
        manual.manual_evidence.as_mut().unwrap().reference = "BANK-reference-1".into();
        assert_eq!(
            CashbackBasis::DocumentedManual.paid_cents(&manual),
            Some(100)
        );
        assert_eq!(CashbackBasis::Epay(100).paid_cents(&manual), None);
        let mut stripe = order("STP-buyer", "buyer", "pending", 100);
        stripe.payment_method = "stripe".into();
        assert_eq!(CashbackBasis::Epay(100).paid_cents(&stripe), None);
        assert_eq!(CashbackBasis::DocumentedManual.paid_cents(&stripe), None);
    }

    #[test]
    fn failed_credit_leaves_pending_and_can_retry() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("t1", "u1", "pending", 100)).unwrap();
        assert!(s
            .settle_topup("t1", None, |_| anyhow::bail!("credit unavailable"))
            .is_err());
        assert_eq!(store(&dir).get("t1").unwrap().status, "pending");
        assert!(s.get("t1").unwrap().paid_time.is_none());
        assert!(matches!(
            s.settle_topup("t1", None, |_| Ok(100)).unwrap(),
            TopUpSettlement::Completed {
                credited_quota: 100,
                ..
            }
        ));
        assert_eq!(store(&dir).get("t1").unwrap().status, "paid");
        assert!(matches!(
            s.settle_topup("t1", None, |_| panic!("must not credit paid order"))
                .unwrap(),
            TopUpSettlement::AlreadyPaid
        ));
    }

    #[test]
    fn retry_after_credit_and_restart_never_credits_twice() {
        use crate::user::{Role, UserStore};

        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let user_id = {
            let users = UserStore::new(Arc::clone(&db));
            let user = users
                .create("topup@test.com", "test-only", Role::User, 50)
                .unwrap();
            let orders = OrderStore::new(Arc::clone(&db));
            orders
                .insert(&order("t1", &user.id, "pending", 100))
                .unwrap();

            // Model a process stopping exactly after durable credit but before
            // writing the paid order record.
            assert_eq!(users.credit_topup_once(&user.id, "t1", 100).unwrap(), 100);
            user.id
        };

        let users = UserStore::new(Arc::clone(&db));
        let orders = OrderStore::new(Arc::clone(&db));
        assert_eq!(orders.get("t1").unwrap().status, "pending");
        assert_eq!(
            orders.inspect_topup("t1", &users).unwrap().1,
            TopUpBookCheck::CreditedPending(100)
        );
        assert_eq!(users.get_by_id(&user_id).unwrap().quota, 150);
        let settlement = orders
            .settle_topup("t1", None, |o| {
                // Simulate a legacy-order policy/rate change across the restart:
                // the durable receipt wins over recomputing the credited amount.
                users.credit_topup_once(&o.user_id, &o.trade_no, 200)
            })
            .unwrap();
        assert!(matches!(
            settlement,
            TopUpSettlement::Completed {
                credited_quota: 100,
                ..
            }
        ));
        assert_eq!(users.get_by_id(&user_id).unwrap().quota, 150);
        let reloaded = OrderStore::new(db);
        assert_eq!(reloaded.get("t1").unwrap().status, "paid");
        assert_eq!(
            reloaded.inspect_topup("t1", &users).unwrap().1,
            TopUpBookCheck::Matched(100)
        );
    }

    #[test]
    fn topup_check_distinguishes_old_orders_wrong_amount_and_missing_owner() {
        use crate::user::Role;

        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let users = UserStore::new(Arc::clone(&db));
        let orders = OrderStore::new(db);
        let owner = users
            .create("owner-check@test.com", "test-only", Role::User, 50)
            .unwrap();
        let other = users
            .create("other-check@test.com", "test-only", Role::User, 75)
            .unwrap();
        let mut old = order("old", &owner.id, "paid", 100);
        old.credited_quota = Some(100);
        orders.insert(&old).unwrap();
        users.credit_topup_once(&other.id, "old", 100).unwrap();
        assert!(orders
            .inspect_topup_for_owner("old", &users, Some(&other.id))
            .is_none());
        assert_eq!(
            orders
                .inspect_topup_for_owner("old", &users, Some(&owner.id))
                .unwrap()
                .1,
            TopUpBookCheck::NotRecorded
        );
        users.credit_topup_once(&owner.id, "old", 99).unwrap();
        assert_eq!(
            orders.inspect_topup("old", &users).unwrap().1,
            TopUpBookCheck::Mismatch(99)
        );
        orders
            .insert(&order("missing-owner", "deleted", "paid", 101))
            .unwrap();
        assert_eq!(
            orders.inspect_topup("missing-owner", &users).unwrap().1,
            TopUpBookCheck::Unavailable
        );
        assert!(orders
            .inspect_topup_for_owner("missing-order", &users, Some(&owner.id))
            .is_none());
        assert_eq!(orders.get("old").unwrap().status, "paid");
        assert_eq!(users.get_by_id(&owner.id).unwrap().quota, 149);
        assert_eq!(users.get_by_id(&other.id).unwrap().quota, 175);
    }

    #[test]
    fn only_one_concurrent_handler_credits_and_completes() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("t1", "u1", "pending", 100)).unwrap();
        s.insert(&order("expired", "u1", "expired", 100)).unwrap();
        let credits = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    s.settle_topup("t1", None, |_| {
                        credits.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        Ok(100)
                    })
                    .unwrap();
                });
            }
        });
        assert_eq!(credits.into_inner(), 1);
        for no in ["expired", "missing"] {
            assert!(matches!(
                s.settle_topup(no, None, |_| panic!("must not credit nonpending order"))
                    .unwrap(),
                TopUpSettlement::NotPending
            ));
        }
    }

    #[test]
    fn archive_preserves_lookup_settlement_and_dedup_across_reload() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        let original = order("t1", "u1", "pending", 100);
        s.insert(&original).unwrap();
        assert!(s.archive("t1").unwrap());
        assert!(s.archive("t1").unwrap());
        assert!(!s.archive("missing").unwrap());
        assert!(s.insert(&original).is_err());
        assert_eq!(s.list_paged(None, None, 1, 10).1, 0);
        assert_eq!(s.list_paged(None, Some("archived"), 1, 10).1, 1);
        let s = store(&dir);
        assert!(s.get("t1").unwrap().archived_at.is_some());
        assert!(matches!(
            s.settle_topup("t1", None, |_| Ok(100)).unwrap(),
            TopUpSettlement::Completed { .. }
        ));
        let paid = store(&dir).get("t1").unwrap();
        assert_eq!(paid.status, "paid");
        assert_eq!(paid.credited_quota, Some(100));
        assert!(paid.archived_at.is_some());
    }

    #[test]
    fn manual_order_can_only_settle_with_exact_admin_confirmation_once() {
        let dir = TempDir::new().unwrap();
        let orders = store(&dir);
        let mut pending = order("MANUAL-fixture", "u1", "pending", 100);
        pending.payment_method = super::super::MANUAL_TOPUP_METHOD.into();
        orders.insert(&pending).unwrap();
        assert!(orders.insert(&pending).is_err());
        assert!(matches!(
            orders
                .settle_topup(&pending.trade_no, None, |_| panic!(
                    "provider cannot credit a manual order"
                ))
                .unwrap(),
            TopUpSettlement::NotPending
        ));
        let mut evidence = ManualTopUpEvidence {
            reference: "internal-order:MANUAL-fixture".into(),
            reason: "Administrator confirmed receipt".into(),
            paid_cents: 100,
            admin_id: "fixture-admin".into(),
        };
        assert!(matches!(
            orders
                .settle_topup(&pending.trade_no, Some(evidence.clone()), |_| Ok(100))
                .unwrap(),
            TopUpSettlement::Completed { .. }
        ));
        assert!(matches!(
            orders
                .settle_topup(&pending.trade_no, Some(evidence.clone()), |_| panic!(
                    "cannot credit twice"
                ))
                .unwrap(),
            TopUpSettlement::AlreadyPaid
        ));
        evidence.paid_cents = 101;
        assert!(matches!(
            orders
                .settle_topup(&pending.trade_no, Some(evidence), |_| panic!(
                    "wrong amount"
                ))
                .unwrap(),
            TopUpSettlement::EvidenceConflict
        ));
    }

    #[test]
    fn manual_evidence_reserves_reference_before_credit_and_survives_retry() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        for id in ["t1", "t2"] {
            s.insert(&order(id, "u1", "pending", 100)).unwrap();
        }
        let evidence = ManualTopUpEvidence {
            reference: "provider123".into(),
            reason: "Provider dashboard reconciled".into(),
            paid_cents: 100,
            admin_id: "admin".into(),
        };
        let mismatch = ManualTopUpEvidence {
            paid_cents: 99,
            ..evidence.clone()
        };
        assert!(matches!(
            s.settle_topup("t1", Some(mismatch), |_| panic!("wrong amount"))
                .unwrap(),
            TopUpSettlement::EvidenceConflict
        ));
        assert!(s
            .settle_topup("t1", Some(evidence.clone()), |_| anyhow::bail!(
                "credit unavailable"
            ))
            .is_err());
        let s = store(&dir);
        assert_eq!(
            s.get("t1").unwrap().manual_evidence.as_ref(),
            Some(&evidence)
        );
        assert!(matches!(
            s.settle_topup("t2", Some(evidence.clone()), |_| panic!("reused evidence"))
                .unwrap(),
            TopUpSettlement::EvidenceConflict
        ));
        assert!(matches!(
            s.settle_topup("t1", Some(evidence), |_| Ok(100)).unwrap(),
            TopUpSettlement::Completed { .. }
        ));
    }

    #[test]
    fn list_paged_filters_and_sorts_desc() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        for (i, (no, user, method)) in [
            ("t1", "u1", "epay"),
            ("t2", "u1", "stripe"),
            ("t3", "u2", "epay"),
            ("t4", "u2", "stripe"),
            ("t5", "u1", "epay"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut o = order(no, user, "pending", (i as i64 + 1) * 10);
            o.payment_method = method.into();
            s.insert(&o).unwrap();
        }

        // 无关键字：按 create_time 倒序
        let (items, total) = s.list_paged(None, None, 1, 10);
        assert_eq!(total, 5);
        let nos: Vec<_> = items.iter().map(|o| o.trade_no.as_str()).collect();
        assert_eq!(nos, ["t5", "t4", "t3", "t2", "t1"]);

        // 关键字按 user_id 过滤（大小写不敏感）
        let (items, total) = s.list_paged(Some("U1"), None, 1, 10);
        assert_eq!(total, 3);
        assert!(items.iter().all(|o| o.user_id == "u1"));

        // 分页：size=2
        let (p1, total) = s.list_paged(None, None, 1, 2);
        assert_eq!((p1.len(), total), (2, 5));
        assert_eq!(p1[0].trade_no, "t5");
        let (p3, _) = s.list_paged(None, None, 3, 2);
        assert_eq!(p3.len(), 1);
        assert_eq!(p3[0].trade_no, "t1");
        let (p4, _) = s.list_paged(None, None, 4, 2);
        assert!(p4.is_empty());
    }

    /// 状态筛选：只返回匹配 status 的订单，且 total 按过滤后计算（不是当前页）。
    #[test]
    fn admin_order_search_combines_notes_and_owner_before_pagination() {
        let dir = TempDir::new().unwrap();
        let store = store(&dir);
        let mut with_note = order("manual-one", "u1", "pending", 100);
        with_note.remark = Some("  Renewal note  ".into());
        store.insert(&with_note).unwrap();
        let mut other_owner = order("manual-two", "u2", "pending", 101);
        other_owner.remark = Some("Renewal note".into());
        store.insert(&other_owner).unwrap();
        let (page, total) = store.list_paged_matching(
            Some("  NOTE "),
            Some("pending"),
            1,
            1,
            |user, keyword_matches| user == "u1" && keyword_matches,
        );
        assert_eq!(total, 1);
        assert_eq!(page[0].trade_no, "manual-one");
        assert_eq!(store.list_paged(Some("RENEWAL NOTE"), None, 1, 10).1, 2);
    }

    #[test]
    fn list_paged_filters_by_status_with_correct_total() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        for (i, (no, status)) in [
            ("t1", "pending"),
            ("t2", "paid"),
            ("t3", "paid"),
            ("t4", "expired"),
            ("t5", "paid"),
            ("t6", "pending"),
        ]
        .into_iter()
        .enumerate()
        {
            s.insert(&order(no, "u1", status, (i as i64 + 1) * 10))
                .unwrap();
        }

        // status=paid：3 条，倒序
        let (items, total) = s.list_paged(None, Some("paid"), 1, 10);
        assert_eq!(total, 3);
        let nos: Vec<_> = items.iter().map(|o| o.trade_no.as_str()).collect();
        assert_eq!(nos, ["t5", "t3", "t2"]);

        // 分页 total 为过滤后总数（不是当前页条数）
        let (p1, total) = s.list_paged(None, Some("paid"), 1, 2);
        assert_eq!((p1.len(), total), (2, 3));
        assert_eq!(p1[0].trade_no, "t5");
        let (p2, total) = s.list_paged(None, Some("paid"), 2, 2);
        assert_eq!((p2.len(), total), (1, 3));
        assert_eq!(p2[0].trade_no, "t2");

        // 大小写不敏感
        let (_, total) = s.list_paged(None, Some("PAID"), 1, 10);
        assert_eq!(total, 3);

        // 空串/None = 不过滤
        let (_, total) = s.list_paged(None, Some(""), 1, 10);
        assert_eq!(total, 6);
        let (_, total) = s.list_paged(None, None, 1, 10);
        assert_eq!(total, 6);

        // 关键字 + 状态组合
        let (items, total) = s.list_paged(Some("u1"), Some("pending"), 1, 10);
        assert_eq!(total, 2);
        assert!(items.iter().all(|o| o.status == "pending"));
    }

    #[test]
    fn customer_order_pages_are_stable_scoped_and_bound_overflow() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("a", "u1", "pending", 10)).unwrap();
        s.insert(&order("b", "u2", "paid", 10)).unwrap();
        s.insert(&order("c", "u1", "paid", 10)).unwrap();
        let list = |page, size| s.list_paged_by_user("u1", None, page, size);
        let (first, total) = list(1, 1);
        let (second, second_total) = list(2, 1);
        assert_eq!((total, second_total), (2, 2));
        assert_eq!(first[0].trade_no, "c");
        assert_eq!(second[0].trade_no, "a");
        assert!(list(usize::MAX, 200).0.is_empty());
    }

    #[test]
    fn list_by_user_returns_only_that_user_desc() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("a", "u1", "pending", 10)).unwrap();
        s.insert(&order("b", "u2", "paid", 30)).unwrap();
        s.insert(&order("c", "u1", "paid", 20)).unwrap();

        let list = s.list_by_user("u1");
        let nos: Vec<_> = list.iter().map(|o| o.trade_no.as_str()).collect();
        assert_eq!(nos, ["c", "a"]);
    }
}
