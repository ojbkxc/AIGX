//! Fixed-price admission for ordinary website chat and Dreamland.
//!
//! A request owns one allocation through every upstream candidate. A response
//! consumes it at most once; all other exits release the same holds.

use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::Arc,
};

use parking_lot::Mutex;

use crate::{
    plan::{subscription::SubscriptionStore, usage_pack},
    user::UserStore,
};

pub(super) const CHAT_TEST_QUOTA_PER_REQUEST: i64 = 2;

// Serialize just the small multi-pool admission step for one user, not the
// network request. The underlying pool stores also serialize every hold against
// other billing paths. Stripes avoid keeping unbounded per-user mutexes.
static ADMISSION_LOCKS: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];

#[derive(Debug)]
pub(super) enum ChatQuotaError {
    Insufficient,
    Storage(anyhow::Error),
}

struct SubscriptionHold {
    subscription_id: String,
    hold_id: String,
    quota: i64,
}

/// The partial allocation owns its cleanup even before admission has succeeded.
struct Holds {
    users: Arc<UserStore>,
    subscriptions: Arc<SubscriptionStore>,
    user_id: String,
    wallet: Option<(u64, i64)>,
    subscriptions_held: Vec<SubscriptionHold>,
}

impl Holds {
    fn settle(mut self) -> Option<i64> {
        let mut confirmed = Some(0_i64);
        for hold in self.subscriptions_held.drain(..) {
            let receipt = self.subscriptions.settle_with_receipt(
                &hold.subscription_id,
                &hold.hold_id,
                hold.quota,
            );
            confirmed = confirmed.zip(receipt).map(|(a, b)| a.saturating_add(b));
        }
        if let Some((token, quota)) = self.wallet.take() {
            let receipt = self
                .users
                .settle_quota_with_receipt(&self.user_id, token, quota);
            confirmed = confirmed.zip(receipt).map(|(a, b)| a.saturating_add(b));
        }
        confirmed
    }
}

impl Drop for Holds {
    fn drop(&mut self) {
        for hold in self.subscriptions_held.drain(..) {
            self.subscriptions
                .release(&hold.subscription_id, &hold.hold_id);
        }
        if let Some((token, _)) = self.wallet.take() {
            self.users.release_quota(&self.user_id, token);
        }
    }
}

/// Shared across candidate attempts and response-body ownership, never
/// duplicated into another allocation. Dropping the last owner without a
/// terminal billable result releases automatically.
pub(super) struct ChatQuota {
    holds: Mutex<Option<Holds>>,
}

