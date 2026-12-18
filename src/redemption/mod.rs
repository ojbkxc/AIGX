//! 兑换码/充值码系统 — 批量生成、兑换入账。
//!
//! 参照 new-api model/redemption.go 的 Redemption 模型：
//! Key（兑换码）/Status（1=未使用,2=已使用,3=禁用）/Name/Quota/CreatedTime/RedeemedTime/
//! UsedUserId/ExpiredTime。
//!
//! 持久化使用 FileStore KV：key 前缀 `redemption:{id}`，并维护 `redemption:code:{code}` → id 索引。

use parking_lot::RwLock;
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::storage::FileStore;

// ── Redemption ─────────────────────────────────────────────────────

/// 兑换码状态。
pub const STATUS_UNUSED: i32 = 1;
pub const STATUS_USED: i32 = 2;
#[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
pub const STATUS_DISABLED: i32 = 3;

/// 兑换码记录。
///
/// 参照 new-api Redemption。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Redemption {
    /// 唯一 ID（uuid）
    pub id: String,
    /// 兑换码（用户输入）
    pub code: String,
    /// 名称（备注）
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    /// 面额（配额单位）
    #[serde(default = "default_quota")]
    pub quota: i64,
    /// 状态：1=未使用, 2=已使用, 3=禁用
    #[serde(default = "default_status")]
    pub status: i32,
    /// 使用者用户 ID
    #[serde(default)]
    pub used_by: Option<String>,
    /// 兑换时间
    #[serde(default)]
    pub used_at: Option<i64>,
    /// Hidden from the default administrative list without removing the claim.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    /// None denotes a legacy record; never try to re-credit an old used code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claim_state: Option<ClaimState>,
    /// 创建时间
    #[serde(default)]
    pub created_at: i64,
    /// 过期时间（0=永不过期）
    #[serde(default)]
    pub expires_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ClaimState {
    Pending,
    Posted,
}

#[derive(Debug)]
pub(crate) struct InvalidRedemption(&'static str);

#[derive(Debug)]
pub(crate) struct SubscriptionClaimConflict;

impl std::fmt::Display for SubscriptionClaimConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("还有未完成的订阅操作，请先重试原订单或兑换码")
    }
}

impl std::error::Error for SubscriptionClaimConflict {}

impl std::fmt::Display for InvalidRedemption {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for InvalidRedemption {}

fn default_quota() -> i64 {
    100
}

fn default_status() -> i32 {
    STATUS_UNUSED
}

impl Redemption {
    pub fn new(
        code: impl Into<String>,
        quota: i64,
        name: impl Into<String>,
        expires_at: i64,
    ) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            code: code.into(),
            name: name.into(),
            batch_id: None,
            recipient_id: None,
            plan_id: None,
            quota,
            status: STATUS_UNUSED,
            used_by: None,
            used_at: None,
            archived_at: None,
            claim_state: None,
            created_at: chrono::Utc::now().timestamp(),
            expires_at,
        }
    }

    /// 是否可兑换（未使用 + 未禁用 + 未过期）
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn is_redeemable(&self) -> bool {
        if self.status != STATUS_UNUSED {
            return false;
        }
        if self.expires_at > 0 && chrono::Utc::now().timestamp() >= self.expires_at {
            return false;
        }
        true
    }

    /// 是否已过期
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn is_expired(&self) -> bool {
        self.expires_at > 0 && chrono::Utc::now().timestamp() >= self.expires_at
    }

    /// 状态文本
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn status_text(&self) -> &'static str {
        match self.status {
            STATUS_UNUSED => {
                if self.is_expired() {
                    "expired"
                } else {
                    "unused"
                }
            }
            STATUS_USED if self.claim_state == Some(ClaimState::Pending) => "pending",
            STATUS_USED => "used",
            STATUS_DISABLED => "disabled",
            _ => "unknown",
        }
    }
}

// ── RedemptionStore ────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct IssueSpec {
    pub count: usize,
    pub quota: i64,
    pub name: String,
    pub expires_at: i64,
    pub recipient_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
}

// Store the exact set of IDs before issuing the first voucher. A retry after a
// partial JSON write resumes those IDs. No second copy of a code is retained.
#[derive(Clone, Serialize, Deserialize)]
struct IssueReceipt {
    #[serde(default)]
    plan: Option<crate::plan::Plan>,
    spec: IssueSpec,
    ids: Vec<String>,
    complete: bool,
}

