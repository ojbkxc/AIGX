//! 订阅系统 — 时长订阅与独立配额池（对齐 new-api model/subscription.go）。
//!
//! 与「按量套餐发 key」（plan 模板 → 独立 key）并存：订阅是绑定到用户的
//! 时长权益（SubscriptionPlan 快照），拥有独立配额池（amount_total /
//! amount_used），到期自动失效，可选周期重置与用户分组升降级。
//!
//! KV 布局：`usersub:{id}` — 用户订阅实例。
//! 计费接入：`api::openai` 的 reserve/settle/charge 路径优先扣订阅池，
//! 池不足时按 `allow_wallet_overflow` 决定是否回退用户钱包。

use anyhow::Result;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::storage::FileStore;
use crate::user::UserStore;

use super::{MembershipTier, Plan};

fn default_status() -> String {
    "active".into()
}

fn default_source() -> String {
    "balance".into()
}

fn default_true() -> bool {
    true
}

/// A rejected new entitlement is not evidence that a purchase was made.
/// Keep recovery/insufficient-data situations distinguishable from a policy
/// rejection so automated renewal can defer without mutating the consent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlanAdmissionBlocked {
    InUse,
    Unsettled,
    Unavailable,
}

impl std::fmt::Display for PlanAdmissionBlocked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InUse => "同一套餐仍有未到期且可用的额度，请在用尽或到期后再购买",
            Self::Unsettled => "同一套餐仍有待结算的请求，暂时不能确认额度已用尽",
            Self::Unavailable => "暂时无法核实订阅额度，请稍后重试",
        })
    }
}

impl std::error::Error for PlanAdmissionBlocked {}

/// 用户订阅实例（对齐 new-api UserSubscription）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserSubscription {
    /// 唯一 ID（uuid）
    pub id: String,
    pub user_id: String,
    pub plan_id: String,
    /// 订阅总配额（0 = 不限）
    #[serde(default)]
    pub amount_total: i64,
    /// 已消耗配额
    #[serde(default)]
    pub amount_used: i64,
    /// Immutable enrollment snapshot, supplied by the purchased or bound plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_tier: Option<MembershipTier>,
    pub start_time: i64,
    /// 到期时间（unix 秒）；status=active 且 end_time <= now 视为已过期
    pub end_time: i64,
    /// active / expired / cancelled
    #[serde(default = "default_status")]
    pub status: String,
    /// balance（余额购买）/ admin（管理员绑定）
    #[serde(default = "default_source")]
    pub source: String,
    /// 最近一次配额重置时间（0 = 从未重置）
    #[serde(default)]
    pub last_reset_time: i64,
    /// 下次配额重置时间（0 = 不重置）
    #[serde(default)]
    pub next_reset_time: i64,
    /// 购买后升级到的用户分组（快照自 plan；空 = 不变）
    #[serde(default)]
    pub upgrade_group: String,
    /// 购买前的用户分组（升级回退依据）
    #[serde(default)]
    pub prev_user_group: String,
    /// Manual-group revision captured when provisioning this usage pack began.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pack_group_revision: Option<u64>,
    /// 到期后回退到的分组（快照自 plan；空 = 回退 prev_user_group）
    #[serde(default)]
    pub downgrade_group: String,
    /// 订阅池耗尽后是否允许回退用户钱包（快照自 plan）
    #[serde(default = "default_true")]
    pub allow_wallet_overflow: bool,
    /// 计费模式快照（count=每次固定扣额度 / 空或 token=按 token 量）
    #[serde(default)]
    pub billing_mode: String,
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

impl UserSubscription {
    /// A paid period is half-open: neither future nor expired quota is usable.
    pub fn is_active_at(&self, now: i64) -> bool {
        self.status == "active" && self.start_time <= now && now < self.end_time
    }

    /// 订阅是否按次计费
    pub fn is_count_billing(&self) -> bool {
        self.billing_mode == "count"
    }

    pub(crate) fn usage_pack_tier(&self) -> Option<MembershipTier> {
        super::usage_pack::ratio(self)?;
        super::usage_pack::tier(&self.plan_id)
    }

    /// 订阅池是否仍有可用额度（P1-2 余额预检豁免判据）。
    ///
    /// `amount_total == 0` = 不限量订阅（计费路径把全部消费交给它）；
    /// 否则按「已用 < 总量」判定。活跃性由调用方用 [`is_active_at`] 先行过滤。
    pub fn has_available_pool(&self) -> bool {
        self.amount_total == 0 || self.amount_used < self.amount_total
    }
}

/// Effective membership follows usable subscription quota, not a mutable
/// account group or product name. Pending holds already reduce availability.
/// Usage packs carry no catalog membership label, so their exact bound plan
/// identity supplies the tier while they remain usable.
pub(crate) fn effective_membership(subscriptions: &[UserSubscription], now: i64) -> MembershipTier {
    subscriptions
        .iter()
        .filter(|sub| sub.is_active_at(now) && sub.has_available_pool())
        .filter_map(|sub| sub.membership_tier.or_else(|| sub.usage_pack_tier()))
        .max()
        .unwrap_or_default()
}

/// 计算订阅到期时间（对齐 new-api calcPlanEndTime）。
///
/// year/month 走日历进位，day/hour/custom 走固定秒数。
pub fn calc_plan_end(start: i64, plan: &Plan) -> Result<i64> {
    if super::usage_pack::plan_ratio(plan).is_some() {
        return start
            .checked_add(30 * 86_400)
            .ok_or_else(|| anyhow::anyhow!("usage pack duration overflow"));
    }
    let unit = plan.duration_unit.as_str();
    if plan.duration_value <= 0 && unit != "custom" {
        anyhow::bail!("duration_value must be > 0");
    }
    let base = chrono::DateTime::from_timestamp(start, 0)
        .ok_or_else(|| anyhow::anyhow!("invalid start timestamp"))?;
    let months = plan.duration_value.max(0) as u32;
    let end = match unit {
        "year" => base
            .checked_add_months(chrono::Months::new(months.saturating_mul(12)))
            .ok_or_else(|| anyhow::anyhow!("year overflow"))?,
        "month" => base
            .checked_add_months(chrono::Months::new(months))
            .ok_or_else(|| anyhow::anyhow!("month overflow"))?,
        "day" => base
            .checked_add_signed(chrono::Duration::days(plan.duration_value))
            .ok_or_else(|| anyhow::anyhow!("day overflow"))?,
        "hour" => base
            .checked_add_signed(chrono::Duration::hours(plan.duration_value))
            .ok_or_else(|| anyhow::anyhow!("hour overflow"))?,
        "custom" => {
            if plan.custom_seconds <= 0 {
                anyhow::bail!("custom_seconds must be > 0");
            }
            base.checked_add_signed(chrono::Duration::seconds(plan.custom_seconds))
                .ok_or_else(|| anyhow::anyhow!("custom duration overflow"))?
        }
        other => anyhow::bail!("invalid duration_unit: {other}"),
    };
    Ok(end.timestamp())
}