impl ChatQuota {
    pub(super) fn reserve(
        users: Arc<UserStore>,
        subscriptions: Arc<SubscriptionStore>,
        user_id: &str,
        exempt: bool,
        request_id: Option<&str>,
    ) -> Result<Option<Arc<Self>>, ChatQuotaError> {
        if exempt {
            return Ok(None);
        }
        let mut hash = DefaultHasher::new();
        user_id.hash(&mut hash);
        let stripe = hash.finish() as usize % ADMISSION_LOCKS.len();
        let _admission = ADMISSION_LOCKS[stripe].lock();
        if users.get_by_id(user_id).is_none() {
            return Err(ChatQuotaError::Insufficient);
        }
        let mut holds = Holds {
            users,
            subscriptions,
            user_id: user_id.to_owned(),
            wallet: None,
            subscriptions_held: Vec::new(),
        };
        let mut remaining = CHAT_TEST_QUOTA_PER_REQUEST;
        let now = chrono::Utc::now().timestamp();
        let active = holds.subscriptions.find_active(user_id, now);
        let count_billing = holds.subscriptions.has_active_count_billing(user_id, now);
        if !count_billing {
            for sub in &active {
                // Web chat charges a fixed 2-quota admission fee, not a model
                // token price, so pack multipliers do not rescale it. Pick the
                // earliest pack that covers the full fee; never split packs.
                if usage_pack::ratio(sub).is_none() {
                    continue;
                }
                let quota = remaining;
                if quota <= 0 {
                    continue;
                }
                let covers =
                    |total: i64, used: i64| total > 0 && total.saturating_sub(used.max(0)) >= quota;
                let mut id = if covers(sub.amount_total, sub.amount_used) {
                    holds
                        .subscriptions
                        .try_reserve_traced(&sub.id, quota, request_id)
                        .map_err(ChatQuotaError::Storage)?
                } else {
                    None
                };
                if id.is_none() {
                    if let Some(fresh) = holds.subscriptions.get(&sub.id) {
                        if covers(fresh.amount_total, fresh.amount_used) {
                            id = holds
                                .subscriptions
                                .try_reserve_traced(&sub.id, quota, request_id)
                                .map_err(ChatQuotaError::Storage)?;
                        }
                    }
                }
                if let Some(hold_id) = id {
                    holds.subscriptions_held.push(SubscriptionHold {
                        subscription_id: sub.id.clone(),
                        hold_id,
                        quota,
                    });
                    remaining -= quota;
                    break;
                }
            }
        }
        if remaining > 0 {
            for sub in active.iter().filter(|sub| usage_pack::ratio(sub).is_none()) {
                if remaining == 0 {
                    break;
                }
                let available = |total: i64, used: i64| {
                    if total > 0 {
                        total.saturating_sub(used.max(0)).clamp(0, remaining)
                    } else {
                        remaining
                    }
                };
                let mut quota = available(sub.amount_total, sub.amount_used);
                if quota == 0 {
                    continue;
                }
                let mut id = holds
                    .subscriptions
                    .try_reserve_traced(&sub.id, quota, request_id)
                    .map_err(ChatQuotaError::Storage)?;
                if id.is_none() {
                    // A concurrent API-key request may have taken some, but not all,
                    // of this pool. Preserve subscription priority instead of
                    // skipping the affordable remainder on a stale read.
                    if let Some(fresh) = holds.subscriptions.get(&sub.id) {
                        let partial = available(fresh.amount_total, fresh.amount_used);
                        if partial > 0 && partial < quota {
                            quota = partial;
                            id = holds
                                .subscriptions
                                .try_reserve_traced(&sub.id, quota, request_id)
                                .map_err(ChatQuotaError::Storage)?;
                        }
                    }
                }
                if let Some(hold_id) = id {
                    holds.subscriptions_held.push(SubscriptionHold {
                        subscription_id: sub.id.clone(),
                        hold_id,
                        quota,
                    });
                    remaining -= quota;
                }
            }
        }
        if remaining > 0 {
            // The website already allowed the wallet to fund any remainder.
            // This does not change data-plane API-key overflow policy.
            let token = holds
                .users
                .reserve_quota(user_id, remaining)
                .ok_or(ChatQuotaError::Insufficient)?;
            holds.wallet = Some((token, remaining));
        }
        Ok(Some(Arc::new(Self {
            holds: Mutex::new(Some(holds)),
        })))
    }

