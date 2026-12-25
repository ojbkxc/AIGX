//! 套餐系统 — 按量套餐模板 + 按套餐发放 API Key + 时长订阅（SubscriptionPlan）。
//!
//! 业务模式（参照 cf-ai-gw「key 即套餐」+ new-api SubscriptionPlan 模板化）：
//! 卖家在后台定义套餐模板（名称/售价/额度/有效期天数/分组/模型白名单），
//! 买家付款后卖家按模板一键创建 API Key 交付——key 自带 quota_limit 与
//! expires_at，即「次数/额度 + 有效期」的套餐凭证，无需额外交付实体。
//!
//! plan_type 二分（#85 套餐订阅化，对齐 new-api SubscriptionPlan）：
//! - `once`（默认）：按量模板，走发 key 交付路径；
//! - `subscription`：时长订阅，用户余额购买后生成 UserSubscription
//!   （见 subscription.rs），自带独立配额池/到期时间/分组升降级。
//!
//! 持久化使用 FileStore KV：key 前缀 `plan:{id}`。
//! Token（ApiKey）已有 quota_limit/used_quota/expires_at 字段完整覆盖
//! cf-ai-gw 的 maxCalls/usedCalls/expiresAt 模型，无需 schema 变更。

pub(crate) mod auto_renew;
pub mod subscription;
pub(crate) mod usage_pack;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use crate::storage::FileStore;

/// A direct charge may preserve its legacy in-memory behavior without
/// proving a durable debit. Callers must not retry an unconfirmed charge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DirectChargeOutcome {
    Rejected,
    Confirmed,
    Unconfirmed,
}

/// Customer membership, not a billing multiplier, model group or routing selector.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MembershipTier {
    #[default]
    Default,
    Plus,
    Pro,
}

/// 套餐模板。
///
/// - `quota`：额度上限（配额单位，写入 key 的 quota_limit；0=不限）
/// - `duration_days`：有效期天数（0=永不过期），发 key 时换算为 expires_at
/// - `price`：售价（展示用，单位元；实际收款由卖家线下/支付渠道完成）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plan {
    /// 唯一 ID（uuid）
    pub id: String,
    /// 套餐名称（如「入门包 100 万 tokens」）
    pub name: String,
    /// 售价（元，展示用）
    #[serde(default)]
    pub price: f64,
    /// 额度上限（配额单位；0 = 不限额度）
    #[serde(default)]
    pub quota: i64,
    /// 有效期天数（0 = 永不过期）
    #[serde(default = "default_duration")]
    pub duration_days: i64,
    /// 计费分组（写入 key 的 group，default "default"）
    #[serde(default = "default_group")]
    pub group: String,
    /// 模型白名单（None/空 = 不限）
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    /// 描述（展示用）
    #[serde(default)]
    pub description: String,
    /// 是否上架（false = 停售，仅历史记录可见）
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// 已按此套餐发放的 key 数（发 key 时递增，供卖家对账）
    #[serde(default)]
    pub issued_count: i64,
    // ── 订阅化扩展（#85，对齐 new-api SubscriptionPlan）──────────────────
    /// 套餐类型：once（按量发 key，默认）/ subscription（时长订阅）
    #[serde(default)]
    pub plan_type: String,
    /// 订阅时长单位：year / month / day / hour / custom
    #[serde(default = "default_duration_unit")]
    pub duration_unit: String,
    /// 订阅时长数值（custom 时忽略；必须 > 0）
    #[serde(default = "default_duration_value")]
    pub duration_value: i64,
    /// custom 时长的秒数
    #[serde(default)]
    pub custom_seconds: i64,
    /// 订阅总配额（0 = 不限）
    #[serde(default)]
    pub total_amount: i64,
    /// Explicitly managed membership; legacy plans have no tier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_tier: Option<MembershipTier>,
    /// 订阅配额周期重置：never / daily / weekly / monthly / custom
    #[serde(default = "default_reset_period")]
    pub quota_reset_period: String,
    /// custom 重置周期的秒数
    #[serde(default)]
    pub quota_reset_custom_seconds: i64,
    /// 是否允许余额购买订阅
    #[serde(default = "default_allow_balance_pay")]
    pub allow_balance_pay: bool,
    /// 订阅池耗尽后是否允许回退用户钱包
    #[serde(default = "default_allow_wallet_overflow")]
    pub allow_wallet_overflow: bool,
    /// 每用户最多购买次数（0 = 不限）
    #[serde(default)]
    pub max_purchase_per_user: i64,
    /// Opt-in: a new purchase of this plan requires every previous unexpired
    /// entitlement with the same plan ID to be definitively exhausted.
    #[serde(default, skip_serializing_if = "is_false")]
    pub block_same_plan_overlap: bool,
    /// 购买后升级到的用户分组（空 = 不变）
    #[serde(default)]
    pub upgrade_group: String,
    /// 到期后回退到的分组（空 = 回退购买前分组）
    #[serde(default)]
    pub downgrade_group: String,
    /// 展示排序（升序）
    #[serde(default)]
    pub sort_order: i64,
    /// 订阅计费模式："" / "token"（按 token 量计费，默认）/ "count"
    /// （每次固定扣 `usage.billing_flat_quota` 额度，忽略 token 量）。
    /// 仅 subscription 套餐生效；once 发 key 套餐不受影响。
    #[serde(default)]
    pub billing_mode: String,
    /// 创建时间
    pub created_at: i64,
    /// 更新时间
    #[serde(default)]
    pub updated_at: i64,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn default_duration_unit() -> String {
    "month".to_string()
}