/// 计算下次配额重置时间（对齐 new-api calcNextResetTime）。
///
/// 周期对齐本地时区自然日/周一/月初。返回 0 = 不重置
/// （never / 周期超出订阅期）。直接在 naive 日期域推算，避免
/// TimeZone trait 引入。
pub fn calc_next_reset(base_ts: i64, plan: &Plan, end_ts: i64) -> i64 {
    use chrono::{Datelike, TimeZone};
    let period = plan.quota_reset_period.as_str();
    if period == "never" {
        return 0;
    }
    let base = match chrono::DateTime::from_timestamp(base_ts, 0) {
        Some(t) => t,
        None => return 0,
    };
    let local_date = base.with_timezone(&chrono::Local).date_naive();
    // naive 日期域推算目标自然日，再经 Local 00:00 转回时间戳
    let target_date = match period {
        "daily" => local_date.checked_add_days(chrono::Days::new(1)),
        "weekly" => {
            // 对齐下周一 00:00（weekday 从周一开始计数；周日=7 天）
            let days_until = (7 - base.weekday().num_days_from_monday()) as u64;
            local_date.checked_add_days(chrono::Days::new(days_until))
        }
        "monthly" => chrono::NaiveDate::from_ymd_opt(local_date.year(), local_date.month(), 1)
            .and_then(|d| d.checked_add_months(chrono::Months::new(1))),
        "custom" => {
            if plan.quota_reset_custom_seconds <= 0 {
                return 0;
            }
            return match chrono::DateTime::from_timestamp(
                base_ts + plan.quota_reset_custom_seconds,
                0,
            ) {
                Some(t) => {
                    let n_ts = t.timestamp();
                    if end_ts > 0 && n_ts > end_ts {
                        0
                    } else {
                        n_ts
                    }
                }
                None => 0,
            };
        }
        _ => None,
    };
    match target_date.and_then(|d| {
        chrono::Local
            .from_local_datetime(&d.and_hms_opt(0, 0, 0).unwrap())
            .single()
    }) {
        Some(n) => {
            let n_ts = n.timestamp();
            // 周期点超出订阅期 → 不重置
            if end_ts > 0 && n_ts > end_ts {
                0
            } else {
                n_ts
            }
        }
        None => 0,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SubscriptionHold {
    id: String,
    amount: i64,
    /// A reservation may finish after the next quota cycle has started.
    cycle: i64,
    created_at: i64,
    /// Server-generated gateway request ID only; legacy holds have no link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

/// Bound evidence retention and per-record write growth. It is not a ledger.
const MAX_COMMITTED_SUBSCRIPTION_DEBITS: usize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CommittedSubscriptionDebit {
    request_id: String,
    applied_quota: i64,
}

/// A missing hold is not evidence of settlement, release, or delivery.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SubscriptionHoldEvidence {
    RecordedPending,
    /// At least one allocation committed, not a request-wide verdict.
    RecordedCommittedAllocation,
    Unknown,
}

/// Matches only our first-party request IDs, not client or upstream IDs.
pub(crate) fn valid_hold_request_id(request_id: &str) -> bool {
    let Some(suffix) = request_id.strip_prefix("req-") else {
        return false;
    };
    if suffix.len() != 36 {
        return false;
    }
    uuid::Uuid::parse_str(suffix)
        .is_ok_and(|id| id.get_version_num() == 4 && id.hyphenated().to_string() == suffix)
}

/// Billing-only metadata lives in the same stored record, not in the public subscription DTO.
#[derive(Serialize, Deserialize)]
struct StoredSubscription {
    #[serde(flatten)]
    subscription: UserSubscription,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_holds: Vec<SubscriptionHold>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recent_committed_debits: Vec<CommittedSubscriptionDebit>,
}

/// A snapshot of recorded pending holds only. It does not establish which
/// requests ran or were charged, and is not an instruction to reconcile them.
#[derive(Default, Serialize)]
pub(crate) struct PendingSubscriptionHoldSummary {
    index_complete: bool,
    pending_count: usize,
    pending_quota: u64,
    oldest_age_seconds: Option<i64>,
    unknown_age_count: usize,
}

#[derive(Default)]
struct SubscriptionIndex {
    load_complete: bool,
    by_id: HashMap<String, UserSubscription>,
    by_user: HashMap<String, HashSet<String>>,
    holds: HashMap<String, Vec<SubscriptionHold>>,
    committed_debits: HashMap<String, Vec<CommittedSubscriptionDebit>>,
}

impl SubscriptionIndex {
    fn insert(&mut self, sub: UserSubscription) {
        let id = sub.id.clone();
        let user = sub.user_id.clone();
        if let Some(previous) = self.by_id.insert(id.clone(), sub) {
            if previous.user_id == user {
                return;
            }
            if let Some(ids) = self.by_user.get_mut(&previous.user_id) {
                ids.remove(&id);
                if ids.is_empty() {
                    self.by_user.remove(&previous.user_id);
                }
            }
        }
        self.by_user.entry(user).or_default().insert(id);
    }

    fn publish_snapshot(&mut self, sub: UserSubscription, holds: Vec<SubscriptionHold>) {
        if holds.is_empty() {
            self.holds.remove(&sub.id);
        } else {
            self.holds.insert(sub.id.clone(), holds);
        }
        self.insert(sub);
    }

    fn committed_debits(&self, id: &str) -> &[CommittedSubscriptionDebit] {
        self.committed_debits
            .get(id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn for_user(&self, user_id: &str) -> impl Iterator<Item = &UserSubscription> + '_ {
        self.by_user
            .get(user_id)
            .into_iter()
            .flatten()
            .filter_map(|id| self.by_id.get(id))
    }
}

/// 用户订阅存储。
///
/// key 格式：`usersub:{id}`。内存 HashMap 索引 + FileStore 持久化，
/// 扣减/预留/结算均在写锁内完成读-改-写（与 UserStore 原子口径一致）。
pub struct SubscriptionStore {
    store: Arc<FileStore>,
    index: RwLock<SubscriptionIndex>,
}

impl SubscriptionStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            index: RwLock::new(SubscriptionIndex::default()),
        };
        if let Err(error) = s.load_index(true) {
            tracing::error!(%error, "Could not fully load the subscription index");
        }
        s
    }

    pub fn load(&self) -> Result<()> {
        self.load_index(false)
    }

    fn load_index(&self, cold_start: bool) -> Result<()> {
        let mut index = self.index.write();
        index.load_complete = false;
        let keys = self.store.list("usersub:")?;
        let mut loaded = SubscriptionIndex::default();
        for key in &keys {
            match self.store.get::<StoredSubscription>(key) {
                Ok(Some(mut record)) => {
                    let excess = record
                        .recent_committed_debits
                        .len()
                        .saturating_sub(MAX_COMMITTED_SUBSCRIPTION_DEBITS);
                    drop(record.recent_committed_debits.drain(..excess));
                    if !record.recent_committed_debits.is_empty() {
                        loaded.committed_debits.insert(
                            record.subscription.id.clone(),
                            record.recent_committed_debits,
                        );
                    }
                    if !record.pending_holds.is_empty() {
                        loaded
                            .holds
                            .insert(record.subscription.id.clone(), record.pending_holds);
                    }
                    loaded.insert(record.subscription);
                }
                Ok(None) => {}
                Err(error) => {
                    // Cold-start compatibility: keep the successfully loaded
                    // prefix as before. A reload must not discard live state.
                    if cold_start {
                        *index = loaded;
                    }
                    return Err(error);
                }
            }
        }
        if cold_start && !loaded.holds.is_empty() {
            let unresolved: usize = loaded.holds.values().map(Vec::len).sum();
            tracing::warn!(
                unresolved,
                "Recovered subscription holds from storage; retained pending usage reconciliation"
            );
        }
        loaded.load_complete = true;
        *index = loaded;
        Ok(())
    }

    /// Aggregate only the stored hold index, without reading usage logs or
    /// changing quota. A cold-start partial read must not look like zero holds.
    pub(crate) fn pending_hold_summary(&self, now: i64) -> PendingSubscriptionHoldSummary {
        let index = self.index.read();
        let mut result = PendingSubscriptionHoldSummary {
            index_complete: index.load_complete,
            ..Default::default()
        };
        for hold in index.holds.values().flatten() {
            result.pending_count = result.pending_count.saturating_add(1);
            result.pending_quota = result
                .pending_quota
                .saturating_add(hold.amount.max(0) as u64);
            if hold.created_at > 0 && hold.created_at <= now {
                let age = now.saturating_sub(hold.created_at);
                result.oldest_age_seconds = Some(result.oldest_age_seconds.unwrap_or(0).max(age));
            } else {
                result.unknown_age_count = result.unknown_age_count.saturating_add(1);
            }
        }
        result
    }

    fn persist(
        &self,
        sub: &UserSubscription,
        holds: &[SubscriptionHold],
        committed_debits: &[CommittedSubscriptionDebit],
    ) -> Result<()> {
        self.store.put(
            &format!("usersub:{}", sub.id),
            &StoredSubscription {
                subscription: sub.clone(),
                pending_holds: holds.to_vec(),
                recent_committed_debits: committed_debits.to_vec(),
            },
        )
    }

    fn commit_snapshot(
        &self,
        index: &mut SubscriptionIndex,
        sub: UserSubscription,
        holds: Vec<SubscriptionHold>,
    ) -> Result<()> {
        self.persist(&sub, &holds, index.committed_debits(&sub.id))?;
        index.publish_snapshot(sub, holds);
        Ok(())
    }

    /// 插入新订阅（id 由调用方生成）
    pub fn create(&self, sub: UserSubscription) -> Result<UserSubscription> {
        let mut index = self.index.write();
        let holds = index.holds.get(&sub.id).cloned().unwrap_or_default();
        self.commit_snapshot(&mut index, sub.clone(), holds)?;
        Ok(sub)
    }

    pub(crate) fn get_or_create_purchase(&self, sub: UserSubscription) -> Result<UserSubscription> {
        let mut index = self.index.write();
        if let Some(existing) = index.by_id.get(&sub.id) {
            return Ok(existing.clone());
        }
        self.commit_snapshot(&mut index, sub.clone(), Vec::new())?;
        Ok(sub)
    }

    pub fn get(&self, id: &str) -> Option<UserSubscription> {
        self.index.read().by_id.get(id).cloned()
    }

    /// 用户的全部订阅（含过期/取消，按 end_time 倒序）
    pub fn list_by_user(&self, user_id: &str) -> Vec<UserSubscription> {
        let mut subs: Vec<UserSubscription> =
            self.index.read().for_user(user_id).cloned().collect();
        subs.sort_by(|a, b| b.end_time.cmp(&a.end_time).then(b.id.cmp(&a.id)));
        subs
    }

    pub(crate) fn activate_usage_pack_group(
        &self,
        users: &UserStore,
        grant: &UserSubscription,
        now: i64,
    ) -> Result<()> {
        if let Some(revision) = grant.pack_group_revision.filter(|_| {
            grant.usage_pack_tier().is_some()
                && grant.is_active_at(now)
                && !grant.upgrade_group.trim().is_empty()
        }) {
            self.sync_usage_pack_group(users, &grant.user_id, Some(revision), now)?;
        }
        Ok(())
    }

    pub(crate) fn sync_usage_pack_group(
        &self,
        users: &UserStore,
        user_id: &str,
        grant_revision: Option<u64>,
        now: i64,
    ) -> Result<String> {
        let current_group = users.get_by_id(user_id).map(|user| user.group);
        let (usage_target, legacy_target) = {
            let index = self.index.read();
            anyhow::ensure!(index.load_complete, "subscription index is incomplete");
            let usage_target = index
                .for_user(user_id)
                .filter(|sub| sub.is_active_at(now) && !sub.upgrade_group.trim().is_empty())
                .filter_map(|sub| sub.usage_pack_tier().map(|tier| (tier, sub)))
                .max_by(|(a_tier, a), (b_tier, b)| {
                    (a_tier, a.start_time, a.created_at, &a.id).cmp(&(
                        b_tier,
                        b.start_time,
                        b.created_at,
                        &b.id,
                    ))
                })
                .map(|(_, sub)| (sub.id.clone(), sub.upgrade_group.trim().to_string()));
            if usage_target.is_some() || grant_revision.is_some() {
                (usage_target, None)
            } else {
                // No usage pack remains: an active legacy upgrade subscription
                // still determines the group; otherwise ownership is released
                // to the group remembered at activation.
                let mut legacy: Vec<_> = index
                    .for_user(user_id)
                    .filter(|sub| {
                        sub.is_active_at(now)
                            && sub.usage_pack_tier().is_none()
                            && !sub.upgrade_group.trim().is_empty()
                    })
                    .map(|sub| {
                        (
                            sub.end_time,
                            sub.start_time,
                            sub.id.clone(),
                            sub.upgrade_group.trim().to_string(),
                        )
                    })
                    .collect();
                let legacy_target = if let Some(current_group) = current_group {
                    if let Some(found) = legacy.iter().find(|row| row.3 == current_group) {
                        Some(found.3.clone())
                    } else {
                        legacy.sort_by(|a, b| (b.0, b.1, &b.2).cmp(&(a.0, a.1, &a.2)));
                        legacy.first().map(|row| row.3.clone())
                    }
                } else {
                    None
                };
                (None, legacy_target)
            }
        };
        if let Some((subscription_id, group)) = usage_target {
            users.sync_usage_pack_group(
                user_id,
                grant_revision,
                Some((subscription_id.as_str(), group.as_str())),
            )
        } else if grant_revision.is_some() {
            users.sync_usage_pack_group(user_id, grant_revision, None)
        } else {
            users.release_usage_pack_group(user_id, legacy_target.as_deref())
        }
    }

    /// Read usage and its current-cycle reservations from the same index snapshot.
    /// An incomplete index must not present unknown reservations as zero.
    pub(crate) fn list_with_reserved_quota(
        &self,
        user_id: &str,
    ) -> (Vec<UserSubscription>, HashMap<String, i64>) {
        let index = self.index.read();
        let mut subscriptions: Vec<_> = index.for_user(user_id).cloned().collect();
        let reserved = if index.load_complete {
            subscriptions
                .iter()
                .map(|sub| {
                    let amount = index
                        .holds
                        .get(&sub.id)
                        .into_iter()
                        .flatten()
                        .filter(|hold| hold.cycle == sub.last_reset_time)
                        .fold(0i64, |sum, hold| sum.saturating_add(hold.amount.max(0)))
                        .min(sub.amount_used.max(0));
                    (sub.id.clone(), amount)
                })
                .collect()
        } else {
            HashMap::new()
        };
        drop(index);
        subscriptions.sort_by(|a, b| b.end_time.cmp(&a.end_time).then(b.id.cmp(&a.id)));
        (subscriptions, reserved)
    }

    /// Checks only a fresh grant, under the caller's per-account admission
    /// lock. Replays must recover their original receipt instead. Existing
    /// overlaps are never cancelled or modified by this read.
    pub(crate) fn ensure_new_plan_admissible(
        &self,
        user_id: &str,
        plan: &Plan,
        now: i64,
    ) -> Result<()> {
        if !plan.block_same_plan_overlap {
            return Ok(());
        }
        if plan.id.is_empty() || plan.validate_overlap_policy().is_err() {
            return Err(PlanAdmissionBlocked::Unavailable.into());
        }
        let index = self.index.read();
        if !index.load_complete {
            return Err(PlanAdmissionBlocked::Unavailable.into());
        }
        let mut in_use = false;
        let mut unsettled = false;
        for sub in index.for_user(user_id).filter(|sub| sub.plan_id == plan.id) {
            if sub.status == "cancelled" || sub.status == "expired" || sub.end_time <= now {
                continue;
            }
            if sub.status != "active"
                || sub.start_time >= sub.end_time
                || sub.amount_total < 0
                || sub.amount_used < 0
                || (sub.amount_total > 0 && sub.amount_used > sub.amount_total)
            {
                return Err(PlanAdmissionBlocked::Unavailable.into());
            }
            // Future entitlements, unlimited pools, and a historical reset or
            // count plan with the same ID cannot prove final token depletion.
            if sub.start_time > now
                || sub.amount_total == 0
                || sub.amount_used < sub.amount_total
                || sub.next_reset_time != 0
                || !matches!(sub.billing_mode.as_str(), "" | "token")
            {
                in_use = true;
            } else if index
                .holds
                .get(&sub.id)
                .is_some_and(|holds| !holds.is_empty())
            {
                unsettled = true;
            }
        }
        // Stable decisions even when several overlapping historical rows have
        // identical end times and the backing hash index has no defined order.
        if in_use {
            return Err(PlanAdmissionBlocked::InUse.into());
        }
        if unsettled {
            return Err(PlanAdmissionBlocked::Unsettled.into());
        }
        Ok(())
    }

    /// 用户的活跃订阅（动态判断过期，end_time 升序——优先消耗快到期的）
    pub fn find_active(&self, user_id: &str, now: i64) -> Vec<UserSubscription> {
        let mut subs: Vec<UserSubscription> = self
            .index
            .read()
            .for_user(user_id)
            .filter(|s| s.is_active_at(now))
            .cloned()
            .collect();
        subs.sort_by(|a, b| {
            (a.end_time, a.start_time, &a.id).cmp(&(b.end_time, b.start_time, &b.id))
        });
        subs
    }

    pub(crate) fn active_user_ids(&self, now: i64, ends_by: Option<i64>) -> HashSet<String> {
        self.index
            .read()
            .by_id
            .values()
            .filter(|s| s.is_active_at(now) && ends_by.is_none_or(|end| s.end_time <= end))
            .map(|s| s.user_id.clone())
            .collect()
    }

    pub(crate) fn has_active_count_billing(&self, user_id: &str, now: i64) -> bool {
        self.index
            .read()
            .for_user(user_id)
            .any(|s| s.is_active_at(now) && s.is_count_billing())
    }

    pub(crate) fn has_active_available_pool(&self, user_id: &str, now: i64) -> bool {
        self.index
            .read()
            .for_user(user_id)
            .any(|s| s.is_active_at(now) && s.has_available_pool())
    }

    /// 是否任一活跃订阅禁止钱包兜底（对齐 new-api
    /// UserActiveSubscriptionsAllowWalletOverflow：一条 false 即整体禁止）。
    /// 无活跃订阅时返回 true（钱包本来就是唯一支付方式）。
    pub fn wallet_overflow_allowed(&self, user_id: &str, now: i64) -> bool {
        !self
            .index
            .read()
            .for_user(user_id)
            .any(|s| s.is_active_at(now) && !s.allow_wallet_overflow)
    }

    /// 用户对某套餐的购买总数（不限状态，对齐 new-api CountUserSubscriptionsByPlan）
    pub fn count_by_plan(&self, user_id: &str, plan_id: &str) -> i64 {
        self.index
            .read()
            .for_user(user_id)
            .filter(|s| s.plan_id == plan_id)
            .count() as i64
    }

    /// Debit completed usage directly (legacy non-reservation path).
    #[cfg(test)]
    pub fn try_charge(&self, id: &str, amount: i64) -> bool {
        self.try_charge_with_receipt(id, amount) != super::DirectChargeOutcome::Rejected
    }

    pub(crate) fn try_charge_with_receipt(
        &self,
        id: &str,
        amount: i64,
    ) -> super::DirectChargeOutcome {
        if amount <= 0 {
            return super::DirectChargeOutcome::Confirmed;
        }
        self.charge_or_hold(id, amount, None)
            .unwrap_or(super::DirectChargeOutcome::Rejected)
    }

    /// The returned ID identifies this request's hold, not another equal-sized hold.
    #[cfg(test)]
    pub fn try_reserve(&self, id: &str, amount: i64) -> Result<Option<String>> {
        self.try_reserve_traced(id, amount, None)
    }

    /// Persist the optional trace in the same write as the hold and debit.
    pub(crate) fn try_reserve_traced(
        &self,
        id: &str,
        amount: i64,
        request_id: Option<&str>,
    ) -> Result<Option<String>> {
        if amount <= 0 {
            return Ok(None);
        }
        let hold_id = uuid::Uuid::new_v4().to_string();
        let trace = request_id.filter(|trace| valid_hold_request_id(trace));
        Ok(
            (self.charge_or_hold(id, amount, Some((hold_id.clone(), trace)))?
                != super::DirectChargeOutcome::Rejected)
                .then_some(hold_id),
        )
    }

    pub(crate) fn subscription_hold_evidence(&self, request_id: &str) -> SubscriptionHoldEvidence {
        if !valid_hold_request_id(request_id) {
            return SubscriptionHoldEvidence::Unknown;
        }
        // A single lock makes pending precedence and terminal evidence an
        // observation of the same snapshot. Never read request success logs.
        let index = self.index.read();
        if index
            .holds
            .values()
            .flatten()
            .any(|hold| hold.request_id.as_deref() == Some(request_id))
        {
            SubscriptionHoldEvidence::RecordedPending
        } else if index.load_complete
            && index
                .committed_debits
                .values()
                .flatten()
                .any(|receipt| receipt.applied_quota > 0 && receipt.request_id == request_id)
        {
            SubscriptionHoldEvidence::RecordedCommittedAllocation
        } else {
            SubscriptionHoldEvidence::Unknown
        }
    }

    fn charge_or_hold(
        &self,
        id: &str,
        amount: i64,
        hold_id: Option<(String, Option<&str>)>,
    ) -> Result<super::DirectChargeOutcome> {
        self.charge_or_hold_with_clock(id, amount, hold_id, || chrono::Utc::now().timestamp())
    }

    fn charge_or_hold_with_clock(
        &self,
        id: &str,
        amount: i64,
        hold_id: Option<(String, Option<&str>)>,
        clock: impl FnOnce() -> i64,
    ) -> Result<super::DirectChargeOutcome> {
        use super::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        let mut index = self.index.write();
        // A write queued before expiry may only acquire the lock afterwards.
        let now = clock();
        let Some(mut sub) = index.by_id.get(id).cloned() else {
            return Ok(Rejected);
        };
        if !sub.is_active_at(now) {
            return Ok(Rejected);
        }
        let Some(used) = sub.amount_used.max(0).checked_add(amount) else {
            return Ok(Rejected);
        };
        if sub.amount_total > 0 && used > sub.amount_total {
            return Ok(Rejected);
        }
        let mut holds = index.holds.get(id).cloned().unwrap_or_default();
        let is_hold = hold_id.is_some();
        if let Some((hold_id, request_id)) = hold_id {
            holds.push(SubscriptionHold {
                id: hold_id,
                amount,
                cycle: sub.last_reset_time,
                created_at: now,
                request_id: request_id.map(str::to_owned),
            });
        }
        sub.amount_used = used;
        sub.updated_at = now;
        if is_hold {
            // A persistence failure is not insufficient quota. Never fall
            // back to wallet based on a storage error during reservation.
            self.commit_snapshot(&mut index, sub, holds)?;
            Ok(Confirmed)
        } else {
            // Preserve the legacy direct-charge outcome; this older path has
            // already served the request and cannot signal an admission error.
            let outcome = match self.persist(&sub, &holds, index.committed_debits(id)) {
                Ok(()) => Confirmed,
                Err(error) => {
                    tracing::error!(subscription_id = id, %error, "Subscription direct debit was not persisted");
                    Unconfirmed
                }
            };
            index.insert(sub);
            Ok(outcome)
        }
    }

    /// Settle only the matching hold, at most once, without altering wallet policy.
    #[cfg(test)]
    pub fn settle(&self, id: &str, hold_id: &str, actual: i64) {
        let _ = self.settle_with_receipt(id, hold_id, actual);
    }

    /// The applied quota from this exact durable terminal write. No result
    /// means that this call has no evidence of a committed allocation.
    pub(crate) fn settle_with_receipt(&self, id: &str, hold_id: &str, actual: i64) -> Option<i64> {
        self.finish_hold(id, hold_id, actual.max(0))
    }

    /// Cancel only this request's hold. A duplicate or stale ID is a no-op.
    pub fn release(&self, id: &str, hold_id: &str) {
        let _ = self.finish_hold(id, hold_id, 0);
    }

    fn finish_hold(&self, id: &str, hold_id: &str, actual: i64) -> Option<i64> {
        match self.finish_hold_with(id, hold_id, actual, |sub, holds, receipts| {
            self.persist(sub, holds, receipts)
        }) {
            Ok(applied) => applied,
            Err(error) => {
                // The operation remains visibly pending in this process.
                tracing::error!(
                    subscription_id = id,
                    reservation_id = hold_id,
                    %error,
                    "Subscription hold remains pending after terminal write failed"
                );
                None
            }
        }
    }

    fn finish_hold_with(
        &self,
        id: &str,
        hold_id: &str,
        actual: i64,
        save: impl FnOnce(
            &UserSubscription,
            &[SubscriptionHold],
            &[CommittedSubscriptionDebit],
        ) -> Result<()>,
    ) -> Result<Option<i64>> {
        let mut index = self.index.write();
        let Some(mut sub) = index.by_id.get(id).cloned() else {
            return Ok(None);
        };
        let mut holds = index.holds.get(id).cloned().unwrap_or_default();
        let Some(position) = holds.iter().position(|hold| hold.id == hold_id) else {
            return Ok(None);
        };
        let hold = holds.remove(position);
        let release = if hold.cycle == sub.last_reset_time {
            hold.amount.max(0).min(sub.amount_used.max(0))
        } else {
            // The old cycle was already cleared. Do not subtract any of the
            // new cycle's usage; keep the existing actual-charge timing.
            0
        };
        let used_without_hold = sub.amount_used.max(0).saturating_sub(release);
        sub.amount_used = used_without_hold.saturating_add(actual);
        if sub.amount_total > 0 {
            sub.amount_used = sub.amount_used.min(sub.amount_total);
        }
        sub.updated_at = chrono::Utc::now().timestamp();

        // The persisted positive increment, not the usage estimate or requested
        // actual, is evidence. The difference can be zero after cap/reset.
        let applied_quota = sub.amount_used.saturating_sub(used_without_hold);
        let request_id = hold
            .request_id
            .filter(|trace| applied_quota > 0 && valid_hold_request_id(trace));

        // Single usersub KV write: either publish the post-settlement amount,
        // hold removal and receipt together, or leave the live state unchanged.
        if let Some(request_id) = request_id {
            let mut recent = index.committed_debits(id).to_vec();
            recent.push(CommittedSubscriptionDebit {
                request_id,
                applied_quota,
            });
            let excess = recent
                .len()
                .saturating_sub(MAX_COMMITTED_SUBSCRIPTION_DEBITS);
            drop(recent.drain(..excess));
            save(&sub, &holds, &recent)?;
            index.committed_debits.insert(id.to_owned(), recent);
        } else {
            save(&sub, &holds, index.committed_debits(id))?;
        }
        index.publish_snapshot(sub, holds);
        Ok(Some(applied_quota))
    }

    /// Persist expiry before publishing it; an old expiry snapshot must not overwrite a debit.
    pub fn expire_due(&self, now: i64) -> Vec<UserSubscription> {
        let mut index = self.index.write();
        let due: Vec<_> = index
            .by_id
            .values()
            .filter(|sub| sub.status == "active" && sub.end_time > 0 && sub.end_time <= now)
            .cloned()
            .collect();
        let mut expired = Vec::new();
        for mut sub in due {
            sub.status = "expired".into();
            sub.updated_at = now;
            let holds = index.holds.get(&sub.id).cloned().unwrap_or_default();
            match self.commit_snapshot(&mut index, sub.clone(), holds) {
                Ok(()) => expired.push(sub),
                Err(error) => tracing::error!(
                    subscription_id = %sub.id, %error, "Subscription expiry was not persisted"
                ),
            }
        }
        expired
    }

    /// 扫描到期的周期重置：active 且 next_reset_time 落在 now 及以前。
    /// 实际的重置执行（查 plan 算新周期点）由调用方完成——本方法只给候选。
    pub fn list_reset_due(&self, now: i64) -> Vec<UserSubscription> {
        self.index
            .read()
            .by_id
            .values()
            .filter(|s| {
                s.status == "active"
                    && s.next_reset_time > 0
                    && s.next_reset_time <= now
                    && s.end_time > now
            })
            .cloned()
            .collect()
    }

    /// Publish a control-plane update only after storage accepts it, while
    /// holding the same write lock as reserve/settle. Readers never see an
    /// uncommitted reset/cancel, and the persisted snapshot cannot overtake a
    /// concurrent charge. These mutations must not change index keys.
    fn update_control_state(
        &self,
        id: &str,
        change: impl FnOnce(&mut UserSubscription),
        save: impl FnOnce(
            &UserSubscription,
            &[SubscriptionHold],
            &[CommittedSubscriptionDebit],
        ) -> Result<()>,
    ) -> Result<UserSubscription> {
        let mut index = self.index.write();
        let current = index
            .by_id
            .get(id)
            .ok_or_else(|| anyhow::anyhow!("subscription not found"))?;
        let mut next = current.clone();
        change(&mut next);
        debug_assert_eq!(next.id, current.id);
        debug_assert_eq!(next.user_id, current.user_id);
        let holds = index.holds.get(id).map(Vec::as_slice).unwrap_or_default();
        save(&next, holds, index.committed_debits(id))?;
        index.insert(next.clone());
        Ok(next)
    }

    /// 执行周期重置：清空已用配额并写入新的重置周期锚点。
    pub fn apply_reset(&self, id: &str, last_reset: i64, next_reset: i64) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        self.update_control_state(
            id,
            |sub| {
                if last_reset <= sub.last_reset_time {
                    return;
                }
                sub.amount_used = 0;
                sub.last_reset_time = last_reset;
                sub.next_reset_time = next_reset;
                sub.updated_at = now;
            },
            |sub, holds, receipts| self.persist(sub, holds, receipts),
        )?;
        Ok(())
    }

    /// 取消订阅（管理员操作）：status=cancelled，end_time 截断到 now。
    pub fn cancel(&self, id: &str, now: i64) -> Result<UserSubscription> {
        self.update_control_state(
            id,
            |sub| {
                sub.status = "cancelled".into();
                sub.end_time = now;
                sub.updated_at = now;
            },
            |sub, holds, receipts| self.persist(sub, holds, receipts),
        )
    }
}