/// 兑换码存储。
///
/// key 格式：
/// - `redemption:{id}` — 兑换码记录
/// - `redemption_code:{code}` — code → id 索引（用于按 code 快速查找）
pub struct RedemptionStore {
    store: Arc<FileStore>,
    by_id: RwLock<HashMap<String, Redemption>>,
    by_code: RwLock<HashMap<String, String>>, // code -> id
    pending_subscription_by_user: RwLock<HashMap<String, HashSet<String>>>,
}

impl RedemptionStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_id: RwLock::new(HashMap::new()),
            by_code: RwLock::new(HashMap::new()),
            pending_subscription_by_user: RwLock::new(HashMap::new()),
        };
        let _ = s.load();
        s
    }

    pub fn load(&self) -> anyhow::Result<()> {
        let keys = self.store.list("redemption:")?;
        let mut by_id = self.by_id.write();
        let mut by_code = self.by_code.write();
        let mut pending = self.pending_subscription_by_user.write();
        by_id.clear();
        by_code.clear();
        pending.clear();
        for key in &keys {
            if let Some(r) = self.store.get::<Redemption>(key)? {
                Self::index_subscription_claim(&mut pending, &r);
                by_id.insert(r.id.clone(), r.clone());
                by_code.insert(r.code.clone(), r.id.clone());
            }
        }
        Ok(())
    }

    /// 生成随机兑换码（16 位大写字母数字，去除易混淆字符 0/O/1/I）
    pub fn generate_code() -> String {
        const CHARSET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        let mut rng = rand::thread_rng();
        (0..16)
            .map(|_| {
                let idx = rng.gen_range(0..CHARSET.len());
                CHARSET[idx] as char
            })
            .collect()
    }

    #[cfg(test)]
    pub fn batch_generate(
        &self,
        count: usize,
        quota: i64,
        name: &str,
        expires_at: i64,
    ) -> anyhow::Result<Vec<Redemption>> {
        Ok(self
            .issue(
                uuid::Uuid::new_v4(),
                IssueSpec {
                    count,
                    quota,
                    name: name.into(),
                    expires_at,
                    recipient_id: None,
                    plan_id: None,
                },
            )?
            .0)
    }

    pub(crate) fn plan_for_claim(&self, claim: &Redemption) -> anyhow::Result<crate::plan::Plan> {
        let batch = claim
            .batch_id
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("missing batch"))?;
        let saved = self
            .store
            .get::<IssueReceipt>(&format!("redemption_batch:{batch}"))?
            .ok_or_else(|| anyhow::anyhow!("missing receipt"))?;
        saved
            .plan
            .filter(|p| Some(&p.id) == claim.plan_id.as_ref() && saved.ids.contains(&claim.id))
            .ok_or_else(|| anyhow::anyhow!("subscription receipt mismatch"))
    }

    #[cfg(test)]
    fn issue(
        &self,
        operation: uuid::Uuid,
        spec: IssueSpec,
    ) -> anyhow::Result<(Vec<Redemption>, bool)> {
        self.issue_batch(operation, spec, None)
    }

    pub(crate) fn issue_batch(
        &self,
        operation: uuid::Uuid,
        spec: IssueSpec,
        plan: Option<crate::plan::Plan>,
    ) -> anyhow::Result<(Vec<Redemption>, bool)> {
        anyhow::ensure!(spec.count > 0, "count must be positive");
        anyhow::ensure!(
            if spec.plan_id.is_some() {
                spec.quota == 0
            } else {
                spec.quota > 0
            },
            "choose quota or subscription"
        );
        let batch_id = operation.to_string();
        let receipt_key = format!("redemption_batch:{batch_id}");
        let mut by_id = self.by_id.write();
        let mut by_code = self.by_code.write();
        let mut receipt = self
            .store
            .mutate::<IssueReceipt, _>(&receipt_key, move |previous| {
                if let Some(previous) = previous {
                    anyhow::ensure!(previous.spec == spec, "batch parameters changed");
                    return Ok(previous);
                }
                if let Some(id) = &spec.plan_id {
                    let snapshot = plan
                        .as_ref()
                        .filter(|p| p.enabled && p.is_subscription() && p.id == *id)
                        .ok_or_else(|| anyhow::anyhow!("subscription unavailable"))?;
                    crate::plan::subscription::calc_plan_end(
                        chrono::Utc::now().timestamp(),
                        snapshot,
                    )?;
                }
                let mut ids = Vec::new();
                ids.try_reserve_exact(spec.count)?;
                ids.extend((0..spec.count).map(|_| uuid::Uuid::new_v4().to_string()));
                Ok(IssueReceipt {
                    plan,
                    spec,
                    ids,
                    complete: false,
                })
            })?;
        let replayed = receipt.complete;
        let mut generated = Vec::with_capacity(receipt.ids.len());
        for id in &receipt.ids {
            let key = format!("redemption:{id}");
            let row = if let Some(existing) = self.store.get::<Redemption>(&key)? {
                existing
            } else {
                anyhow::ensure!(!replayed, "a code in this batch has been deleted");
                let code = (0..100)
                    .map(|_| Self::generate_code())
                    .find(|code| !by_code.contains_key(code))
                    .ok_or_else(|| anyhow::anyhow!("failed to generate unique code"))?;
                let spec = &receipt.spec;
                let mut row = Redemption::new(code, spec.quota, &spec.name, spec.expires_at);
                row.id.clone_from(id);
                row.batch_id = Some(batch_id.clone());
                row.recipient_id.clone_from(&spec.recipient_id);
                row.plan_id.clone_from(&spec.plan_id);
                anyhow::ensure!(
                    self.store.put_if_absent(&key, &row)?,
                    "concurrent issue in progress"
                );
                row
            };
            anyhow::ensure!(
                row.batch_id.as_ref() == Some(&batch_id) && row.archived_at.is_none(),
                "batch is no longer available"
            );
            if !replayed {
                self.store
                    .put(&format!("redemption_code:{}", row.code), id)?;
            }
            by_id.insert(id.clone(), row.clone());
            by_code.insert(row.code.clone(), id.clone());
            generated.push(row);
        }
        if !replayed {
            receipt.complete = true;
            self.store.put(&receipt_key, &receipt)?;
        }
        Ok((generated, replayed))
    }

    /// Administrative list ordered newest first, with a stable tie breaker.
    pub fn list(&self, archived: bool) -> Vec<Redemption> {
        let mut all: Vec<Redemption> = self
            .by_id
            .read()
            .values()
            .filter(|r| r.archived_at.is_some() == archived)
            .cloned()
            .collect();
        all.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        all
    }

    #[cfg(test)]
    pub fn list_paged(&self, page: usize, size: usize, archived: bool) -> (Vec<Redemption>, usize) {
        let all = self.list(archived);
        let total = all.len();
        let size = size.max(1);
        let start = page.saturating_sub(1).saturating_mul(size);
        (all.into_iter().skip(start).take(size).collect(), total)
    }

    pub(crate) fn retention(&self) -> anyhow::Result<u32> {
        Ok(self.store.get("redemption_policy:days")?.unwrap_or(0))
    }

    pub(crate) fn set_retention(&self, days: u32) -> anyhow::Result<()> {
        anyhow::ensure!(matches!(days, 0 | 7 | 30 | 90), "invalid retention");
        self.store.put("redemption_policy:days", &days)
    }

    pub(crate) fn auto_archive(&self) -> anyhow::Result<(usize, usize)> {
        match self.retention()? {
            days @ (7 | 30 | 90) => Ok(self.archive(true, true, days)),
            _ => Ok((0, 0)),
        }
    }

    #[cfg(test)]
    pub fn archive_used(&self) -> (usize, usize) {
        self.archive(true, false, 0)
    }

    /// Keep claims and indexes. An automatic run needs a known completion
    /// date, so legacy claims without a date are eligible only manually.
    pub(crate) fn archive(&self, used: bool, expired: bool, days: u32) -> (usize, usize) {
        let now = chrono::Utc::now().timestamp();
        let cutoff = now - i64::from(days) * 86400;
        let eligible = move |row: &Redemption| {
            if row.archived_at.is_some() || row.claim_state == Some(ClaimState::Pending) {
                return false;
            }
            (used
                && row.status == STATUS_USED
                && (days == 0 || row.used_at.is_some_and(|at| at > 0 && at <= cutoff)))
                || (expired
                    && row.status == STATUS_UNUSED
                    && row.expires_at > 0
                    && row.expires_at <= cutoff)
        };
        let candidates: Vec<String> = self
            .by_id
            .read()
            .values()
            .filter(|row| eligible(row))
            .map(|row| row.id.clone())
            .collect();
        let mut archived = 0;
        let mut failed = 0;
        for id in candidates {
            // Give live redemptions a chance to acquire the writer between rows.
            // Recheck on every write: another archive may have got here first.
            let mut by_id = self.by_id.write();
            let Some(row) = by_id.get_mut(&id).filter(|row| eligible(row)) else {
                continue;
            };
            let saved = self.store.mutate::<Redemption, _>(
                &format!("redemption:{}", row.id),
                move |existing| {
                    let mut current =
                        existing.ok_or_else(|| anyhow::anyhow!("missing redemption"))?;
                    anyhow::ensure!(eligible(&current), "redemption changed during archive");
                    current.archived_at = Some(now);
                    Ok(current)
                },
            );
            match saved {
                Ok(next) => {
                    *row = next;
                    archived += 1;
                }
                Err(error) => {
                    tracing::warn!(%error, "Could not archive a completed redemption");
                    failed += 1;
                }
            }
        }
        (archived, failed)
    }

    /// 按 code 查找
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn get_by_code(&self, code: &str) -> Option<Redemption> {
        let id = self.by_code.read().get(code)?.clone();
        self.by_id.read().get(&id).cloned()
    }

    /// 删除未使用的兑换码。
    ///
    /// 已使用的兑换码不允许删除（保留审计轨迹）。
    pub fn delete(&self, id: &str) -> anyhow::Result<()> {
        let mut by_id = self.by_id.write();
        let r = by_id
            .get(id)
            .ok_or_else(|| anyhow::anyhow!("redemption not found"))?;
        if r.status == STATUS_USED || r.archived_at.is_some() {
            anyhow::bail!("cannot delete used redemption");
        }
        if let Some(batch) = &r.batch_id {
            anyhow::ensure!(
                self.store
                    .get::<IssueReceipt>(&format!("redemption_batch:{batch}"))?
                    .is_none_or(|receipt| receipt.complete),
                "batch issue still in progress"
            );
        }
        self.store.delete(&format!("redemption:{}", r.id))?;
        self.store.delete(&format!("redemption_code:{}", r.code))?;
        self.by_code.write().remove(&r.code);
        by_id.remove(id);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn claim_for_wallet(&self, code: &str, user_id: &str) -> anyhow::Result<Redemption> {
        self.claim_for_wallet_with_policy(code, user_id, false, |_| Ok(()))
    }

    pub(crate) fn has_pending_subscription_claim(&self, user_id: &str) -> bool {
        self.pending_subscription_by_user
            .read()
            .contains_key(user_id)
    }

    fn index_subscription_claim(index: &mut HashMap<String, HashSet<String>>, claim: &Redemption) {
        let Some(user_id) = claim.used_by.as_ref().filter(|_| claim.plan_id.is_some()) else {
            return;
        };
        if claim.status == STATUS_USED && claim.claim_state == Some(ClaimState::Pending) {
            index
                .entry(user_id.clone())
                .or_default()
                .insert(claim.id.clone());
        } else if let std::collections::hash_map::Entry::Occupied(mut entry) =
            index.entry(user_id.clone())
        {
            entry.get_mut().remove(&claim.id);
            if entry.get().is_empty() {
                entry.remove();
            }
        }
    }

    /// The caller holds the shared per-account subscription lock. Reject new
    /// conflicting claims before burning the code; always allow original replays.
    pub(crate) fn claim_for_wallet_with_policy(
        &self,
        code: &str,
        user_id: &str,
        wallet_purchase_pending: bool,
        check_new_plan: impl FnOnce(&crate::plan::Plan) -> anyhow::Result<()>,
    ) -> anyhow::Result<Redemption> {
        let mut by_id = self.by_id.write();
        let id = self
            .by_code
            .read()
            .get(code)
            .cloned()
            .ok_or(InvalidRedemption("invalid redemption code"))?;
        let key = format!("redemption:{id}");
        let owner = user_id.to_owned();
        let code = code.to_owned();
        let candidate = by_id
            .get(&id)
            .ok_or(InvalidRedemption("invalid redemption code"))?;
        let linkage = (candidate.plan_id.clone(), candidate.batch_id.clone());
        let has_other_claim = linkage.0.is_some()
            && self
                .pending_subscription_by_user
                .read()
                .get(user_id)
                .is_some_and(|claims| !claims.contains(&id) || claims.len() > 1);
        if candidate.plan_id.is_some()
            && candidate.status == STATUS_UNUSED
            && candidate.archived_at.is_none()
            && !candidate.is_expired()
            && candidate
                .recipient_id
                .as_deref()
                .is_none_or(|id| id == user_id)
            && !wallet_purchase_pending
            && !has_other_claim
        {
            // Validate the immutable issuance receipt outside the store mutation
            // (which can hold a database write lock). Pin the same linkage below.
            let plan = self.plan_for_claim(candidate)?;
            check_new_plan(&plan)?;
        }
        let saved = self.store.mutate::<Redemption, _>(&key, move |current| {
            let mut claim = current.ok_or(InvalidRedemption("invalid redemption code"))?;
            anyhow::ensure!(
                claim.code == code && claim.recipient_id.as_ref().is_none_or(|id| id == &owner),
                InvalidRedemption("invalid redemption code")
            );
            if claim.status == STATUS_USED
                && claim.claim_state.is_some()
                && claim.used_by.as_deref() == Some(owner.as_str())
            {
                return Ok(claim);
            }
            anyhow::ensure!(
                claim.status == STATUS_UNUSED && claim.archived_at.is_none(),
                InvalidRedemption("redemption code already used or disabled")
            );
            let now = chrono::Utc::now().timestamp();
            anyhow::ensure!(
                claim.expires_at <= 0 || now < claim.expires_at,
                InvalidRedemption("redemption code expired")
            );
            anyhow::ensure!(
                claim.quota > 0 || (claim.quota == 0 && claim.plan_id.is_some()),
                InvalidRedemption("invalid redemption amount")
            );
            anyhow::ensure!(
                (&claim.plan_id, &claim.batch_id) == (&linkage.0, &linkage.1),
                InvalidRedemption("redemption code changed; retry")
            );
            anyhow::ensure!(
                claim.plan_id.is_none() || (!wallet_purchase_pending && !has_other_claim),
                SubscriptionClaimConflict
            );
            claim.status = STATUS_USED;
            claim.used_by = Some(owner);
            claim.claim_state = Some(ClaimState::Pending);
            Ok(claim)
        })?;
        Self::index_subscription_claim(&mut self.pending_subscription_by_user.write(), &saved);
        by_id.insert(id, saved.clone());
        Ok(saved)
    }

    pub(crate) fn complete_wallet_claim(&self, id: &str, owner: &str) -> anyhow::Result<bool> {
        let mut by_id = self.by_id.write();
        let owner = owner.to_owned();
        let key = format!("redemption:{id}");
        let finalized = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let did_finalize = finalized.clone();
        let saved = self.store.mutate::<Redemption, _>(&key, move |current| {
            let mut claim = current.ok_or_else(|| anyhow::anyhow!("claim not found"))?;
            anyhow::ensure!(
                claim.status == STATUS_USED
                    && claim.claim_state.is_some()
                    && claim.used_by.as_deref() == Some(owner.as_str()),
                "redemption claim changed"
            );
            if claim.claim_state == Some(ClaimState::Pending) {
                did_finalize.store(true, std::sync::atomic::Ordering::Relaxed);
                claim.claim_state = Some(ClaimState::Posted);
                claim.used_at = Some(chrono::Utc::now().timestamp());
            }
            Ok(claim)
        })?;
        Self::index_subscription_claim(&mut self.pending_subscription_by_user.write(), &saved);
        by_id.insert(id.to_owned(), saved);
        Ok(finalized.load(std::sync::atomic::Ordering::Relaxed))
    }

    pub(crate) fn wallet_claim_posted(claim: &Redemption) -> bool {
        claim.claim_state == Some(ClaimState::Posted)
    }

    /// Legacy writer retained only for pre-migration fixtures.
    #[cfg(test)]
    pub fn redeem(&self, code: &str, user_id: &str) -> anyhow::Result<i64> {
        let mut by_id = self.by_id.write();
        let r = by_id
            .get_mut(
                self.by_code
                    .read()
                    .get(code)
                    .ok_or_else(|| anyhow::anyhow!("invalid redemption code"))?,
            )
            .ok_or_else(|| anyhow::anyhow!("redemption not found"))?;
        if r.status != STATUS_UNUSED {
            anyhow::bail!("redemption code already used or disabled");
        }
        if r.expires_at > 0 && chrono::Utc::now().timestamp() >= r.expires_at {
            anyhow::bail!("redemption code expired");
        }
        let quota = r.quota;
        r.status = STATUS_USED;
        r.used_by = Some(user_id.to_string());
        r.used_at = Some(chrono::Utc::now().timestamp());
        let snapshot = r.clone();
        drop(by_id);
        if let Err(e) = self
            .store
            .put(&format!("redemption:{}", snapshot.id), &snapshot)
        {
            tracing::error!("Failed to persist redemption {} redeem: {}", snapshot.id, e);
        }
        Ok(quota)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> RedemptionStore {
        RedemptionStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn claim_recovers_after_restarts_before_and_after_wallet_credit() {
        use crate::user::{Role, UserStore};
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_owned()));
        let codes = RedemptionStore::new(storage.clone());
        let user_store = UserStore::new(storage.clone());
        let user = user_store
            .create("redeem@test.com", "test", Role::User, 10)
            .unwrap();
        let code = codes.batch_generate(1, 50, "test", 0).unwrap().remove(0);
        let pinned = codes.claim_for_wallet(&code.code, &user.id).unwrap();
        assert_eq!(pinned.id, code.id);
        assert!(codes.claim_for_wallet(&code.code, "other-user").is_err());
        assert!(codes.delete(&code.id).is_err());
        drop(codes);
        let codes = RedemptionStore::new(storage.clone());
        codes.load().unwrap();
        assert_eq!(
            codes.claim_for_wallet(&code.code, &user.id).unwrap().id,
            pinned.id
        );
        assert_eq!(
            user_store
                .credit_redemption_once(&user.id, &pinned.id, 50)
                .unwrap(),
            50
        );
        drop(user_store);
        drop(codes);
        let codes = RedemptionStore::new(storage.clone());
        codes.load().unwrap();
        let user_store = UserStore::new(storage);
        user_store.load().unwrap();
        let pending = codes.claim_for_wallet(&code.code, &user.id).unwrap();
        assert!(!RedemptionStore::wallet_claim_posted(&pending));
        assert_eq!(
            user_store
                .credit_redemption_once(&user.id, &pinned.id, 50)
                .unwrap(),
            50
        );
        assert!(codes.complete_wallet_claim(&pinned.id, &user.id).unwrap());
        assert!(!codes.complete_wallet_claim(&pinned.id, &user.id).unwrap());
        assert_eq!(user_store.get_by_id(&user.id).unwrap().quota, 60);
    }

    #[test]
    fn legacy_used_code_is_not_a_recoverable_claim() {
        let s = store();
        let code = s.batch_generate(1, 50, "legacy", 0).unwrap().remove(0);
        s.redeem(&code.code, "user").unwrap();
        assert!(s.claim_for_wallet(&code.code, "user").is_err());
    }

    #[test]
    fn subscription_voucher_pins_the_issued_plan_without_wallet_value() {
        let dir = TempDir::new().unwrap();
        let store = RedemptionStore::new(Arc::new(FileStore::new(dir.path().to_owned())));
        let plan: crate::plan::Plan = serde_json::from_value(serde_json::json!({
            "id": "p1", "name": "Plus", "plan_type": "subscription", "enabled": true,
            "duration_unit": "day", "duration_value": 10, "total_amount": 123, "created_at": 1, "updated_at": 1
        })).unwrap();
        let spec = IssueSpec {
            count: 1,
            quota: 0,
            name: "reward".into(),
            expires_at: 0,
            recipient_id: None,
            plan_id: Some(plan.id.clone()),
        };
        let op = uuid::Uuid::new_v4();
        let (codes, _) = store.issue_batch(op, spec.clone(), Some(plan)).unwrap();
        let claim = store.claim_for_wallet(&codes[0].code, "owner").unwrap();
        assert_eq!(claim.quota, 0);
        assert_eq!(store.plan_for_claim(&claim).unwrap().total_amount, 123);
        assert!(store.issue_batch(op, spec, None).unwrap().1);
    }

    #[test]
    fn pending_subscription_operations_do_not_consume_another_plan_voucher() {
        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_owned()));
        let store = RedemptionStore::new(db.clone());
        let plan: crate::plan::Plan = serde_json::from_value(serde_json::json!({
            "id": "p1", "name": "Plus", "plan_type": "subscription", "enabled": true,
            "duration_unit": "day", "duration_value": 30, "total_amount": 6000,
            "created_at": 1, "updated_at": 1
        }))
        .unwrap();
        let spec = IssueSpec {
            count: 2,
            quota: 0,
            name: "members".into(),
            expires_at: 0,
            recipient_id: None,
            plan_id: Some(plan.id.clone()),
        };
        let (codes, _) = store
            .issue_batch(uuid::Uuid::new_v4(), spec.clone(), Some(plan.clone()))
            .unwrap();
        let mut pro = plan;
        pro.id = "p2".into();
        pro.name = "Pro".into();
        pro.total_amount = 12_000;
        let pro_spec = IssueSpec {
            count: 1,
            plan_id: Some(pro.id.clone()),
            ..spec
        };
        let (pro_codes, _) = store
            .issue_batch(uuid::Uuid::new_v4(), pro_spec, Some(pro))
            .unwrap();
        let first = &codes[0];
        let second = &codes[1];
        let third = &pro_codes[0];
        let error = store
            .claim_for_wallet_with_policy(&first.code, "owner", true, |_| Ok(()))
            .unwrap_err();
        assert!(error.is::<SubscriptionClaimConflict>());
        assert!(!store.has_pending_subscription_claim("owner"));
        let blocked = store
            .claim_for_wallet_with_policy(&first.code, "owner", false, |_| {
                Err(crate::plan::subscription::PlanAdmissionBlocked::InUse.into())
            })
            .unwrap_err();
        assert!(blocked.is::<crate::plan::subscription::PlanAdmissionBlocked>());
        assert!(!store.has_pending_subscription_claim("owner"));
        store.claim_for_wallet(&first.code, "owner").unwrap();
        assert!(store.has_pending_subscription_claim("owner"));
        assert!(!store.has_pending_subscription_claim("another"));

        let wallet_only = store.batch_generate(1, 10, "wallet", 0).unwrap().remove(0);
        assert!(store
            .claim_for_wallet_with_policy(&wallet_only.code, "owner", true, |_| Ok(()))
            .is_ok());
        drop(store);
        let store = RedemptionStore::new(db);
        store.load().unwrap();
        assert!(store.has_pending_subscription_claim("owner"));
        let error = store.claim_for_wallet(&second.code, "owner").unwrap_err();
        assert!(error.is::<SubscriptionClaimConflict>());
        let replay = store
            .claim_for_wallet_with_policy(&first.code, "owner", false, |_| {
                panic!("recovery must not use the current admission policy")
            })
            .unwrap();
        assert_eq!(replay.id, first.id);
        assert!(store.complete_wallet_claim(&first.id, "owner").unwrap());
        assert!(!store.has_pending_subscription_claim("owner"));
        let barrier = std::sync::Barrier::new(2);
        let (second_result, third_result) = std::thread::scope(|scope| {
            let second_result = scope.spawn(|| {
                barrier.wait();
                store.claim_for_wallet(&second.code, "owner")
            });
            let third_result = scope.spawn(|| {
                barrier.wait();
                store.claim_for_wallet(&third.code, "owner")
            });
            (second_result.join().unwrap(), third_result.join().unwrap())
        });
        let (winner, unconsumed, conflict) = match (second_result, third_result) {
            (Ok(winner), Err(conflict)) => (winner, third, conflict),
            (Err(conflict), Ok(winner)) => (winner, second, conflict),
            _ => panic!("only one of the concurrent claims can start"),
        };
        assert!(conflict.is::<SubscriptionClaimConflict>());
        assert!(store.complete_wallet_claim(&winner.id, "owner").unwrap());
        assert_eq!(
            store
                .claim_for_wallet(&unconsumed.code, "owner")
                .unwrap()
                .id,
            unconsumed.id
        );
    }

    #[test]
    fn directed_issue_is_replayable_across_restarts_and_never_replaces_deleted_codes() {
        let dir = TempDir::new().unwrap();
        let db = Arc::new(FileStore::new(dir.path().to_owned()));
        let op = uuid::Uuid::new_v4();
        let spec = IssueSpec {
            count: 2,
            quota: 10,
            name: "bonus".into(),
            expires_at: 0,
            recipient_id: Some("owner".to_owned()),
            plan_id: None,
        };
        let (issued, replay) = RedemptionStore::new(db.clone())
            .issue(op, spec.clone())
            .unwrap();
        assert!(!replay);
        let store = RedemptionStore::new(db);
        let (same, replay) = store.issue(op, spec.clone()).unwrap();
        assert!(replay);
        assert_eq!(issued[0].code, same[0].code);
        assert!(store
            .issue(
                op,
                IssueSpec {
                    quota: 11,
                    ..spec.clone()
                }
            )
            .is_err());
        assert!(store.claim_for_wallet(&same[0].code, "other").is_err());
        assert!(store.claim_for_wallet(&same[0].code, "owner").is_ok());
        store.delete(&same[1].id).unwrap();
        assert!(store.issue(op, spec).is_err());
        assert_eq!(store.list(false).len(), 1);
    }

    #[test]
    fn archive_expired_and_retention_keep_live_and_pending_claims() {
        let dir = TempDir::new().unwrap();
        let store = RedemptionStore::new(Arc::new(FileStore::new(dir.path().to_owned())));
        let now = chrono::Utc::now().timestamp();
        let old = store
            .batch_generate(1, 20, "expired", now - 8 * 86400)
            .unwrap()
            .remove(0);
        store.batch_generate(1, 20, "recent", now - 3600).unwrap();
        let live = store.batch_generate(3, 20, "live", 0).unwrap();
        store.claim_for_wallet(&live[0].code, "pending").unwrap();
        store.redeem(&live[1].code, "used").unwrap();
        assert_eq!(store.auto_archive().unwrap(), (0, 0));
        assert!(store.set_retention(1).is_err());
        store.set_retention(7).unwrap();
        assert_eq!(store.auto_archive().unwrap(), (1, 0));
        assert_eq!(store.list(true)[0].id, old.id);
        assert!(store.delete(&old.id).is_err());
        assert_eq!(store.archive(false, true, 0), (1, 0));
        assert_eq!(store.archive(true, true, 0), (1, 0));
        assert_eq!(store.list(false).len(), 2);
        assert_eq!(store.archive(true, true, 0), (0, 0));
    }

    #[test]
    fn archive_preserves_completed_claims_and_skips_pending() {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(FileStore::new(dir.path().to_owned()));
        let store = RedemptionStore::new(storage.clone());
        let codes = store.batch_generate(4, 50, "archive fixture", 0).unwrap();
        let completed = store.claim_for_wallet(&codes[0].code, "owner").unwrap();
        store.complete_wallet_claim(&completed.id, "owner").unwrap();
        store
            .claim_for_wallet(&codes[1].code, "pending-owner")
            .unwrap();
        store.redeem(&codes[2].code, "legacy-owner").unwrap();

        assert_eq!(store.archive_used(), (2, 0));
        assert_eq!(store.archive_used(), (0, 0));
        assert_eq!(store.list_paged(1, 1, false).1, 2);
        assert_eq!(store.list_paged(1, 1, true).1, 2);
        assert!(store.list(false).iter().any(|r| r.id == codes[1].id));
        assert!(store.list(false).iter().any(|r| r.id == codes[3].id));
        drop(store);

        let restarted = RedemptionStore::new(storage);
        restarted.load().unwrap();
        assert_eq!(restarted.list(true).len(), 2);
        assert!(restarted.delete(&codes[0].id).is_err());
        let replay = restarted.claim_for_wallet(&codes[0].code, "owner").unwrap();
        assert!(RedemptionStore::wallet_claim_posted(&replay));
        assert_eq!(replay.id, completed.id);
        assert!(restarted
            .claim_for_wallet(&codes[0].code, "different")
            .is_err());
        assert!(restarted
            .claim_for_wallet(&codes[2].code, "legacy-owner")
            .is_err());
    }

    #[test]
    fn batch_generate_and_list() {
        let s = store();
        let codes = s.batch_generate(5, 100, "test", 0).unwrap();
        assert_eq!(codes.len(), 5);
        assert_eq!(s.list(false).len(), 5);
        // codes 应唯一
        let mut seen = std::collections::HashSet::new();
        for c in &codes {
            assert!(seen.insert(&c.code));
        }
    }

    #[test]
    fn redeem_success() {
        let s = store();
        let codes = s.batch_generate(1, 200, "test", 0).unwrap();
        let code = &codes[0].code;
        let quota = s.redeem(code, "user-1").unwrap();
        assert_eq!(quota, 200);
        let r = s.get_by_code(code).unwrap();
        assert_eq!(r.status, STATUS_USED);
        assert_eq!(r.used_by.as_deref(), Some("user-1"));
    }

    #[test]
    fn redeem_twice_fails() {
        let s = store();
        let codes = s.batch_generate(1, 100, "test", 0).unwrap();
        let code = codes[0].code.clone();
        s.redeem(&code, "user-1").unwrap();
        assert!(s.redeem(&code, "user-2").is_err());
    }

    #[test]
    fn redeem_expired_fails() {
        let s = store();
        let past = chrono::Utc::now().timestamp() - 100;
        let codes = s.batch_generate(1, 100, "test", past).unwrap();
        assert!(s.redeem(&codes[0].code, "user-1").is_err());
    }

    #[test]
    fn delete_unused_only() {
        let s = store();
        let codes = s.batch_generate(2, 100, "test", 0).unwrap();
        s.redeem(&codes[0].code, "u1").unwrap();
        // 已使用不能删
        assert!(s.delete(&codes[0].id).is_err());
        // 未使用可以删
        assert!(s.delete(&codes[1].id).is_ok());
        assert_eq!(s.list(false).len(), 1);
    }
}