fn default_duration_value() -> i64 {
    1
}

fn default_reset_period() -> String {
    "never".to_string()
}

fn default_allow_balance_pay() -> bool {
    true
}

fn default_allow_wallet_overflow() -> bool {
    true
}

impl Plan {
    /// 是否为时长订阅套餐
    pub fn is_subscription(&self) -> bool {
        self.plan_type == "subscription"
    }

    /// This policy is not a lifetime purchase count and cannot be combined
    /// with a recurring quota reset or a legacy count/unlimited entitlement.
    pub(crate) fn validate_overlap_policy(&self) -> anyhow::Result<()> {
        anyhow::ensure!(
            !self.block_same_plan_overlap
                || (self.is_subscription()
                    && self.price.is_finite()
                    && self.price > 0.0
                    && self.total_amount > 0
                    && self.quota_reset_period == "never"
                    && self.max_purchase_per_user == 0
                    && matches!(self.billing_mode.as_str(), "" | "token")),
            "同档续购限制仅适用于有售价、固定用量额度、不周期重置且无终身限购的订阅套餐"
        );
        Ok(())
    }

    /// 订阅是否按次计费（count = 每次固定扣额度）
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn is_count_billing(&self) -> bool {
        self.billing_mode == "count"
    }
}

fn default_duration() -> i64 {
    30
}

fn default_group() -> String {
    "default".to_string()
}

fn default_enabled() -> bool {
    true
}

impl Plan {
    /// 发 key 时换算过期时间：now + duration_days 天；0 = None（永不过期）
    pub fn compute_expires_at(&self) -> Option<i64> {
        if self.duration_days <= 0 {
            return None;
        }
        Some(chrono::Utc::now().timestamp() + self.duration_days.saturating_mul(86_400))
    }
}

/// 套餐存储。
///
/// key 格式：`plan:{id}` — 套餐模板记录
pub struct PlanStore {
    store: Arc<FileStore>,
    by_id: RwLock<HashMap<String, Plan>>,
}