    /// An exact confirmed charge only if every ledger side reports a receipt.
    /// An absent/duplicate billable terminal result never supplies a charge.
    pub(super) fn finish(&self, billable: bool) -> Option<i64> {
        // Release the mutex before touching either store. Only one caller
        // takes the allocation; a non-billable outcome releases it on drop.
        let holds = self.holds.lock().take();
        if billable {
            holds?.settle()
        } else {
            drop(holds);
            Some(0)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{plan::subscription::UserSubscription, storage::FileStore, user::Role};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Barrier,
    };

    fn stores(tmp: &tempfile::TempDir) -> (Arc<UserStore>, Arc<SubscriptionStore>) {
        let kv = Arc::new(FileStore::new(tmp.path().to_owned()));
        (
            Arc::new(UserStore::new(kv.clone())),
            Arc::new(SubscriptionStore::new(kv)),
        )
    }

    fn subscription(subs: &SubscriptionStore, user_id: &str, capacity: i64) {
        let now = chrono::Utc::now().timestamp();
        let sub: UserSubscription = serde_json::from_value(serde_json::json!({
            "id": "test-plan",
            "user_id": user_id,
            "plan_id": "plan",
            "amount_total": capacity,
            "start_time": now - 5,
            "end_time": now + 600,
            "created_at": now - 5
        }))
        .unwrap();
        subs.create(sub).unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    fn timed_subscription(
        subs: &SubscriptionStore,
        user_id: &str,
        id: &str,
        plan_id: &str,
        capacity: i64,
        now: i64,
        end_offset: i64,
        billing_mode: &str,
    ) {
        let sub: UserSubscription = serde_json::from_value(serde_json::json!({
            "id": id,
            "user_id": user_id,
            "plan_id": plan_id,
            "amount_total": capacity,
            "start_time": now - 5,
            "end_time": now + end_offset,
            "created_at": now - 5,
            "billing_mode": billing_mode
        }))
        .unwrap();
        subs.create(sub).unwrap();
    }

    #[test]
    fn website_chat_deducts_two_quota_from_one_pack_without_multiplier_or_wallet() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("pack-chat@example.com", "password", Role::User, 2)
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        // The earliest pack cannot cover the fixed two-quota fee; skip it whole.
        timed_subscription(
            &subscriptions,
            &user.id,
            "pro-early-short",
            "test-pro-usage",
            1,
            now,
            100,
            "",
        );
        timed_subscription(
            &subscriptions,
            &user.id,
            "plus-later",
            "test-plus-usage",
            2,
            now,
            200,
            "",
        );
        let quota = ChatQuota::reserve(users.clone(), subscriptions.clone(), &user.id, false, None)
            .unwrap()
            .unwrap();
        assert_eq!(quota.finish(true), Some(CHAT_TEST_QUOTA_PER_REQUEST));
        assert_eq!(subscriptions.get("pro-early-short").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("plus-later").unwrap().amount_used, 2);
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 2);

        let pro_user = users
            .create("pro-pack-chat@example.com", "password", Role::User, 0)
            .unwrap();
        timed_subscription(
            &subscriptions,
            &pro_user.id,
            "pro-pack",
            "test-pro-usage",
            2,
            now,
            100,
            "",
        );
        let quota = ChatQuota::reserve(
            users.clone(),
            subscriptions.clone(),
            &pro_user.id,
            false,
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(quota.finish(true), Some(2));
        assert_eq!(subscriptions.get("pro-pack").unwrap().amount_used, 2);
    }

    #[test]
    fn website_chat_never_splits_insufficient_packs_and_falls_back_to_wallet() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("split-pack-chat@example.com", "password", Role::User, 2)
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        timed_subscription(
            &subscriptions,
            &user.id,
            "pro-one",
            "test-pro-usage",
            1,
            now,
            100,
            "",
        );
        timed_subscription(
            &subscriptions,
            &user.id,
            "plus-one",
            "test-plus-usage",
            1,
            now,
            200,
            "",
        );
        let quota = ChatQuota::reserve(users.clone(), subscriptions.clone(), &user.id, false, None)
            .unwrap()
            .unwrap();
        assert_eq!(quota.finish(true), Some(2));
        assert_eq!(subscriptions.get("pro-one").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("plus-one").unwrap().amount_used, 0);
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 0);
    }

    #[test]
    fn active_old_count_card_keeps_user_level_count_priority_over_packs() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("count-priority@example.com", "password", Role::User, 1)
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        // The pack expires earlier, but an active count-mode subscription makes
        // the fixed fee use the legacy count path and leave the pack untouched.
        timed_subscription(
            &subscriptions,
            &user.id,
            "plus-early",
            "test-plus-usage",
            5,
            now,
            100,
            "",
        );
        timed_subscription(
            &subscriptions,
            &user.id,
            "legacy-count",
            "legacy-monthly",
            1,
            now,
            200,
            "count",
        );
        let quota = ChatQuota::reserve(users.clone(), subscriptions.clone(), &user.id, false, None)
            .unwrap()
            .unwrap();
        assert_eq!(quota.finish(true), Some(2));
        assert_eq!(subscriptions.get("plus-early").unwrap().amount_used, 0);
        assert_eq!(subscriptions.get("legacy-count").unwrap().amount_used, 1);
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 0);
    }

    /// All callers must finish admission before the winner can release or spend:
    /// exactly one two-quota request can reach the upstream boundary.
    fn race_low_balance(wallet: i64, use_plan: bool) {
        const REQUESTS: usize = 12;
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("website-chat@example.com", "password", Role::User, wallet)
            .unwrap();
        if use_plan {
            subscription(&subscriptions, &user.id, 1);
        }
        let begin = Arc::new(Barrier::new(REQUESTS));
        let admitted = Arc::new(Barrier::new(REQUESTS));
        let upstream_calls = Arc::new(AtomicUsize::new(0));
        let jobs: Vec<_> = (0..REQUESTS)
            .map(|_| {
                let begin = begin.clone();
                let admitted = admitted.clone();
                let upstream_calls = upstream_calls.clone();
                let users = users.clone();
                let subscriptions = subscriptions.clone();
                let user_id = user.id.clone();
                std::thread::spawn(move || {
                    begin.wait();
                    let result = ChatQuota::reserve(users, subscriptions, &user_id, false, None);
                    if matches!(&result, Ok(Some(_))) {
                        upstream_calls.fetch_add(1, Ordering::SeqCst);
                    }
                    admitted.wait();
                    match result {
                        Ok(Some(quota)) => {
                            // The candidate/stream can clone ownership without obtaining
                            // another hold or settling this one for a second time.
                            let other = quota.clone();
                            assert_eq!(quota.finish(true), Some(CHAT_TEST_QUOTA_PER_REQUEST));
                            assert_eq!(other.finish(true), None);
                            drop(quota);
                            drop(other);
                        }
                        Err(ChatQuotaError::Insufficient) => {}
                        _ => panic!("unexpected admission result"),
                    }
                })
            })
            .collect();
        for job in jobs {
            job.join().unwrap();
        }
        assert_eq!(upstream_calls.load(Ordering::SeqCst), 1);
        let final_user = users.get_by_id(&user.id).unwrap();
        assert_eq!(final_user.used_quota, wallet);
        assert_eq!(final_user.reserved_total(), 0);
        if use_plan {
            assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 1);
        }
    }

    #[test]
    fn partial_ledger_evidence_does_not_claim_the_fixed_face_value() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("mixed-receipt@example.com", "password", Role::User, 1)
            .unwrap();
        subscription(&subscriptions, &user.id, 1);
        let quota = ChatQuota::reserve(users.clone(), subscriptions.clone(), &user.id, false, None)
            .unwrap()
            .unwrap();
        {
            let holds = quota.holds.lock();
            let sub = &holds.as_ref().unwrap().subscriptions_held[0];
            // Simulate no durable receipt available for this allocation.
            subscriptions.release(&sub.subscription_id, &sub.hold_id);
        }
        assert_eq!(quota.finish(true), None);
        assert_eq!(users.get_by_id(&user.id).unwrap().used_quota, 1);
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 0);
        assert_eq!(quota.finish(true), None);
        assert_eq!(users.get_by_id(&user.id).unwrap().used_quota, 1);
    }

    #[test]
    fn concurrent_two_quota_wallet_allows_one_upstream_call() {
        race_low_balance(2, false);
    }

    #[test]
    fn concurrent_split_funding_allows_one_subscription_first_call() {
        race_low_balance(1, true);
    }

    #[test]
    fn rejection_unwinds_partial_subscription_and_dropped_owner_restores_both_pools() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let no_wallet = users
            .create("poor-chat@example.com", "password", Role::User, 0)
            .unwrap();
        subscription(&subscriptions, &no_wallet.id, 1);
        assert!(matches!(
            ChatQuota::reserve(
                users.clone(),
                subscriptions.clone(),
                &no_wallet.id,
                false,
                None
            ),
            Err(ChatQuotaError::Insufficient)
        ));
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 0);

        // This fault-free direct credit models a subsequent wallet top-up.
        users
            .credit_topup_once(&no_wallet.id, "test-topup", 1)
            .unwrap();
        let request_id = format!("req-{}", uuid::Uuid::new_v4());
        let hold = ChatQuota::reserve(
            users.clone(),
            subscriptions.clone(),
            &no_wallet.id,
            false,
            Some(&request_id),
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            subscriptions.subscription_hold_evidence(&request_id),
            crate::plan::subscription::SubscriptionHoldEvidence::RecordedPending
        );
        let response = hold.clone();
        drop(hold);
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 1);
        assert_eq!(users.get_by_id(&no_wallet.id).unwrap().remaining(), 0);
        drop(response);
        assert_eq!(
            subscriptions.subscription_hold_evidence(&request_id),
            crate::plan::subscription::SubscriptionHoldEvidence::Unknown
        );
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 0);
        let user = users.get_by_id(&no_wallet.id).unwrap();
        assert_eq!(user.used_quota, 0);
        assert_eq!(user.remaining(), 1);
    }

    #[test]
    fn unlimited_subscription_covers_price_and_nonbillable_finish_cannot_charge_on_retry() {
        let tmp = tempfile::tempdir().unwrap();
        let (users, subscriptions) = stores(&tmp);
        let user = users
            .create("unlimited-chat@example.com", "password", Role::User, 2)
            .unwrap();
        subscription(&subscriptions, &user.id, 0);
        let quota = ChatQuota::reserve(users.clone(), subscriptions.clone(), &user.id, false, None)
            .unwrap()
            .unwrap();
        assert_eq!(users.get_by_id(&user.id).unwrap().remaining(), 2);
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 2);
        assert_eq!(quota.finish(false), Some(0));
        assert_eq!(quota.finish(true), None);
        assert_eq!(subscriptions.get("test-plan").unwrap().amount_used, 0);
        assert_eq!(users.get_by_id(&user.id).unwrap().used_quota, 0);

        assert!(
            ChatQuota::reserve(users, subscriptions, &user.id, true, None)
                .unwrap()
                .is_none()
        );
    }
}
