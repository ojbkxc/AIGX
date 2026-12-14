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
    /// 动态活跃判断（status 与到期时间双重条件，cron 落库前的过渡态安全）
    pub fn is_active_at(&self, now: i64) -> bool {
        self.status == "active" && self.end_time > now
    }

    /// 订阅是否按次计费
    pub fn is_count_billing(&self) -> bool {
        self.billing_mode == "count"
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
pub(crate) fn effective_membership(subscriptions: &[UserSubscription], now: i64) -> MembershipTier {
    subscriptions
        .iter()
        .filter(|sub| sub.start_time <= now && sub.is_active_at(now) && sub.has_available_pool())
        .filter_map(|sub| sub.membership_tier)
        .max()
        .unwrap_or_default()
}

/// 计算订阅到期时间（对齐 new-api calcPlanEndTime）。
///
/// year/month 走日历进位，day/hour/custom 走固定秒数。
pub fn calc_plan_end(start: i64, plan: &Plan) -> Result<i64> {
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
}

/// Billing-only metadata lives in the same stored record, not in the public subscription DTO.
#[derive(Serialize, Deserialize)]
struct StoredSubscription {
    #[serde(flatten)]
    subscription: UserSubscription,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_holds: Vec<SubscriptionHold>,
}

#[derive(Default)]
struct SubscriptionIndex {
    by_id: HashMap<String, UserSubscription>,
    by_user: HashMap<String, HashSet<String>>,
    holds: HashMap<String, Vec<SubscriptionHold>>,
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
        let keys = self.store.list("usersub:")?;
        let mut loaded = SubscriptionIndex::default();
        for key in &keys {
            match self.store.get::<StoredSubscription>(key) {
                Ok(Some(record)) => {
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
        *index = loaded;
        Ok(())
    }

    fn persist(&self, sub: &UserSubscription, holds: &[SubscriptionHold]) -> Result<()> {
        self.store.put(
            &format!("usersub:{}", sub.id),
            &StoredSubscription {
                subscription: sub.clone(),
                pending_holds: holds.to_vec(),
            },
        )
    }

    fn commit_snapshot(
        &self,
        index: &mut SubscriptionIndex,
        sub: UserSubscription,
        holds: Vec<SubscriptionHold>,
    ) -> Result<()> {
        self.persist(&sub, &holds)?;
        if holds.is_empty() {
            index.holds.remove(&sub.id);
        } else {
            index.holds.insert(sub.id.clone(), holds);
        }
        index.insert(sub);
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

    /// 用户的活跃订阅（动态判断过期，end_time 升序——优先消耗快到期的）
    pub fn find_active(&self, user_id: &str, now: i64) -> Vec<UserSubscription> {
        let mut subs: Vec<UserSubscription> = self
            .index
            .read()
            .for_user(user_id)
            .filter(|s| s.is_active_at(now))
            .cloned()
            .collect();
        subs.sort_by(|a, b| a.end_time.cmp(&b.end_time).then(a.id.cmp(&b.id)));
        subs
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
    pub fn try_charge(&self, id: &str, amount: i64) -> bool {
        amount <= 0 || self.charge_or_hold(id, amount, None).unwrap_or(false)
    }

    /// The returned ID identifies this request's hold, not another equal-sized hold.
    pub fn try_reserve(&self, id: &str, amount: i64) -> Result<Option<String>> {
        if amount <= 0 {
            return Ok(None);
        }
        let hold_id = uuid::Uuid::new_v4().to_string();
        Ok(self
            .charge_or_hold(id, amount, Some(hold_id.clone()))?
            .then_some(hold_id))
    }

    fn charge_or_hold(&self, id: &str, amount: i64, hold_id: Option<String>) -> Result<bool> {
        let now = chrono::Utc::now().timestamp();
        let mut index = self.index.write();
        let Some(mut sub) = index.by_id.get(id).cloned() else {
            return Ok(false);
        };
        if !sub.is_active_at(now) {
            return Ok(false);
        }
        let Some(used) = sub.amount_used.max(0).checked_add(amount) else {
            return Ok(false);
        };
        if sub.amount_total > 0 && used > sub.amount_total {
            return Ok(false);
        }
        let mut holds = index.holds.get(id).cloned().unwrap_or_default();
        let is_hold = hold_id.is_some();
        if let Some(hold_id) = hold_id {
            holds.push(SubscriptionHold {
                id: hold_id,
                amount,
                cycle: sub.last_reset_time,
                created_at: now,
            });
        }
        sub.amount_used = used;
        sub.updated_at = now;
        if is_hold {
            // A persistence failure is not insufficient quota. Never fall
            // back to wallet based on a storage error during reservation.
            self.commit_snapshot(&mut index, sub, holds)?;
        } else {
            // Preserve the legacy direct-charge outcome; this older path has
            // already served the request and cannot signal an admission error.
            if let Err(error) = self.persist(&sub, &holds) {
                tracing::error!(subscription_id = id, %error, "Subscription direct debit was not persisted");
            }
            index.insert(sub);
        }
        Ok(true)
    }

    /// Settle only the matching hold, at most once, without altering wallet policy.
    pub fn settle(&self, id: &str, hold_id: &str, actual: i64) {
        self.finish_hold(id, hold_id, actual.max(0));
    }

    /// Cancel only this request's hold. A duplicate or stale ID is a no-op.
    pub fn release(&self, id: &str, hold_id: &str) {
        self.finish_hold(id, hold_id, 0);
    }

    fn finish_hold(&self, id: &str, hold_id: &str, actual: i64) {
        let mut index = self.index.write();
        let Some(mut sub) = index.by_id.get(id).cloned() else {
            return;
        };
        let mut holds = index.holds.get(id).cloned().unwrap_or_default();
        let Some(position) = holds.iter().position(|hold| hold.id == hold_id) else {
            return;
        };
        let hold = holds.remove(position);
        let release = if hold.cycle == sub.last_reset_time {
            hold.amount.max(0).min(sub.amount_used.max(0))
        } else {
            // The old cycle was already cleared. Do not subtract any of the
            // new cycle's usage; keep the existing actual-charge timing.
            0
        };
        sub.amount_used = sub
            .amount_used
            .max(0)
            .saturating_sub(release)
            .saturating_add(actual);
        if sub.amount_total > 0 {
            sub.amount_used = sub.amount_used.min(sub.amount_total);
        }
        sub.updated_at = chrono::Utc::now().timestamp();
        if let Err(error) = self.commit_snapshot(&mut index, sub, holds) {
            // The persisted hold remains identifiable after a restart. Do not
            // silently make it disappear or invent a refund.
            tracing::error!(
                subscription_id = id,
                reservation_id = hold_id,
                %error,
                "Subscription hold remains pending after terminal write failed"
            );
        }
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
        save: impl FnOnce(&UserSubscription, &[SubscriptionHold]) -> Result<()>,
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
        save(&next, holds)?;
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
            |sub, holds| self.persist(sub, holds),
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
            |sub, holds| self.persist(sub, holds),
        )
    }
}

/// 订阅结束（到期/取消）后的用户分组回退（对齐 new-api
/// downgradeUserGroupForSubscriptionTx）。
///
/// 规则：
/// 1. 显式 downgrade_group 优先；否则仅在当前分组仍是升级分组时回退到
///    购买前分组（prev_user_group）。
/// 2. 用户还有其他活跃的升级订阅时不回退（保持最高权益）。
///
/// 返回回退到的分组名（空 = 无回退）。
pub fn downgrade_user_group(
    user_store: &UserStore,
    sub_store: &SubscriptionStore,
    sub: &UserSubscription,
    now: i64,
) -> Result<String> {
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
        Some(u) => u.group.clone(),
        None => return Ok(String::new()),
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
    user_store.update(&sub.user_id, |u| u.group = target.clone())?;
    Ok(target)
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
                downgrade_group: String::new(),
                allow_wallet_overflow: true,
                billing_mode: String::new(),
                created_at: now,
                updated_at: now,
            })
            .unwrap()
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
        assert!(s.try_charge(&sub.id, 1_000_000));
        // 过期后拒绝扣减
        let mut expired = s.get(&sub.id).unwrap();
        expired.end_time = chrono::Utc::now().timestamp() - 1;
        s.create(expired).unwrap();
        assert!(!s.try_charge(&sub.id, 1));
    }

    #[test]
    fn find_active_orders_by_end_time() {
        let s = sub_store();
        let now = chrono::Utc::now().timestamp();
        let early = active_sub(&s, 0, 600);
        let late = active_sub(&s, 0, 3600);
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
            |candidate, _| {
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
}