/// 用量包到期/取消后切换到仍有效的最高档分组，全部结束后恢复覆盖前的组。
/// 其他套餐继续按原有的 downgrade_group / prev_user_group 规则回退。
/// 返回实际写入的分组名（空 = 无变更）。
pub fn downgrade_user_group(
    user_store: &UserStore,
    sub_store: &SubscriptionStore,
    sub: &UserSubscription,
    now: i64,
) -> Result<String> {
    let usage_pack = sub.usage_pack_tier().is_some();
    // Packs provisioned before group ownership/revision tracking carry no
    // revision and never claimed ownership. Keep their historical downgrade
    // rules instead of leaving their group stuck after expiry/cancellation.
    let legacy_pack = usage_pack
        && sub.pack_group_revision.is_none()
        && user_store
            .get_by_id(&sub.user_id)
            .is_some_and(|user| !user.owns_usage_pack_group());
    if usage_pack && !legacy_pack {
        return sub_store.sync_usage_pack_group(user_store, &sub.user_id, None, now);
    }
    let downgrade = sub.downgrade_group.trim().to_string();
    let upgrade = sub.upgrade_group.trim().to_string();
    if downgrade.is_empty() && upgrade.is_empty() {
        return Ok(String::new());
    }
    // 其他活跃升级订阅存在 → 保持现分组
    let has_other_active_upgrade = sub_store
        .find_active(&sub.user_id, now)
        .iter()
        .any(|s| s.id != sub.id && !s.upgrade_group.trim().is_empty());
    if has_other_active_upgrade {
        return Ok(String::new());
    }
    let current = match user_store.get_by_id(&sub.user_id) {
        Some(u) if !u.owns_usage_pack_group() && !(legacy_pack && u.has_current_manual_group()) => {
            u.group.clone()
        }
        _ => return Ok(String::new()),
    };
    let target = if !downgrade.is_empty() {
        downgrade
    } else {
        // 无显式回退目标：仅当订阅确实升级过分组才回退（当前分组必须仍是升级分组）
        if upgrade.is_empty() || current != upgrade {
            return Ok(String::new());
        }
        sub.prev_user_group.trim().to_string()
    };
    if target.is_empty() || target == current {
        return Ok(String::new());
    }
    let mut changed = false;
    user_store.update(&sub.user_id, |u| {
        if !u.owns_usage_pack_group()
            && u.group == current
            && !(legacy_pack && u.has_current_manual_group())
        {
            u.group.clone_from(&target);
            changed = true;
        }
    })?;
    Ok(if changed { target } else { String::new() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Datelike;
    use tempfile::TempDir;

    fn sub_store() -> SubscriptionStore {
        SubscriptionStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    /// P1-2：余额预检的订阅豁免判据——不限量订阅恒有额度；定量订阅按
    /// 已用 < 总量；用尽后不再豁免（反向对照）。
    #[test]
    fn subscription_pool_availability_predicate() {
        let mut sub = UserSubscription {
            id: "s1".into(),
            user_id: "u1".into(),
            plan_id: "p1".into(),
            amount_total: 0,
            amount_used: 0,
            membership_tier: None,
            start_time: 0,
            end_time: 0,
            status: "active".into(),
            source: "balance".into(),
            last_reset_time: 0,
            next_reset_time: 0,
            upgrade_group: String::new(),
            prev_user_group: String::new(),
            pack_group_revision: None,
            downgrade_group: String::new(),
            allow_wallet_overflow: true,
            billing_mode: String::new(),
            created_at: 0,
            updated_at: 0,
        };
        // 不限量订阅：恒有可用池
        assert!(sub.has_available_pool());
        // 定量订阅：未用尽 = 有；用尽 = 无
        sub.amount_total = 100;
        sub.amount_used = 99;
        assert!(sub.has_available_pool());
        sub.amount_used = 100;
        assert!(!sub.has_available_pool());
        sub.amount_used = 120;
        assert!(!sub.has_available_pool());
    }

    fn user_store() -> UserStore {
        UserStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn membership_prefers_usable_tier_and_falls_back_on_depletion_and_expiry() {
        let store = sub_store();
        let mut plus = active_sub(&store, 20, 100);
        let now = plus.start_time;
        assert_eq!(
            effective_membership(&store.list_by_user(&plus.user_id), now),
            MembershipTier::Default
        );
        let legacy = serde_json::to_value(&plus).unwrap();
        assert!(legacy.get("membership_tier").is_none());
        let decoded: UserSubscription = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.membership_tier, None);
        plus.membership_tier = Some(MembershipTier::Plus);
        store.create(plus.clone()).unwrap();
        let mut pro = plus.clone();
        pro.id = "member-pro".into();
        pro.end_time = now + 50;
        pro.membership_tier = Some(MembershipTier::Pro);
        store.create(pro.clone()).unwrap();

        let tier = |t| effective_membership(&store.list_by_user(&plus.user_id), t);
        assert_eq!(tier(now), MembershipTier::Pro);
        assert_eq!(
            effective_membership(&store.list_by_user("unrelated"), now),
            MembershipTier::Default
        );
        assert_eq!(tier(pro.end_time), MembershipTier::Plus);
        let hold = store.try_reserve(&pro.id, 20).unwrap().unwrap();
        assert_eq!(tier(now), MembershipTier::Plus);
        store.release(&pro.id, &hold);
        assert_eq!(tier(now), MembershipTier::Pro);
        assert!(store.try_charge(&pro.id, 20));
        assert_eq!(tier(now), MembershipTier::Plus);
        assert_eq!(tier(plus.end_time), MembershipTier::Default);
    }

    fn plan(unit: &str, value: i64, custom: i64) -> Plan {
        Plan {
            id: "p1".into(),
            name: "月度会员".into(),
            price: 9.9,
            quota: 0,
            duration_days: 0,
            group: "vip".into(),
            allowed_models: None,
            description: String::new(),
            enabled: true,
            issued_count: 0,
            created_at: 0,
            updated_at: 0,
            plan_type: "subscription".into(),
            duration_unit: unit.into(),
            duration_value: value,
            custom_seconds: custom,
            total_amount: 1000,
            membership_tier: None,
            quota_reset_period: "never".into(),
            quota_reset_custom_seconds: 0,
            allow_balance_pay: true,
            allow_wallet_overflow: true,
            max_purchase_per_user: 0,
            block_same_plan_overlap: false,
            upgrade_group: String::new(),
            downgrade_group: String::new(),
            sort_order: 0,
            billing_mode: String::new(),
        }
    }

    fn active_sub(store: &SubscriptionStore, total: i64, end_offset: i64) -> UserSubscription {
        let now = chrono::Utc::now().timestamp();
        store
            .create(UserSubscription {
                id: uuid::Uuid::new_v4().to_string(),
                user_id: "u1".into(),
                plan_id: "p1".into(),
                amount_total: total,
                amount_used: 0,
                membership_tier: None,
                start_time: now,
                end_time: now + end_offset,
                status: "active".into(),
                source: "balance".into(),
                last_reset_time: 0,
                next_reset_time: 0,
                upgrade_group: String::new(),
                prev_user_group: String::new(),
                pack_group_revision: None,
                downgrade_group: String::new(),
                allow_wallet_overflow: true,
                billing_mode: String::new(),
                created_at: now,
                updated_at: now,
            })
            .unwrap()
    }

    #[test]
    fn quota_view_keeps_same_and_different_plan_purchases_independent() {
        let store = sub_store();
        let first = active_sub(&store, 100, 3600);
        let mut same_plan = first.clone();
        same_plan.id = "same-plan-same-end".into();
        store.create(same_plan.clone()).unwrap();
        let mut other_plan = first.clone();
        other_plan.id = "other-plan-other-end".into();
        other_plan.plan_id = "p2".into();
        other_plan.end_time += 86_400;
        store.create(other_plan.clone()).unwrap();
        let mut other_user = first.clone();
        other_user.id = "other-user".into();
        other_user.user_id = "u2".into();
        store.create(other_user.clone()).unwrap();

        assert!(store.try_charge(&first.id, 10));
        let hold = store.try_reserve(&first.id, 20).unwrap().unwrap();
        let _ = store.try_reserve(&other_user.id, 40).unwrap().unwrap();
        let (rows, reserved) = store.list_with_reserved_quota("u1");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].id, other_plan.id);
        assert_eq!(
            rows.iter()
                .find(|row| row.id == first.id)
                .unwrap()
                .amount_used,
            30
        );
        assert_eq!(reserved.get(&first.id), Some(&20));
        assert_eq!(reserved.get(&same_plan.id), Some(&0));
        assert_eq!(reserved.get(&other_plan.id), Some(&0));
        assert!(!reserved.contains_key(&other_user.id));

        store.settle(&first.id, &hold, 12);
        let (rows, reserved) = store.list_with_reserved_quota("u1");
        assert_eq!(
            rows.iter()
                .find(|row| row.id == first.id)
                .unwrap()
                .amount_used,
            22
        );
        assert_eq!(reserved.get(&first.id), Some(&0));
    }

    #[test]
    fn quota_view_omits_holds_from_a_previous_cycle_or_incomplete_index() {
        let store = sub_store();
        let sub = active_sub(&store, 100, 3600);
        let _ = store.try_reserve(&sub.id, 40).unwrap().unwrap();
        store.apply_reset(&sub.id, 1, 0).unwrap();
        let _ = store.try_reserve(&sub.id, 10).unwrap().unwrap();
        let (rows, reserved) = store.list_with_reserved_quota("u1");
        assert_eq!(rows[0].amount_used, 10);
        assert_eq!(reserved.get(&sub.id), Some(&10));
        store.index.write().load_complete = false;
        let (rows, reserved) = store.list_with_reserved_quota("u1");
        assert_eq!(rows.len(), 1);
        assert!(reserved.is_empty());
    }

    #[test]
    fn admission_only_after_every_matching_entitlement_expires_or_settles() {
        use PlanAdmissionBlocked::{InUse, Unavailable, Unsettled};
        let store = sub_store();
        let mut guarded = plan("day", 30, 0);
        guarded.block_same_plan_overlap = true;
        let mut legacy = guarded.clone();
        legacy.block_same_plan_overlap = false;
        let first = active_sub(&store, 100, 3600);
        let now = first.start_time;
        let admit = |uid: &str, plan: &Plan, at| {
            store
                .ensure_new_plan_admissible(uid, plan, at)
                .map_err(|error| *error.downcast_ref::<PlanAdmissionBlocked>().unwrap())
        };
        assert_eq!(admit("u1", &guarded, now), Err(InUse));
        assert_eq!(admit("u1", &legacy, now), Ok(()));
        assert_eq!(admit("u2", &guarded, now), Ok(()));
        let mut other = guarded.clone();
        other.id = "pro".into();
        assert_eq!(admit("u1", &other, now), Ok(()));

        // Historical same-ID ties and different expiries must all be evaluated.
        let mut same = first.clone();
        same.id = "same-expiry".into();
        store.create(same.clone()).unwrap();
        let mut later = first.clone();
        later.id = "later-expiry".into();
        later.end_time += 86_400;
        store.create(later.clone()).unwrap();
        assert!(store.try_charge(&first.id, 100));
        let hold = store.try_reserve(&same.id, 100).unwrap().unwrap();
        assert_eq!(admit("u1", &guarded, now), Err(InUse));
        assert_eq!(admit("u1", &guarded, first.end_time), Err(InUse));
        assert_eq!(admit("u1", &guarded, later.end_time), Ok(()));
        assert!(store.try_charge(&later.id, 100));
        assert_eq!(admit("u1", &guarded, now), Err(Unsettled));
        store.release(&same.id, &hold);
        assert_eq!(admit("u1", &guarded, now), Err(InUse));
        let hold = store.try_reserve(&same.id, 100).unwrap().unwrap();
        store.settle(&same.id, &hold, 100);
        assert_eq!(admit("u1", &guarded, now), Ok(()));

        store.index.write().load_complete = false;
        assert_eq!(admit("u1", &guarded, now), Err(Unavailable));
        assert_eq!(admit("u1", &legacy, now), Ok(()));
    }

    #[test]
    fn admission_does_not_treat_future_or_resettable_quota_as_spent() {
        let store = sub_store();
        let mut guarded = plan("day", 30, 0);
        guarded.block_same_plan_overlap = true;
        let mut prev = active_sub(&store, 100, 3600);
        let now = prev.start_time;
        prev.amount_used = prev.amount_total;
        prev.start_time += 60;
        store.create(prev.clone()).unwrap();
        assert!(store
            .ensure_new_plan_admissible("u1", &guarded, now)
            .is_err());
        prev.start_time = now;
        prev.next_reset_time = now + 60;
        store.create(prev.clone()).unwrap();
        assert!(store
            .ensure_new_plan_admissible("u1", &guarded, now)
            .is_err());
        store.cancel(&prev.id, now).unwrap();
        assert!(store
            .ensure_new_plan_admissible("u1", &guarded, now)
            .is_ok());
    }

    #[test]
    fn calc_plan_end_units() {
        let start = chrono::DateTime::from_timestamp(1_700_000_000, 0)
            .unwrap()
            .timestamp();
        // 1 天
        assert_eq!(
            calc_plan_end(start, &plan("day", 1, 0)).unwrap(),
            start + 86_400
        );
        // 2 小时
        assert_eq!(
            calc_plan_end(start, &plan("hour", 2, 0)).unwrap(),
            start + 7_200
        );
        // custom 90 秒
        assert_eq!(
            calc_plan_end(start, &plan("custom", 0, 90)).unwrap(),
            start + 90
        );
        // 1 年 = 日历进位
        let end = calc_plan_end(start, &plan("year", 1, 0)).unwrap();
        let (y1, y2) = (
            chrono::DateTime::from_timestamp(start, 0)
                .unwrap()
                .date_naive()
                .year(),
            chrono::DateTime::from_timestamp(end, 0)
                .unwrap()
                .date_naive()
                .year(),
        );
        assert_eq!(y2, y1 + 1);
        // 1 月
        let end = calc_plan_end(start, &plan("month", 1, 0)).unwrap();
        assert!(end > start && end <= start + 32 * 86_400);
        // 非法输入
        assert!(calc_plan_end(start, &plan("month", 0, 0)).is_err());
        assert!(calc_plan_end(start, &plan("custom", 0, 0)).is_err());
        assert!(calc_plan_end(start, &plan("week", 1, 0)).is_err());
    }

    #[test]
    fn calc_next_reset_periods() {
        let start = chrono::DateTime::from_timestamp(1_700_000_000, 0)
            .unwrap()
            .timestamp();
        // never → 0
        assert_eq!(calc_next_reset(start, &plan("month", 1, 0), start + 10), 0);
        // never 之外必然给出未来时间点
        let mut daily = plan("month", 1, 0);
        daily.quota_reset_period = "daily".into();
        let next = calc_next_reset(start, &daily, start + 10 * 86_400);
        assert!(next > start && next <= start + 86_400);
        // 周期点超出订阅期 → 0
        let short = calc_next_reset(start, &daily, start + 100);
        assert_eq!(short, 0);
        // custom 周期
        let mut custom = plan("month", 1, 0);
        custom.quota_reset_period = "custom".into();
        custom.quota_reset_custom_seconds = 3600;
        assert_eq!(
            calc_next_reset(start, &custom, start + 10_000),
            start + 3600
        );
    }

    #[test]
    fn charge_reserve_settle_release() {
        let s = sub_store();
        let sub = active_sub(&s, 1000, 3600);
        // 直接扣
        assert!(s.try_charge(&sub.id, 300));
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 300);
        // 超池拒绝
        assert!(!s.try_charge(&sub.id, 800));
        // 预留 → 结算（实际少于预留）
        let first = s.try_reserve(&sub.id, 200).unwrap().unwrap();
        s.settle(&sub.id, &first, 150);
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 450);
        // 预留 → 释放（无消费归还）
        let second = s.try_reserve(&sub.id, 100).unwrap().unwrap();
        s.release(&sub.id, &second);
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 450);
    }

    #[test]
    fn traced_pending_and_positive_evidence_survive_restart_without_guessing_release() {
        use SubscriptionHoldEvidence::{RecordedCommittedAllocation, RecordedPending, Unknown};

        let dir = TempDir::new().unwrap();
        let open =
            || SubscriptionStore::new(Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap()));
        let store = open();
        let sub = active_sub(&store, 100, 3600);
        let key = format!("usersub:{}", sub.id);
        let snapshot = |store: &SubscriptionStore| {
            store.store.get::<serde_json::Value>(&key).unwrap().unwrap()
        };
        let request_id = format!("req-{}", uuid::Uuid::new_v4());
        let other_id = format!("req-{}", uuid::Uuid::new_v4());
        let first = store
            .try_reserve_traced(&sub.id, 20, Some(&request_id))
            .unwrap()
            .unwrap();
        let other = store
            .try_reserve_traced(&sub.id, 20, Some(&other_id))
            .unwrap()
            .unwrap();
        let legacy = store.try_reserve(&sub.id, 10).unwrap().unwrap();

        drop(store);
        let reopened = open();
        let persisted = snapshot(&reopened);
        assert_eq!(
            reopened.subscription_hold_evidence(&request_id),
            RecordedPending
        );
        assert_eq!(
            reopened.subscription_hold_evidence(&other_id),
            RecordedPending
        );
        assert_eq!(reopened.subscription_hold_evidence(&legacy), Unknown);
        assert_eq!(
            reopened.subscription_hold_evidence(&format!("{request_id}x")),
            Unknown
        );
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 50);
        assert_eq!(snapshot(&reopened), persisted);

        reopened.settle(&sub.id, &first, 7);
        drop(reopened);
        let reopened = open();
        let persisted = snapshot(&reopened);
        assert_eq!(
            reopened.subscription_hold_evidence(&request_id),
            RecordedCommittedAllocation
        );
        assert_eq!(
            reopened.subscription_hold_evidence(&other_id),
            RecordedPending
        );
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 37);
        assert_eq!(snapshot(&reopened), persisted);

        reopened.release(&sub.id, &other);
        drop(reopened);
        let reopened = open();
        let persisted = snapshot(&reopened);
        assert_eq!(
            reopened.subscription_hold_evidence(&request_id),
            RecordedCommittedAllocation
        );
        assert_eq!(reopened.subscription_hold_evidence(&other_id), Unknown);
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 17);
        assert_eq!(snapshot(&reopened), persisted);
    }

    #[test]
    fn terminal_write_failure_does_not_publish_debit_receipt_or_remove_pending_hold() {
        use SubscriptionHoldEvidence::{RecordedCommittedAllocation, RecordedPending};

        let dir = TempDir::new().unwrap();
        let open = || SubscriptionStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        let store = open();
        let sub = active_sub(&store, 100, 3600);
        let request_id = format!("req-{}", uuid::Uuid::new_v4());
        let hold = store
            .try_reserve_traced(&sub.id, 20, Some(&request_id))
            .unwrap()
            .unwrap();
        let result = store.finish_hold_with(&sub.id, &hold, 7, |next, holds, receipts| {
            assert_eq!(next.amount_used, 7);
            assert!(holds.is_empty());
            assert_eq!(receipts.len(), 1);
            assert_eq!(receipts[0].request_id, request_id);
            assert_eq!(receipts[0].applied_quota, 7);
            anyhow::bail!("injected failure before writing candidate");
        });
        assert!(result.is_err());
        assert!(store.index.read().committed_debits(&sub.id).is_empty());
        assert_eq!(store.get(&sub.id).unwrap().amount_used, 20);
        assert_eq!(
            store.subscription_hold_evidence(&request_id),
            RecordedPending
        );

        drop(store);
        let reopened = open();
        assert_eq!(
            reopened.subscription_hold_evidence(&request_id),
            RecordedPending
        );
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 20);
        assert_eq!(reopened.settle_with_receipt(&sub.id, &hold, 7), Some(7));
        assert_eq!(reopened.settle_with_receipt(&sub.id, &hold, 7), None);
        drop(reopened);
        let reopened = open();
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 7);
        assert_eq!(reopened.index.read().committed_debits(&sub.id).len(), 1);
        assert_eq!(
            reopened.subscription_hold_evidence(&request_id),
            RecordedCommittedAllocation
        );
    }

    #[test]
    fn receipt_records_only_positive_applied_quota_and_pending_has_priority_across_pools() {
        use SubscriptionHoldEvidence::{RecordedCommittedAllocation, RecordedPending, Unknown};

        let dir = TempDir::new().unwrap();
        let store = SubscriptionStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        let first = active_sub(&store, 100, 3600);
        let second = active_sub(&store, 100, 3600);
        let trace = format!("req-{}", uuid::Uuid::new_v4());
        assert!(store.try_charge(&first.id, 95));
        let a = store
            .try_reserve_traced(&first.id, 5, Some(&trace))
            .unwrap()
            .unwrap();
        let b = store
            .try_reserve_traced(&second.id, 5, Some(&trace))
            .unwrap()
            .unwrap();
        store.settle(&first.id, &a, 20);
        assert_eq!(store.get(&first.id).unwrap().amount_used, 100);
        assert_eq!(
            store.index.read().committed_debits(&first.id)[0].applied_quota,
            5
        );
        assert_eq!(store.subscription_hold_evidence(&trace), RecordedPending);
        store.release(&second.id, &b);
        assert_eq!(
            store.subscription_hold_evidence(&trace),
            RecordedCommittedAllocation
        );

        // An older cycle's hold may encounter a full new cycle. A nonzero
        // requested actual that adds no quota produces no positive receipt.
        let zero = format!("req-{}", uuid::Uuid::new_v4());
        let old = store
            .try_reserve_traced(&second.id, 5, Some(&zero))
            .unwrap()
            .unwrap();
        let now = chrono::Utc::now().timestamp() + 1;
        store.apply_reset(&second.id, now, now + 3600).unwrap();
        assert!(store.try_charge(&second.id, 100));
        store.settle(&second.id, &old, 20);
        let reopened = SubscriptionStore::new(Arc::clone(&store.store));
        assert_eq!(reopened.get(&second.id).unwrap().amount_used, 100);
        assert_eq!(reopened.subscription_hold_evidence(&zero), Unknown);
    }

    #[test]
    fn evidence_retention_is_bounded_and_other_writers_keep_recent_receipts() {
        use SubscriptionHoldEvidence::{RecordedCommittedAllocation, Unknown};

        let dir = TempDir::new().unwrap();
        let store = SubscriptionStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        let sub = active_sub(&store, 1000, 3600);
        let mut traces = Vec::new();
        for _ in 0..=MAX_COMMITTED_SUBSCRIPTION_DEBITS {
            let trace = format!("req-{}", uuid::Uuid::new_v4());
            let hold = store
                .try_reserve_traced(&sub.id, 1, Some(&trace))
                .unwrap()
                .unwrap();
            store.settle(&sub.id, &hold, 1);
            traces.push(trace);
        }
        let now = chrono::Utc::now().timestamp() + 1;
        store.apply_reset(&sub.id, now, now + 600).unwrap();
        assert!(store.try_charge(&sub.id, 9));
        store.cancel(&sub.id, now).unwrap();
        let reopened = SubscriptionStore::new(Arc::clone(&store.store));
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 9);
        assert_eq!(
            reopened.index.read().committed_debits(&sub.id).len(),
            MAX_COMMITTED_SUBSCRIPTION_DEBITS
        );
        assert_eq!(reopened.subscription_hold_evidence(&traces[0]), Unknown);
        let latest = traces.last().unwrap();
        assert_eq!(
            reopened.subscription_hold_evidence(latest),
            RecordedCommittedAllocation
        );

        reopened
            .store
            .put("usersub:invalid", &"not a subscription")
            .unwrap();
        assert!(reopened.load().is_err());
        assert_eq!(reopened.subscription_hold_evidence(latest), Unknown);
    }

    #[test]
    fn legacy_pending_hold_without_trace_deserializes() {
        let legacy: SubscriptionHold = serde_json::from_value(serde_json::json!({
            "id": "legacy", "amount": 3, "cycle": 0, "created_at": 1
        }))
        .unwrap();
        assert!(legacy.request_id.is_none());
        assert!(serde_json::to_value(legacy)
            .unwrap()
            .get("request_id")
            .is_none());
        assert!(!valid_hold_request_id("request-controlled-by-client"));
        assert!(!valid_hold_request_id(
            "req-00000000-0000-0000-0000-000000000000"
        ));
    }

    #[test]
    fn subscription_holds_survive_reload_and_finish_only_their_own_reservation() {
        let s = sub_store();
        let sub = active_sub(&s, 100, 3600);
        assert!(s.try_charge(&sub.id, 10));
        let first = s.try_reserve(&sub.id, 20).unwrap().unwrap();
        let second = s.try_reserve(&sub.id, 20).unwrap().unwrap();
        assert_ne!(first, second);

        let reopened = SubscriptionStore::new(Arc::clone(&s.store));
        assert_eq!(reopened.index.read().holds[&sub.id].len(), 2);
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 50);
        let public = serde_json::to_value(reopened.get(&sub.id).unwrap()).unwrap();
        assert!(public.get("pending_holds").is_none());

        reopened.release(&sub.id, &first);
        reopened.release(&sub.id, &first);
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 30);
        reopened.settle(&sub.id, &second, 7);
        reopened.settle(&sub.id, &second, 7);
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 17);
        reopened.load().unwrap();
        assert!(!reopened.index.read().holds.contains_key(&sub.id));
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 17);
    }

    #[test]
    fn pending_hold_summary_after_restart_is_read_only_and_aggregate() {
        let store = sub_store();
        let sub = active_sub(&store, 100, 3600);
        assert!(store.try_charge(&sub.id, 10));
        let released = store.try_reserve(&sub.id, 15).unwrap().unwrap();
        let pending = store.try_reserve(&sub.id, 25).unwrap().unwrap();
        store.release(&sub.id, &released);
        let reopened = SubscriptionStore::new(Arc::clone(&store.store));

        let future = chrono::Utc::now().timestamp() + 60;
        let summary = reopened.pending_hold_summary(future);
        assert!(summary.index_complete);
        assert_eq!(summary.pending_count, 1);
        assert_eq!(summary.pending_quota, 25);
        assert!(summary.oldest_age_seconds.is_some_and(|age| age >= 60));
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 5);
        assert!(!json.to_string().contains(pending.as_str()));
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 35);
        assert_eq!(reopened.pending_hold_summary(0).unknown_age_count, 1);

        reopened.settle(&sub.id, &pending, 7);
        let settled = reopened.pending_hold_summary(future);
        assert_eq!((settled.pending_count, settled.pending_quota), (0, 0));
        assert_eq!(settled.oldest_age_seconds, None);
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 17);
    }

    #[test]
    fn late_release_and_duplicate_reset_do_not_erase_new_cycle_charges() {
        let s = sub_store();
        let sub = active_sub(&s, 100, 3600);
        let previous = s.try_reserve(&sub.id, 40).unwrap().unwrap();
        let rollover = chrono::Utc::now().timestamp();
        s.apply_reset(&sub.id, rollover, rollover + 600).unwrap();
        assert!(s.try_charge(&sub.id, 25));
        let current = s.try_reserve(&sub.id, 10).unwrap().unwrap();

        s.release(&sub.id, &previous);
        s.apply_reset(&sub.id, rollover, rollover + 600).unwrap();
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 35);
        s.settle(&sub.id, &current, 4);
        s.load().unwrap();
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 29);
    }

    #[test]
    fn reading_preexisting_used_quota_does_not_guess_any_holds() {
        let s = sub_store();
        let mut sub = active_sub(&s, 100, 3600);
        sub.amount_used = 37;
        s.store.put(&format!("usersub:{}", sub.id), &sub).unwrap();
        let reopened = SubscriptionStore::new(Arc::clone(&s.store));
        assert!(reopened.index.read().holds.is_empty());
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 37);
    }

    #[test]
    fn subscription_hold_amount_cannot_wrap_on_an_unlimited_pool() {
        let s = sub_store();
        let sub = active_sub(&s, 0, 3600);
        assert!(s.try_charge(&sub.id, i64::MAX - 4));
        assert!(s.try_reserve(&sub.id, 5).unwrap().is_none());
        assert_eq!(s.get(&sub.id).unwrap().amount_used, i64::MAX - 4);
    }

    #[cfg(not(feature = "sqlite-kv"))]
    #[test]
    fn subscription_hold_write_failure_does_not_admit_or_erase_reservations() {
        let dir = tempfile::TempDir::new().unwrap();
        let s = SubscriptionStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        let sub = active_sub(&s, 100, 3600);
        let previous = s.try_reserve(&sub.id, 20).unwrap().unwrap();

        let path = dir.path().join(format!("usersub%3A{}.json", sub.id));
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(s.try_reserve(&sub.id, 10).is_err());
        s.release(&sub.id, &previous);
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 20);
        assert_eq!(s.index.read().holds[&sub.id].len(), 1);

        std::fs::remove_dir(path).unwrap();
        s.release(&sub.id, &previous);
        let reopened = SubscriptionStore::new(Arc::clone(&s.store));
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 0);
        assert!(reopened.index.read().holds.is_empty());
    }

    #[test]
    fn unlimited_pool_allows_any_amount() {
        let s = sub_store();
        let sub = active_sub(&s, 0, 3600); // total=0 不限
        assert_eq!(
            s.try_charge_with_receipt(&sub.id, 1_000_000),
            crate::plan::DirectChargeOutcome::Confirmed
        );
        // 过期后拒绝扣减
        let mut expired = s.get(&sub.id).unwrap();
        expired.end_time = chrono::Utc::now().timestamp() - 1;
        s.create(expired).unwrap();
        assert!(!s.try_charge(&sub.id, 1));
    }

    #[test]
    fn new_debits_observe_expiry_under_the_ledger_lock_but_old_holds_still_settle() {
        let s = sub_store();
        let sub = active_sub(&s, 100, 3600);
        let later = active_sub(&s, 100, 7200);
        let initial = s.try_reserve(&sub.id, 85).unwrap().unwrap();
        for hold in [Some(("late-hold".to_owned(), None)), None] {
            let outcome = s
                .charge_or_hold_with_clock(&sub.id, 1, hold, || {
                    assert!(s.index.try_read().is_none());
                    sub.end_time
                })
                .unwrap();
            assert_eq!(outcome, crate::plan::DirectChargeOutcome::Rejected);
        }
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 85);
        assert_eq!(s.expire_due(sub.end_time).len(), 1);
        s.settle(&sub.id, &initial, 72);
        s.settle(&sub.id, &initial, 72);
        s.load().unwrap();
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 72);
        assert_eq!(s.get(&later.id).unwrap().amount_used, 0);
    }

    #[test]
    fn find_active_orders_by_end_time() {
        let s = sub_store();
        let early = active_sub(&s, 0, 600);
        let late = active_sub(&s, 0, 3600);
        let now = early.start_time.max(late.start_time);
        let list = s.find_active("u1", now);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, early.id, "最早到期的排前面");
        // 无关用户不可见
        assert!(s.find_active("u2", now).is_empty());
        // 已过期的不出现
        let mut e = late.clone();
        e.status = "expired".into();
        s.create(e).unwrap();
        assert_eq!(s.find_active("u1", now).len(), 1);
    }

    #[test]
    fn same_and_different_plans_use_period_then_stable_purchase_order() {
        let store = sub_store();
        let template = active_sub(&store, 10, 3600);
        // The template's original period is not active at these synthetic times.
        // Insertion order and ID order intentionally disagree with start order.
        for (id, plan, start, end) in [
            ("a-new", "p1", 120, 200),
            ("z-old", "p1", 100, 200),
            ("b-tie", "p2", 120, 200),
            ("short", "p2", 145, 151),
            ("next", "p1", 151, 400),
        ] {
            let mut sub = template.clone();
            sub.id = id.into();
            sub.plan_id = plan.into();
            sub.start_time = start;
            sub.end_time = end;
            store.create(sub).unwrap();
        }
        let ids = |now| {
            store
                .find_active("u1", now)
                .into_iter()
                .map(|sub| sub.id)
                .collect::<Vec<_>>()
        };
        assert!(ids(99).is_empty());
        assert_eq!(ids(100), ["z-old"]);
        assert_eq!(ids(150), ["short", "z-old", "a-new", "b-tie"]);
        assert_eq!(ids(151), ["z-old", "a-new", "b-tie", "next"]);
        assert_eq!(ids(200), ["next"]);
        assert!(ids(400).is_empty());
    }

    #[test]
    fn future_count_card_does_not_change_current_billing_or_fund_requests() {
        let store = sub_store();
        let mut sub = active_sub(&store, 30, 3600);
        let now = sub.start_time;
        sub.start_time = now + 86_400;
        sub.end_time = sub.start_time + 86_400;
        sub.billing_mode = "count".into();
        sub.allow_wallet_overflow = false;
        store.create(sub.clone()).unwrap();
        assert!(!store.has_active_count_billing("u1", now));
        assert!(!store.has_active_available_pool("u1", now));
        assert!(store.wallet_overflow_allowed("u1", now));
        assert!(!store.try_charge(&sub.id, 1));
        assert!(store.try_reserve(&sub.id, 1).unwrap().is_none());
        assert_eq!(store.get(&sub.id).unwrap().amount_used, 0);
        assert!(store.has_active_count_billing("u1", sub.start_time));
        assert!(!store.wallet_overflow_allowed("u1", sub.start_time));
        assert!(!store.has_active_count_billing("u1", sub.end_time));
        assert!(store.wallet_overflow_allowed("u1", sub.end_time));
    }

    #[test]
    fn admitted_hold_settles_on_original_pack_after_expiry_not_on_renewal() {
        let store = sub_store();
        let old = active_sub(&store, 100, 3600);
        let hold = store.try_reserve(&old.id, 100).unwrap().unwrap();
        let mut expired = store.get(&old.id).unwrap();
        expired.end_time = chrono::Utc::now().timestamp();
        store.create(expired).unwrap();
        let renewal = active_sub(&store, 100, 3600);
        let now = renewal.start_time;
        let selected = store.find_active("u1", now);
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].id, renewal.id);
        assert_eq!(store.settle_with_receipt(&old.id, &hold, 65), Some(65));
        assert_eq!(store.settle_with_receipt(&old.id, &hold, 65), None);
        assert_eq!(store.get(&old.id).unwrap().amount_used, 65);
        assert_eq!(store.get(&renewal.id).unwrap().amount_used, 0);
    }

    #[test]
    fn user_index_handles_replacement_and_reload_without_stale_membership() {
        let s = sub_store();
        let mut sub = active_sub(&s, 100, 3600);
        let now = chrono::Utc::now().timestamp();
        sub.allow_wallet_overflow = false;
        sub.billing_mode = "count".into();
        s.create(sub.clone()).unwrap();
        let unrelated = active_sub(&s, 0, 3600);
        assert!(s.has_active_count_billing("u1", now));
        assert_eq!(s.count_by_plan("u1", "p1"), 2);

        sub.user_id = "u2".into();
        s.create(sub.clone()).unwrap();
        s.load().unwrap();
        assert_eq!(s.list_by_user("u1")[0].id, unrelated.id);
        assert_eq!(s.count_by_plan("u1", "p1"), 1);
        assert!(!s.has_active_count_billing("u1", now));
        assert!(s.wallet_overflow_allowed("u1", now));
        assert_eq!(s.find_active("u2", now)[0].id, sub.id);
        assert!(s.has_active_count_billing("u2", now));
        assert!(s.has_active_available_pool("u2", now));
        assert!(!s.wallet_overflow_allowed("u2", now));

        s.cancel(&sub.id, now).unwrap();
        assert!(!s.has_active_count_billing("u2", now));
        assert!(!s.has_active_available_pool("u2", now));
        assert_eq!(s.count_by_plan("u2", "p1"), 1);
    }

    #[test]
    fn failed_control_write_does_not_publish_reset_or_cancel() {
        let s = sub_store();
        let sub = active_sub(&s, 100, 3600);
        let now = chrono::Utc::now().timestamp();
        assert!(s.try_charge(&sub.id, 42));
        let failed = s.update_control_state(
            &sub.id,
            |candidate| {
                candidate.amount_used = 0;
                candidate.status = "cancelled".into();
                candidate.end_time = now;
            },
            |candidate, _, _| {
                assert_eq!(candidate.amount_used, 0);
                assert_eq!(candidate.status, "cancelled");
                assert!(
                    s.index.try_read().is_none(),
                    "write must serialize with charges"
                );
                anyhow::bail!("simulated storage write failure");
            },
        );
        assert!(failed.is_err());
        let still_live = s.get(&sub.id).unwrap();
        assert_eq!(still_live.amount_used, 42);
        assert!(still_live.is_active_at(now));
        s.apply_reset(&sub.id, now, now + 600).unwrap();
        s.load().unwrap();
        assert_eq!(s.get(&sub.id).unwrap().amount_used, 0);
        s.cancel(&sub.id, now).unwrap();
        s.load().unwrap();
        assert_eq!(s.get(&sub.id).unwrap().status, "cancelled");
    }

    #[test]
    fn partial_cold_load_never_asserts_terminal_allocation_evidence() {
        use SubscriptionHoldEvidence::{RecordedCommittedAllocation, RecordedPending, Unknown};

        let dir = TempDir::new().unwrap();
        let open =
            || SubscriptionStore::new(Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap()));
        let store = open();
        let sub = active_sub(&store, 100, 3600);
        let committed = format!("req-{}", uuid::Uuid::new_v4());
        let pending = format!("req-{}", uuid::Uuid::new_v4());
        let hold = store
            .try_reserve_traced(&sub.id, 11, Some(&committed))
            .unwrap()
            .unwrap();
        store.settle(&sub.id, &hold, 3);
        store
            .try_reserve_traced(&sub.id, 5, Some(&pending))
            .unwrap()
            .unwrap();
        assert_eq!(
            store.subscription_hold_evidence(&committed),
            RecordedCommittedAllocation
        );

        // This fixture sorts after all UUID-based subscription keys.
        let corrupt = "usersub:zz-test-corrupt";
        store.store.put(corrupt, &"not a subscription").unwrap();
        drop(store);
        let reopened = open();
        let now = chrono::Utc::now().timestamp();
        assert!(!reopened.pending_hold_summary(now).index_complete);
        assert_eq!(reopened.subscription_hold_evidence(&committed), Unknown);
        assert_eq!(
            reopened.subscription_hold_evidence(&pending),
            RecordedPending
        );
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 8);

        reopened.store.delete(corrupt).unwrap();
        reopened.load().unwrap();
        assert!(reopened.pending_hold_summary(now).index_complete);
        assert_eq!(
            reopened.subscription_hold_evidence(&committed),
            RecordedCommittedAllocation
        );
        assert_eq!(
            reopened.subscription_hold_evidence(&pending),
            RecordedPending
        );
        assert_eq!(reopened.get(&sub.id).unwrap().amount_used, 8);
    }

    #[test]
    fn failed_reload_preserves_the_last_complete_index() {
        let s = sub_store();
        let sub = active_sub(&s, 100, 3600);
        s.store
            .put("usersub:invalid", &"not a subscription")
            .unwrap();
        assert!(s.load().is_err());
        assert_eq!(s.list_by_user("u1")[0].id, sub.id);
        // UUID keys sort before the intentionally corrupt row.
        let cold = SubscriptionStore::new(Arc::clone(&s.store));
        assert_eq!(cold.list_by_user("u1")[0].id, sub.id);
    }

    #[test]
    fn expire_due_marks_and_returns() {
        let s = sub_store();
        let now = chrono::Utc::now().timestamp();
        let mut sub = active_sub(&s, 100, 3600);
        sub.end_time = now - 1;
        s.create(sub).unwrap();
        let expired = s.expire_due(now);
        assert_eq!(expired.len(), 1);
        assert_eq!(s.get(&expired[0].id).unwrap().status, "expired");
        // 再次扫描无新增
        assert!(s.expire_due(now).is_empty());
    }

    #[test]
    fn reset_due_and_apply() {
        let s = sub_store();
        let mut sub = active_sub(&s, 500, 10 * 86_400);
        sub.next_reset_time = chrono::Utc::now().timestamp() - 10;
        let sub_id = sub.id.clone();
        s.create(sub).unwrap();
        s.try_charge(&sub_id, 400);
        let due = s.list_reset_due(chrono::Utc::now().timestamp());
        assert_eq!(due.len(), 1);
        s.apply_reset(
            &due[0].id,
            due[0].next_reset_time,
            due[0].next_reset_time + 86_400,
        )
        .unwrap();
        let after = s.get(&sub_id).unwrap();
        assert_eq!(after.amount_used, 0);
        assert!(after.next_reset_time > due[0].next_reset_time);
    }

    #[test]
    fn count_by_plan_for_purchase_limit() {
        let s = sub_store();
        active_sub(&s, 0, 3600);
        active_sub(&s, 0, 3600);
        assert_eq!(s.count_by_plan("u1", "p1"), 2);
        assert_eq!(s.count_by_plan("u1", "p2"), 0);
    }

    #[test]
    fn wallet_overflow_blocked_by_any_strict_sub() {
        let s = sub_store();
        let now = chrono::Utc::now().timestamp();
        assert!(s.wallet_overflow_allowed("u1", now), "无订阅时允许钱包");
        let mut strict = active_sub(&s, 100, 3600);
        let now = strict.start_time;
        strict.allow_wallet_overflow = false;
        s.create(strict).unwrap();
        assert!(!s.wallet_overflow_allowed("u1", now));
        // 过期后恢复允许
        let mut e = s.list_by_user("u1")[0].clone();
        e.end_time = now - 1;
        s.create(e).unwrap();
        assert!(s.wallet_overflow_allowed("u1", now));
    }

    #[test]
    fn downgrade_reverts_to_prev_group() {
        let us = user_store();
        let ss = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = us
            .create("dg@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        us.update(&user.id, |u| u.group = "vip".into()).unwrap();
        let mut sub = active_sub(&ss, 0, 3600);
        sub.user_id = user.id.clone();
        sub.upgrade_group = "vip".into();
        sub.prev_user_group = "default".into();
        sub.end_time = now - 1;
        sub.status = "active".into();
        let created = ss.create(sub).unwrap();
        let target = downgrade_user_group(&us, &ss, &created, now).unwrap();
        assert_eq!(target, "default");
        assert_eq!(us.get_by_id(&user.id).unwrap().group, "default");
    }

    #[test]
    fn downgrade_kept_when_other_active_upgrade_exists() {
        let us = user_store();
        let ss = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = us
            .create("dg2@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        us.update(&user.id, |u| u.group = "vip".into()).unwrap();
        // 过期的订阅 A
        let mut a = active_sub(&ss, 0, 3600);
        a.user_id = user.id.clone();
        a.upgrade_group = "vip".into();
        a.prev_user_group = "default".into();
        a.end_time = now - 1;
        let created_a = ss.create(a).unwrap();
        // 仍活跃的订阅 B（也升级到 vip）
        let mut b = active_sub(&ss, 0, 3600);
        b.start_time = now;
        b.user_id = user.id.clone();
        b.upgrade_group = "vip".into();
        b.prev_user_group = "default".into();
        ss.create(b).unwrap();
        let target = downgrade_user_group(&us, &ss, &created_a, now).unwrap();
        assert_eq!(target, "", "有其他活跃升级订阅时不回退");
        assert_eq!(us.get_by_id(&user.id).unwrap().group, "vip");
    }

    #[test]
    fn downgrade_explicit_target_wins() {
        let us = user_store();
        let ss = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = us
            .create("dg3@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        us.update(&user.id, |u| u.group = "vip".into()).unwrap();
        let mut sub = active_sub(&ss, 0, 3600);
        sub.user_id = user.id.clone();
        sub.upgrade_group = "vip".into();
        sub.prev_user_group = "default".into();
        sub.downgrade_group = "basic".into();
        let created = ss.create(sub).unwrap();
        let target = downgrade_user_group(&us, &ss, &created, now).unwrap();
        assert_eq!(target, "basic");
        assert_eq!(us.get_by_id(&user.id).unwrap().group, "basic");
    }

    fn group_pack(
        subscriptions: &SubscriptionStore,
        user: &crate::user::User,
        tier: MembershipTier,
        now: i64,
        end_time: i64,
    ) -> UserSubscription {
        let mut sub = active_sub(subscriptions, 100, 100);
        sub.user_id.clone_from(&user.id);
        let (plan_id, group) = match tier {
            MembershipTier::Plus => ("test-plus-usage", "plus-group"),
            MembershipTier::Pro => ("test-pro-usage", "pro-group"),
            MembershipTier::Default => unreachable!(),
        };
        sub.plan_id = plan_id.into();
        sub.upgrade_group = group.into();
        sub.start_time = now;
        sub.created_at = now;
        sub.end_time = end_time;
        sub.pack_group_revision = Some(user.manual_group_revision());
        sub
    }

    #[test]
    fn overlapping_pack_groups_follow_expiry_in_either_order_and_at_the_same_time() {
        let now = chrono::Utc::now().timestamp();
        let cases = [
            (now + 10, now + 20, "pro-group"),
            (now + 20, now + 10, "plus-group"),
            (now + 10, now + 10, "manual-group"),
        ];
        for (plus_end, pro_end, group_after_first_expiry) in cases {
            for reverse in [false, true] {
                let users = user_store();
                let subscriptions = sub_store();
                let user = users
                    .create("pack@test.com", "pw", crate::user::Role::User, 100)
                    .unwrap();
                let user = users
                    .update(&user.id, |user| user.assign_manual_group("manual-group"))
                    .unwrap();
                let plus = group_pack(&subscriptions, &user, MembershipTier::Plus, now, plus_end);
                let pro = group_pack(&subscriptions, &user, MembershipTier::Pro, now, pro_end);
                let grants = if reverse { [pro, plus] } else { [plus, pro] };
                for grant in grants {
                    let grant = subscriptions.create(grant).unwrap();
                    subscriptions
                        .activate_usage_pack_group(&users, &grant, now)
                        .unwrap();
                }
                let group = || users.get_by_id(&user.id).unwrap().group;
                assert_eq!(group(), "pro-group");

                for (at, expected) in [
                    (plus_end.min(pro_end), group_after_first_expiry),
                    (plus_end.max(pro_end), "manual-group"),
                ] {
                    subscriptions.expire_due(at);
                    subscriptions
                        .sync_usage_pack_group(&users, &user.id, None, at)
                        .unwrap();
                    assert_eq!(group(), expected);
                }
            }
        }
    }

    #[test]
    fn pack_group_cancellation_survives_reload_and_preserves_manual_changes() {
        let directory = TempDir::new().unwrap();
        let store = Arc::new(FileStore::new(directory.path().to_owned()));
        let users = UserStore::new(store.clone());
        let subscriptions = SubscriptionStore::new(store.clone());
        let user = users
            .create("pack-reload@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        let plus = subscriptions
            .create(group_pack(
                &subscriptions,
                &user,
                MembershipTier::Plus,
                now,
                now + 50,
            ))
            .unwrap();
        let pro = subscriptions
            .create(group_pack(
                &subscriptions,
                &user,
                MembershipTier::Pro,
                now,
                now + 50,
            ))
            .unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &pro, now)
            .unwrap();
        drop(users);
        drop(subscriptions);

        let users = UserStore::new(store.clone());
        let subscriptions = SubscriptionStore::new(store);
        assert_eq!(
            users.usage_pack_group_users().as_slice(),
            std::slice::from_ref(&user.id)
        );
        let cancelled = subscriptions.cancel(&pro.id, now + 10).unwrap();
        assert_eq!(
            downgrade_user_group(&users, &subscriptions, &cancelled, now + 10).unwrap(),
            "plus-group"
        );

        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                barrier.wait();
                let cancelled = subscriptions.cancel(&plus.id, now + 11).unwrap();
                downgrade_user_group(&users, &subscriptions, &cancelled, now + 11).unwrap();
            });
            barrier.wait();
            users
                .update(&user.id, |user| user.assign_manual_group("custom-group"))
                .unwrap();
        });
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "custom-group");
        assert!(users.usage_pack_group_users().is_empty());
    }

    #[test]
    fn pack_group_replay_with_an_old_revision_and_expiry_without_ownership_do_not_write() {
        let users = user_store();
        let subscriptions = sub_store();
        let user = users
            .create(
                "historical-pack@test.com",
                "pw",
                crate::user::Role::User,
                100,
            )
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        let mut pro = group_pack(&subscriptions, &user, MembershipTier::Pro, now, now + 10);
        pro.pack_group_revision = None;
        pro.prev_user_group.clear();
        pro.downgrade_group.clear();
        let pro = subscriptions.create(pro).unwrap();
        users
            .update(&user.id, |user| user.group = "pro-group".into())
            .unwrap();
        let unchanged = users.get_by_id(&user.id).unwrap();
        assert!(downgrade_user_group(&users, &subscriptions, &pro, now + 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            users.get_by_id(&user.id).unwrap().version,
            unchanged.version
        );

        let plus = subscriptions
            .create(group_pack(
                &subscriptions,
                &user,
                MembershipTier::Plus,
                now + 10,
                now + 50,
            ))
            .unwrap();
        users
            .update(&user.id, |user| user.assign_manual_group("custom-group"))
            .unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &plus, now + 10)
            .unwrap();
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "custom-group");
    }

    fn pack_row(
        user_id: &str,
        tier: MembershipTier,
        start: i64,
        end: i64,
        revision: Option<u64>,
    ) -> UserSubscription {
        let (plan_id, group) = match tier {
            MembershipTier::Plus => ("test-plus-usage", "plus-group"),
            MembershipTier::Pro => ("test-pro-usage", "pro-group"),
            MembershipTier::Default => unreachable!(),
        };
        UserSubscription {
            id: uuid::Uuid::new_v4().to_string(),
            user_id: user_id.into(),
            plan_id: plan_id.into(),
            amount_total: 100,
            amount_used: 0,
            membership_tier: None,
            start_time: start,
            end_time: end,
            status: "active".into(),
            source: "balance".into(),
            last_reset_time: 0,
            next_reset_time: 0,
            upgrade_group: group.into(),
            prev_user_group: String::new(),
            pack_group_revision: revision,
            downgrade_group: String::new(),
            allow_wallet_overflow: true,
            billing_mode: String::new(),
            created_at: start,
            updated_at: start,
        }
    }

    fn legacy_card_row(
        user_id: &str,
        upgrade: &str,
        prev: &str,
        start: i64,
        end: i64,
    ) -> UserSubscription {
        UserSubscription {
            id: uuid::Uuid::new_v4().to_string(),
            user_id: user_id.into(),
            plan_id: "legacy-card".into(),
            amount_total: 0,
            amount_used: 0,
            membership_tier: None,
            start_time: start,
            end_time: end,
            status: "active".into(),
            source: "balance".into(),
            last_reset_time: 0,
            next_reset_time: 0,
            upgrade_group: upgrade.into(),
            prev_user_group: prev.into(),
            pack_group_revision: None,
            downgrade_group: String::new(),
            allow_wallet_overflow: true,
            billing_mode: String::new(),
            created_at: start,
            updated_at: start,
        }
    }

    fn guarded_pack_plan(id: &str, group: &str) -> Plan {
        let mut p = plan("day", 30, 0);
        p.id = id.into();
        p.group = group.into();
        p.total_amount = 100;
        p.billing_mode = "token".into();
        p.block_same_plan_overlap = true;
        p.upgrade_group = group.into();
        p
    }

    #[test]
    fn membership_derives_usage_pack_tier_only_while_usable() {
        let now = chrono::Utc::now().timestamp();
        let plus = pack_row("member-user", MembershipTier::Plus, now, now + 100, Some(0));
        assert_eq!(plus.membership_tier, None);
        assert_eq!(
            effective_membership(std::slice::from_ref(&plus), now),
            MembershipTier::Plus
        );
        let mut pro = pack_row("member-user", MembershipTier::Pro, now, now + 100, Some(0));
        pro.id = "pro-membership".into();
        assert_eq!(
            effective_membership(&[plus.clone(), pro.clone()], now),
            MembershipTier::Pro
        );
        let mut exhausted = plus.clone();
        exhausted.amount_used = exhausted.amount_total;
        assert_eq!(
            effective_membership(std::slice::from_ref(&exhausted), now),
            MembershipTier::Default
        );
        let mut expired = plus.clone();
        expired.end_time = now;
        assert_eq!(
            effective_membership(std::slice::from_ref(&expired), now),
            MembershipTier::Default
        );
        let mut future = plus.clone();
        future.start_time = now + 1;
        future.end_time = now + 100;
        assert_eq!(
            effective_membership(std::slice::from_ref(&future), now),
            MembershipTier::Default
        );
        let mut explicit = plus.clone();
        explicit.membership_tier = Some(MembershipTier::Pro);
        assert_eq!(
            effective_membership(std::slice::from_ref(&explicit), now),
            MembershipTier::Pro
        );
    }

    #[test]
    fn legacy_pack_without_revision_uses_stored_downgrade_without_ownership() {
        let users = user_store();
        let subscriptions = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = users
            .create("legacy-pack@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        users
            .update(&user.id, |u| u.group = "pro-group".into())
            .unwrap();
        let mut pack = pack_row(&user.id, MembershipTier::Pro, now - 100, now - 1, None);
        pack.prev_user_group = "default".into();
        let pack = subscriptions.create(pack).unwrap();
        let expired = subscriptions.expire_due(now);
        assert_eq!(
            expired.iter().map(|sub| &sub.id).collect::<Vec<_>>(),
            vec![&pack.id]
        );
        assert_eq!(
            downgrade_user_group(&users, &subscriptions, &expired[0], now).unwrap(),
            "default"
        );
        let current = users.get_by_id(&user.id).unwrap();
        assert_eq!(current.group, "default");
        assert!(!current.owns_usage_pack_group());

        // An explicit downgrade target wins under the legacy rules.
        let other = users
            .create(
                "legacy-explicit@test.com",
                "pw",
                crate::user::Role::User,
                100,
            )
            .unwrap();
        users
            .update(&other.id, |u| u.group = "pro-group".into())
            .unwrap();
        let mut explicit = pack_row(&other.id, MembershipTier::Pro, now - 100, now - 1, None);
        explicit.prev_user_group = "default".into();
        explicit.downgrade_group = "basic-group".into();
        let explicit = subscriptions.create(explicit).unwrap();
        assert_eq!(
            downgrade_user_group(&users, &subscriptions, &explicit, now).unwrap(),
            "basic-group"
        );
        assert_eq!(users.get_by_id(&other.id).unwrap().group, "basic-group");
    }

    #[test]
    fn legacy_pack_respects_other_active_upgrades_and_manual_groups() {
        let users = user_store();
        let subscriptions = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = users
            .create("legacy-hold@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        users
            .update(&user.id, |u| u.group = "pro-group".into())
            .unwrap();
        let mut pack = pack_row(&user.id, MembershipTier::Pro, now - 100, now - 1, None);
        pack.prev_user_group = "default".into();
        let pack = subscriptions.create(pack).unwrap();
        let card = subscriptions
            .create(legacy_card_row(
                &user.id,
                "plus-group",
                "default",
                now - 50,
                now + 100,
            ))
            .unwrap();
        assert!(downgrade_user_group(&users, &subscriptions, &pack, now)
            .unwrap()
            .is_empty());
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "pro-group");
        subscriptions.cancel(&card.id, now).unwrap();

        let manual = users
            .create("legacy-manual@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        users
            .update(&manual.id, |u| u.group = "pro-group".into())
            .unwrap();
        let mut manual_pack = pack_row(&manual.id, MembershipTier::Pro, now - 100, now - 1, None);
        manual_pack.prev_user_group = "default".into();
        manual_pack.downgrade_group = "default".into();
        let manual_pack = subscriptions.create(manual_pack).unwrap();
        users
            .update(&manual.id, |u| u.assign_manual_group("custom-group"))
            .unwrap();
        let before = users.get_by_id(&manual.id).unwrap();
        assert!(
            downgrade_user_group(&users, &subscriptions, &manual_pack, now)
                .unwrap()
                .is_empty()
        );
        let after = users.get_by_id(&manual.id).unwrap();
        assert_eq!(after.group, "custom-group");
        assert_eq!(after.version, before.version);
    }

    #[test]
    fn legacy_monthly_card_and_new_pack_groups_restore_in_both_orders() {
        let now = chrono::Utc::now().timestamp();

        // Legacy monthly card expires first while the new pack owns the group.
        {
            let users = user_store();
            let subscriptions = sub_store();
            let user = users
                .create(
                    "legacy-order-a@test.com",
                    "pw",
                    crate::user::Role::User,
                    100,
                )
                .unwrap();
            let user = users
                .update(&user.id, |u| u.assign_manual_group("manual-group"))
                .unwrap();
            let card = subscriptions
                .create(legacy_card_row(
                    &user.id,
                    "plus-group",
                    "manual-group",
                    now,
                    now + 40,
                ))
                .unwrap();
            let pack = subscriptions
                .create(pack_row(
                    &user.id,
                    MembershipTier::Pro,
                    now,
                    now + 100,
                    Some(user.manual_group_revision()),
                ))
                .unwrap();
            subscriptions
                .activate_usage_pack_group(&users, &pack, now)
                .unwrap();
            let expired = subscriptions.expire_due(now + 40);
            let expired_card = expired.iter().find(|sub| sub.id == card.id).unwrap();
            assert!(
                downgrade_user_group(&users, &subscriptions, expired_card, now + 40)
                    .unwrap()
                    .is_empty()
            );
            let owned = users.get_by_id(&user.id).unwrap();
            assert_eq!(owned.group, "pro-group");
            assert!(owned.owns_usage_pack_group());
            let expired = subscriptions.expire_due(now + 100);
            let expired_pack = expired.iter().find(|sub| sub.id == pack.id).unwrap();
            assert_eq!(
                downgrade_user_group(&users, &subscriptions, expired_pack, now + 100).unwrap(),
                "manual-group"
            );
            let restored = users.get_by_id(&user.id).unwrap();
            assert_eq!(restored.group, "manual-group");
            assert!(!restored.owns_usage_pack_group());
        }

        // New pack expires first while the legacy monthly card remains active.
        {
            let users = user_store();
            let subscriptions = sub_store();
            let user = users
                .create(
                    "legacy-order-b@test.com",
                    "pw",
                    crate::user::Role::User,
                    100,
                )
                .unwrap();
            let user = users
                .update(&user.id, |u| u.assign_manual_group("manual-group"))
                .unwrap();
            let card = subscriptions
                .create(legacy_card_row(
                    &user.id,
                    "plus-group",
                    "manual-group",
                    now,
                    now + 100,
                ))
                .unwrap();
            let pack = subscriptions
                .create(pack_row(
                    &user.id,
                    MembershipTier::Pro,
                    now,
                    now + 40,
                    Some(user.manual_group_revision()),
                ))
                .unwrap();
            subscriptions
                .activate_usage_pack_group(&users, &pack, now)
                .unwrap();
            let expired = subscriptions.expire_due(now + 40);
            let expired_pack = expired.iter().find(|sub| sub.id == pack.id).unwrap();
            assert_eq!(
                downgrade_user_group(&users, &subscriptions, expired_pack, now + 40).unwrap(),
                "plus-group"
            );
            let owned = users.get_by_id(&user.id).unwrap();
            assert_eq!(owned.group, "plus-group");
            assert!(!owned.owns_usage_pack_group());
            let expired = subscriptions.expire_due(now + 100);
            let expired_card = expired.iter().find(|sub| sub.id == card.id).unwrap();
            assert_eq!(
                downgrade_user_group(&users, &subscriptions, expired_card, now + 100).unwrap(),
                "manual-group"
            );
            assert_eq!(users.get_by_id(&user.id).unwrap().group, "manual-group");
        }
    }

    #[test]
    fn pack_claims_ownership_when_the_group_already_matches() {
        let users = user_store();
        let subscriptions = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = users
            .create("same-group@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        let user = users
            .update(&user.id, |u| u.assign_manual_group("manual-group"))
            .unwrap();
        users
            .update(&user.id, |u| u.group = "plus-group".into())
            .unwrap();
        let card = subscriptions
            .create(legacy_card_row(
                &user.id,
                "plus-group",
                "manual-group",
                now,
                now + 100,
            ))
            .unwrap();
        let pack = subscriptions
            .create(pack_row(
                &user.id,
                MembershipTier::Plus,
                now,
                now + 50,
                Some(user.manual_group_revision()),
            ))
            .unwrap();
        let before = users.get_by_id(&user.id).unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &pack, now)
            .unwrap();
        let claimed = users.get_by_id(&user.id).unwrap();
        assert_eq!(claimed.group, "plus-group");
        assert!(claimed.owns_usage_pack_group());
        assert!(claimed.version > before.version);
        assert_eq!(
            users.usage_pack_group_users().as_slice(),
            std::slice::from_ref(&user.id)
        );
        subscriptions.expire_due(now + 50);
        let expired = subscriptions.get(&pack.id).unwrap();
        assert!(
            downgrade_user_group(&users, &subscriptions, &expired, now + 50)
                .unwrap()
                .is_empty()
        );
        let after_pack = users.get_by_id(&user.id).unwrap();
        assert_eq!(after_pack.group, "plus-group");
        assert!(!after_pack.owns_usage_pack_group());
        subscriptions.expire_due(now + 100);
        let expired_card = subscriptions.get(&card.id).unwrap();
        assert_eq!(
            downgrade_user_group(&users, &subscriptions, &expired_card, now + 100).unwrap(),
            "manual-group"
        );
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "manual-group");
    }

    #[test]
    fn exhausted_pack_keeps_group_and_admits_only_same_plan_after_real_use() {
        use PlanAdmissionBlocked::{InUse, Unsettled};
        let users = user_store();
        let subscriptions = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = users
            .create("exhausted@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        let user = users
            .update(&user.id, |u| u.assign_manual_group("manual-group"))
            .unwrap();
        let plus_plan = guarded_pack_plan("test-plus-usage", "plus-group");
        let pro_plan = guarded_pack_plan("test-pro-usage", "pro-group");
        let plus = subscriptions
            .create(pack_row(
                &user.id,
                MembershipTier::Plus,
                now,
                now + 1000,
                Some(user.manual_group_revision()),
            ))
            .unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &plus, now)
            .unwrap();
        let admit = |plan: &Plan, at: i64| {
            subscriptions
                .ensure_new_plan_admissible(&user.id, plan, at)
                .map_err(|error| *error.downcast_ref::<PlanAdmissionBlocked>().unwrap())
        };
        assert_eq!(admit(&plus_plan, now), Err(InUse));
        assert_eq!(admit(&pro_plan, now), Ok(()));
        assert!(subscriptions.try_charge(&plus.id, 40));
        assert_eq!(admit(&plus_plan, now), Err(InUse));
        let hold = subscriptions.try_reserve(&plus.id, 60).unwrap().unwrap();
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "plus-group");
        assert_eq!(admit(&plus_plan, now), Err(Unsettled));
        assert_eq!(admit(&pro_plan, now), Ok(()));
        subscriptions.release(&plus.id, &hold);
        assert_eq!(admit(&plus_plan, now), Err(InUse));
        let hold = subscriptions.try_reserve(&plus.id, 60).unwrap().unwrap();
        subscriptions.settle(&plus.id, &hold, 60);
        assert_eq!(admit(&plus_plan, now), Ok(()));
        assert_eq!(admit(&plus_plan, plus.end_time), Ok(()));
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "plus-group");
        assert!(users.get_by_id(&user.id).unwrap().owns_usage_pack_group());
        let cancelled = subscriptions.cancel(&plus.id, now + 1).unwrap();
        assert_eq!(
            downgrade_user_group(&users, &subscriptions, &cancelled, now + 1).unwrap(),
            "manual-group"
        );
        let restored = users.get_by_id(&user.id).unwrap();
        assert_eq!(restored.group, "manual-group");
        assert!(!restored.owns_usage_pack_group());
    }

    #[test]
    fn cross_tier_pack_purchase_leaves_the_existing_pack_unchanged() {
        let users = user_store();
        let subscriptions = sub_store();
        let now = chrono::Utc::now().timestamp();
        let user = users
            .create("cross-tier@test.com", "pw", crate::user::Role::User, 100)
            .unwrap();
        let user = users
            .update(&user.id, |u| u.assign_manual_group("manual-group"))
            .unwrap();
        let plus = subscriptions
            .create(pack_row(
                &user.id,
                MembershipTier::Plus,
                now,
                now + 50,
                Some(user.manual_group_revision()),
            ))
            .unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &plus, now)
            .unwrap();
        assert!(subscriptions.try_charge(&plus.id, 30));
        let before = subscriptions.get(&plus.id).unwrap();
        let pro = subscriptions
            .create(pack_row(
                &user.id,
                MembershipTier::Pro,
                now + 10,
                now + 100,
                Some(user.manual_group_revision()),
            ))
            .unwrap();
        subscriptions
            .activate_usage_pack_group(&users, &pro, now + 10)
            .unwrap();
        let after = subscriptions.get(&plus.id).unwrap();
        assert_eq!(after.end_time, before.end_time);
        assert_eq!(after.start_time, before.start_time);
        assert_eq!(after.amount_used, 30);
        assert_eq!(after.amount_total, before.amount_total);
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "pro-group");
    }
}