impl PlanStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_id: RwLock::new(HashMap::new()),
        };
        let _ = s.load();
        s
    }

    pub fn load(&self) -> anyhow::Result<()> {
        let keys = self.store.list("plan:")?;
        let mut by_id = self.by_id.write();
        by_id.clear();
        for key in &keys {
            if let Some(p) = self.store.get::<Plan>(key)? {
                by_id.insert(p.id.clone(), p);
            }
        }
        Ok(())
    }

    fn persist(&self, p: &Plan) -> anyhow::Result<()> {
        self.store.put(&format!("plan:{}", p.id), p)?;
        Ok(())
    }

    /// 创建或更新套餐（按 id upsert）。
    pub fn upsert(&self, p: Plan) -> anyhow::Result<Plan> {
        self.save_plan(p, false)
    }

    /// Old admin clients omit the overlap field. Resolve omission inside the
    /// write lock; another admin can change it after the form was rendered.
    pub(crate) fn upsert_preserving_overlap(&self, p: Plan) -> anyhow::Result<Plan> {
        self.save_plan(p, true)
    }

    fn save_plan(&self, mut p: Plan, preserve_overlap: bool) -> anyhow::Result<Plan> {
        let now = chrono::Utc::now().timestamp();
        let mut by_id = self.by_id.write();
        if preserve_overlap {
            p.block_same_plan_overlap = by_id
                .get(&p.id)
                .is_some_and(|old| old.block_same_plan_overlap);
        }
        p.validate_overlap_policy()?;
        if p.id.is_empty() {
            p.id = uuid::Uuid::new_v4().to_string();
            p.created_at = now;
        } else if let Some(old) = by_id.get(&p.id) {
            // 保留服务端维护字段：发放计数不可被表单覆盖
            p.issued_count = old.issued_count;
            p.created_at = old.created_at;
        }
        p.updated_at = now;
        self.persist(&p)?;
        by_id.insert(p.id.clone(), p.clone());
        Ok(p)
    }

    /// 删除套餐（模板删除不影响已发放的 key）
    pub fn delete(&self, id: &str) -> anyhow::Result<()> {
        let mut by_id = self.by_id.write();
        if !by_id.contains_key(id) {
            anyhow::bail!("plan not found");
        }
        self.store.delete(&format!("plan:{id}"))?;
        by_id.remove(id);
        Ok(())
    }

    pub(crate) fn with_current<R>(&self, id: &str, f: impl FnOnce(Option<&Plan>) -> R) -> R {
        f(self.by_id.read().get(id))
    }

    pub fn get(&self, id: &str) -> Option<Plan> {
        self.by_id.read().get(id).cloned()
    }

    /// 列出所有套餐（按创建时间倒序）
    pub fn list(&self) -> Vec<Plan> {
        let mut all: Vec<Plan> = self.by_id.read().values().cloned().collect();
        all.sort_by_key(|p| std::cmp::Reverse(p.created_at));
        all
    }

    /// 上架的订阅套餐（用户侧购买页，sort_order 升序 + 创建时间倒序）
    pub fn list_subscription_enabled(&self) -> Vec<Plan> {
        let mut all: Vec<Plan> = self
            .by_id
            .read()
            .values()
            .filter(|p| p.enabled && p.is_subscription())
            .cloned()
            .collect();
        all.sort_by(|a, b| {
            a.sort_order
                .cmp(&b.sort_order)
                .then(b.created_at.cmp(&a.created_at))
        });
        all
    }

    /// 按 id 解析出创建 key 的完整选项（发 key 入口的唯一路径）。
    ///
    /// 套餐不存在或已停售返回 None。
    pub fn build_key_options(
        &self,
        plan_id: &str,
        key_name: &str,
    ) -> Option<crate::api::auth::CreateApiKeyOptions> {
        let p = self.get(plan_id)?;
        if !p.enabled {
            return None;
        }
        Some(crate::api::auth::CreateApiKeyOptions {
            name: key_name.to_string(),
            // 套餐 key 不挂用户（cf-ai-gw 模式：key 自带额度，独立交付），
            // 不受用户余额约束，只受自身 quota_limit + expires_at 约束
            user_id: None,
            group: if p.group.is_empty() {
                "default".to_string()
            } else {
                p.group.clone()
            },
            allowed_models: p.allowed_models.clone(),
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: p.compute_expires_at(),
            quota_limit: if p.quota > 0 { Some(p.quota) } else { None },
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        })
    }

    /// 记一次发放（issued_count += 1）
    pub fn record_issue(&self, plan_id: &str) {
        let mut by_id = self.by_id.write();
        if let Some(p) = by_id.get_mut(plan_id) {
            p.issued_count += 1;
            let snapshot = p.clone();
            drop(by_id);
            if let Err(e) = self.persist(&snapshot) {
                tracing::error!("Failed to persist plan {} issue count: {}", snapshot.id, e);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> PlanStore {
        PlanStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    fn sample_plan(name: &str, quota: i64, days: i64) -> Plan {
        Plan {
            id: String::new(),
            name: name.to_string(),
            price: 9.9,
            quota,
            duration_days: days,
            group: "default".to_string(),
            allowed_models: None,
            description: String::new(),
            enabled: true,
            issued_count: 0,
            plan_type: String::new(),
            duration_unit: String::new(),
            duration_value: 0,
            custom_seconds: 0,
            total_amount: 0,
            membership_tier: None,
            quota_reset_period: String::new(),
            quota_reset_custom_seconds: 0,
            allow_balance_pay: true,
            allow_wallet_overflow: true,
            max_purchase_per_user: 0,
            block_same_plan_overlap: false,
            upgrade_group: String::new(),
            downgrade_group: String::new(),
            sort_order: 0,
            created_at: 0,
            updated_at: 0,
            billing_mode: String::new(),
        }
    }

    #[test]
    fn unclassified_plan_preserves_legacy_serialization() {
        let plan = sample_plan("Legacy plan", 100, 30);
        let raw = serde_json::to_value(plan).unwrap();
        assert!(raw.get("membership_tier").is_none());
        assert!(raw.get("block_same_plan_overlap").is_none());
        let loaded: Plan = serde_json::from_value(raw).unwrap();
        assert_eq!(loaded.membership_tier, None);
        assert!(!loaded.block_same_plan_overlap);
    }

    #[test]
    fn overlap_policy_is_opt_in_for_finite_nonresetting_paid_usage_only() {
        let mut plan = sample_plan("Unrestricted legacy", 0, 0);
        assert!(plan.validate_overlap_policy().is_ok());
        plan.block_same_plan_overlap = true;
        assert!(plan.validate_overlap_policy().is_err());
        plan.plan_type = "subscription".into();
        plan.quota_reset_period = "never".into();
        plan.total_amount = 6000;
        assert!(plan.validate_overlap_policy().is_ok());
        let raw = serde_json::to_value(&plan).unwrap();
        assert_eq!(raw["block_same_plan_overlap"], true);
        let store = store();
        let mut stale_form = store.upsert(plan.clone()).unwrap();
        stale_form.block_same_plan_overlap = false;
        let updated = store.upsert_preserving_overlap(stale_form).unwrap();
        assert!(updated.block_same_plan_overlap);
        let mut changed = plan.clone();
        changed.max_purchase_per_user = 1;
        assert!(changed.validate_overlap_policy().is_err());
        let mut changed = plan.clone();
        changed.quota_reset_period = "daily".into();
        assert!(changed.validate_overlap_policy().is_err());
        let mut changed = plan.clone();
        changed.billing_mode = "count".into();
        assert!(changed.validate_overlap_policy().is_err());
        plan.price = 0.0;
        assert!(plan.validate_overlap_policy().is_err());
    }

    #[test]
    fn grouped_renewal_only_for_explicit_usage_plans_with_independent_thirty_day_terms() {
        let now = 1_700_000_000;
        let mut plan = sample_plan("not a tariff identifier", 0, 0);
        plan.plan_type = "subscription".into();
        plan.duration_unit = "day".into();
        plan.duration_value = 14;
        plan.total_amount = 100;
        plan.quota_reset_period = "never".into();
        plan.upgrade_group = "plus".into();
        for id in ["test-plus-usage", "test-pro-usage"] {
            plan.id = id.into();
            assert!(auto_renew::terms(&plan, 200.0, now).is_some());
            for start in [now, now + 7200] {
                assert_eq!(
                    subscription::calc_plan_end(start, &plan).unwrap(),
                    start + 30 * 86_400
                );
            }
        }
        plan.billing_mode = "count".into();
        assert!(auto_renew::terms(&plan, 200.0, now).is_none());
        assert_eq!(
            subscription::calc_plan_end(now, &plan).unwrap(),
            now + 14 * 86_400
        );
        plan.billing_mode.clear();
        plan.id = "unrelated".into();
        assert!(auto_renew::terms(&plan, 200.0, now).is_none());
    }

    #[test]
    fn renewal_revision_ignores_only_membership_label_not_financial_terms() {
        let mut plan = sample_plan("Legacy wallet plan", 0, 0);
        plan.plan_type = "subscription".into();
        plan.duration_unit = "day".into();
        plan.duration_value = 30;
        plan.total_amount = 6000;
        let now = 1_700_000_000;
        let base = auto_renew::terms(&plan, 200.0, now).unwrap();

        plan.membership_tier = Some(MembershipTier::Plus);
        assert_eq!(auto_renew::terms(&plan, 200.0, now), Some(base.clone()));
        assert_ne!(auto_renew::terms(&plan, 201.0, now), Some(base.clone()));

        let mut changed = plan.clone();
        changed.price += 1.0;
        assert_ne!(auto_renew::terms(&changed, 200.0, now), Some(base.clone()));
        let mut changed = plan.clone();
        changed.duration_value += 1;
        assert_ne!(auto_renew::terms(&changed, 200.0, now), Some(base.clone()));
        let mut changed = plan.clone();
        changed.total_amount += 1;
        assert_ne!(auto_renew::terms(&changed, 200.0, now), Some(base.clone()));
        plan.allow_wallet_overflow = false;
        assert_ne!(auto_renew::terms(&plan, 200.0, now), Some(base));
    }

    #[test]
    fn upsert_assigns_id_and_persists() {
        let s = store();
        let p = s.upsert(sample_plan("入门包", 100, 30)).unwrap();
        assert!(!p.id.is_empty());
        assert_eq!(s.list().len(), 1);
        // 重新加载持久化数据
        let s2 = PlanStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )));
        assert!(s2.list().is_empty(), "tempdir 不同实例应独立");
    }

    #[test]
    fn build_key_options_translates_plan() {
        let s = store();
        let p = s.upsert(sample_plan("标准包", 5000, 30)).unwrap();
        let opts = s.build_key_options(&p.id, "买家-张三").unwrap();
        assert_eq!(opts.name, "买家-张三");
        assert_eq!(opts.quota_limit, Some(5000));
        assert!(opts.expires_at.unwrap() > chrono::Utc::now().timestamp());
        assert_eq!(opts.group, "default");
        assert!(opts.user_id.is_none());
    }

    #[test]
    fn build_key_options_unlimited_quota_and_never_expires() {
        let s = store();
        let mut p = sample_plan("不限包", 0, 0);
        p.quota = 0;
        p.duration_days = 0;
        let saved = s.upsert(p).unwrap();
        let opts = s.build_key_options(&saved.id, "x").unwrap();
        assert!(opts.quota_limit.is_none());
        assert!(opts.expires_at.is_none());
    }

    #[test]
    fn build_key_options_rejects_disabled_plan() {
        let s = store();
        let mut p = sample_plan("停售包", 100, 30);
        p.enabled = false;
        let saved = s.upsert(p).unwrap();
        assert!(s.build_key_options(&saved.id, "x").is_none());
    }

    #[test]
    fn issue_count_survives_upsert_and_increments() {
        let s = store();
        let p = s.upsert(sample_plan("计数包", 100, 30)).unwrap();
        s.record_issue(&p.id);
        s.record_issue(&p.id);
        // 编辑套餐（表单不含 issued_count）：保留计数
        let mut edited = s.get(&p.id).unwrap();
        edited.name = "计数包 v2".to_string();
        let saved = s.upsert(edited).unwrap();
        assert_eq!(saved.issued_count, 2);
        s.record_issue(&saved.id);
        assert_eq!(s.get(&saved.id).unwrap().issued_count, 3);
    }

    #[test]
    fn delete_plan() {
        let s = store();
        let p = s.upsert(sample_plan("待删包", 1, 1)).unwrap();
        assert!(s.delete(&p.id).is_ok());
        assert!(s.get(&p.id).is_none());
        assert!(s.delete(&p.id).is_err());
    }

    #[test]
    fn subscription_plan_filter_and_defaults() {
        let s = store();
        let mut sub = sample_plan("月度会员", 0, 0);
        sub.plan_type = "subscription".into();
        sub.sort_order = 1;
        let mut sub2 = sample_plan("年度会员", 0, 0);
        sub2.plan_type = "subscription".into();
        sub2.sort_order = 0;
        // 默认 once 模式的套餐（plan_type 为空）
        s.upsert(sample_plan("按量包", 100, 30)).unwrap();
        s.upsert(sub).unwrap();
        s.upsert(sub2).unwrap();
        let subs = s.list_subscription_enabled();
        assert_eq!(subs.len(), 2, "仅订阅套餐且已上架的入选");
        assert_eq!(subs[0].name, "年度会员", "sort_order 升序");
        assert_eq!(subs[1].name, "月度会员");
    }
}
