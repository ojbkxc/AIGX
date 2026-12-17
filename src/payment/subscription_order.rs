//! 订阅订单存储 — 基于 FileStore 的 SubscriptionOrder 持久化。
//!
//! 与充值单（[`super::order_store`] 的 TopUpOrder，key `order:{trade_no}`）并列：
//! 订阅订单是「用户购订阅」的旁路账本，key `suborder:{order_no}`。
//! 购买成功（`/api/subscription/balance/pay`）后生成一条 status=paid 的记录，
//! 供管理端订单管理页与用户「我的订单」页展示；不改动订阅扣款逻辑本身。

use anyhow::Result;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use crate::storage::FileStore;

/// 订阅订单。
///
/// - `order_type`：new（该用户此前无该套餐活跃订阅）/ renew（续费）/ change（变更，暂保留）
/// - `status`：pending / paid / cancelled / expired
/// - `amount`：订单金额（元，来自 Plan.price）
/// - `period`：订阅周期描述（如「月」/「年」，来自 Plan duration）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubscriptionOrder {
    pub order_no: String,
    pub user_id: String,
    /// new / renew / change
    pub order_type: String,
    pub plan_id: String,
    pub plan_name: String,
    /// 订阅周期描述（如「月」/「年」）
    pub period: String,
    /// 金额（元）
    #[serde(default)]
    pub amount: f64,
    /// pending / paid / cancelled / expired
    #[serde(default = "default_status")]
    pub status: String,
    pub create_time: i64,
    #[serde(default)]
    pub paid_time: Option<i64>,
}

fn default_status() -> String {
    "pending".into()
}

/// 由套餐时长单位/数值生成周期描述（如 month+1 → 「月」，year+2 → 「2年」）。
///
/// 与 `plan::Plan` 的 `duration_unit` 取值对齐（year/month/day/hour/custom）。
pub fn period_from_duration(unit: &str, value: i64) -> String {
    let zh = match unit {
        "year" => "年",
        "month" => "月",
        "day" => "天",
        "hour" => "小时",
        "custom" => "自定义",
        other => {
            if other.is_empty() {
                "月"
            } else {
                other
            }
        }
    };
    if value > 1 {
        format!("{value}{zh}")
    } else {
        zh.to_string()
    }
}

/// 订阅订单存储。
///
/// key 格式：`suborder:{order_no}`。内存 HashMap 索引 + FileStore 持久化。
pub struct SubscriptionOrderStore {
    store: Arc<FileStore>,
    by_no: RwLock<HashMap<String, SubscriptionOrder>>,
}

impl SubscriptionOrderStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_no: RwLock::new(HashMap::new()),
        };
        let _ = s.load();
        s
    }

    pub fn load(&self) -> Result<()> {
        let keys = self.store.list("suborder:")?;
        let mut by_no = self.by_no.write();
        by_no.clear();
        for key in &keys {
            if let Some(o) = self.store.get::<SubscriptionOrder>(key)? {
                by_no.insert(o.order_no.clone(), o);
            }
        }
        Ok(())
    }

    /// 创建/覆盖一条订阅订单（order_no 由调用方生成）。
    #[cfg(test)]
    pub fn create(&self, order: SubscriptionOrder) -> Result<SubscriptionOrder> {
        self.store
            .put(&format!("suborder:{}", order.order_no), &order)?;
        self.by_no
            .write()
            .insert(order.order_no.clone(), order.clone());
        Ok(order)
    }

    pub(crate) fn get_or_create_purchase(
        &self,
        order: SubscriptionOrder,
    ) -> Result<SubscriptionOrder> {
        let mut orders = self.by_no.write();
        if let Some(existing) = orders.get(&order.order_no) {
            return Ok(existing.clone());
        }
        self.store
            .put(&format!("suborder:{}", order.order_no), &order)?;
        orders.insert(order.order_no.clone(), order.clone());
        Ok(order)
    }

    pub fn get(&self, order_no: &str) -> Option<SubscriptionOrder> {
        self.by_no.read().get(order_no).cloned()
    }

    /// 全量（按 create_time 倒序）。
    pub fn list_all(&self) -> Vec<SubscriptionOrder> {
        let mut list: Vec<SubscriptionOrder> = self.by_no.read().values().cloned().collect();
        list.sort_by_key(|b| std::cmp::Reverse(b.create_time));
        list
    }

    /// 管理端分页 + 筛选（keyword 匹配 order_no/user_id/plan_id/plan_name；
    /// order_type/status 为空串或 None 表示不过滤）。
    #[cfg(test)]
    pub fn list_paged(
        &self,
        keyword: Option<&str>,
        order_type: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<SubscriptionOrder>, usize) {
        self.list_paged_matching(
            keyword,
            order_type,
            status,
            page,
            page_size,
            |_, matches| matches,
        )
    }

    pub fn list_paged_matching(
        &self,
        keyword: Option<&str>,
        order_type: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
        include: impl Fn(&str, bool) -> bool,
    ) -> (Vec<SubscriptionOrder>, usize) {
        let all = self.list_all();
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        let ot = order_type.unwrap_or("").trim().to_lowercase();
        let st = status.unwrap_or("").trim().to_lowercase();
        let filtered: Vec<SubscriptionOrder> = all
            .into_iter()
            .filter(|o| {
                let keyword_matches = kw.is_empty()
                    || o.order_no.to_lowercase().contains(&kw)
                    || o.user_id.to_lowercase().contains(&kw)
                    || o.plan_id.to_lowercase().contains(&kw)
                    || o.plan_name.to_lowercase().contains(&kw);
                if !include(&o.user_id, keyword_matches) {
                    return false;
                }
                if !ot.is_empty() && o.order_type.to_lowercase() != ot {
                    return false;
                }
                if !st.is_empty() && o.status.to_lowercase() != st {
                    return false;
                }
                true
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

    /// 某用户的全部订阅订单（按 create_time 倒序）。
    pub fn list_by_user(&self, user_id: &str) -> Vec<SubscriptionOrder> {
        let mut list: Vec<SubscriptionOrder> = self
            .by_no
            .read()
            .values()
            .filter(|o| o.user_id == user_id)
            .cloned()
            .collect();
        list.sort_by_key(|b| std::cmp::Reverse(b.create_time));
        list
    }

    /// 用户自己的订阅订单分页 + 筛选。
    pub fn list_paged_by_user(
        &self,
        user_id: &str,
        keyword: Option<&str>,
        order_type: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<SubscriptionOrder>, usize) {
        let orders = self.by_no.read();
        let mut all: Vec<_> = orders.values().filter(|o| o.user_id == user_id).collect();
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        let ot = order_type.unwrap_or("").trim().to_lowercase();
        let st = status.unwrap_or("").trim().to_lowercase();
        all.retain(|o| {
            if !kw.is_empty()
                && !(o.order_no.to_lowercase().contains(&kw)
                    || o.plan_name.to_lowercase().contains(&kw))
            {
                return false;
            }
            if !ot.is_empty() && o.order_type.to_lowercase() != ot {
                return false;
            }
            if !st.is_empty() && o.status.to_lowercase() != st {
                return false;
            }
            true
        });
        // Same-second orders need a stable tie-break between pages. Clone
        // only the requested rows, not the user's full history.
        all.sort_unstable_by(|a, b| {
            b.create_time
                .cmp(&a.create_time)
                .then_with(|| b.order_no.cmp(&a.order_no))
        });
        let total = all.len();
        let size = page_size.max(1);
        let start = page.saturating_sub(1).saturating_mul(size);
        let items = all.into_iter().skip(start).take(size).cloned().collect();
        (items, total)
    }

    /// 更新订单状态（可选写入 paid_time）。订单不存在返回 Ok(None)。
    #[allow(dead_code)] // 预留：订单生命周期变更（取消/过期）当前无管理入口
    pub fn update_status(
        &self,
        order_no: &str,
        status: &str,
        paid_time: Option<i64>,
    ) -> Result<Option<SubscriptionOrder>> {
        let mut by_no = self.by_no.write();
        let order = match by_no.get_mut(order_no) {
            Some(o) => o,
            None => return Ok(None),
        };
        order.status = status.to_string();
        if paid_time.is_some() {
            order.paid_time = paid_time;
        }
        let snapshot = order.clone();
        drop(by_no);
        self.store.put(&format!("suborder:{order_no}"), &snapshot)?;
        Ok(Some(snapshot))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store(dir: &TempDir) -> SubscriptionOrderStore {
        SubscriptionOrderStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())))
    }

    fn order(
        no: &str,
        user: &str,
        order_type: &str,
        status: &str,
        created: i64,
    ) -> SubscriptionOrder {
        SubscriptionOrder {
            order_no: no.into(),
            user_id: user.into(),
            order_type: order_type.into(),
            plan_id: "p1".into(),
            plan_name: "月度会员".into(),
            period: "月".into(),
            amount: 9.9,
            status: status.into(),
            create_time: created,
            paid_time: if status == "paid" {
                Some(created)
            } else {
                None
            },
        }
    }

    #[test]
    fn create_get_and_reload_from_disk() {
        let dir = TempDir::new().unwrap();
        {
            let s = store(&dir);
            s.create(order("s1", "u1", "new", "paid", 100)).unwrap();
            assert_eq!(s.get("s1").unwrap().status, "paid");
            assert!(s.get("missing").is_none());
        }
        // 新实例从磁盘重建索引
        let s2 = store(&dir);
        let got = s2.get("s1").expect("persisted order must reload");
        assert_eq!(got.user_id, "u1");
        assert_eq!(got.order_type, "new");
        assert_eq!(got.amount, 9.9);
    }

    #[test]
    fn period_from_duration_maps_units() {
        assert_eq!(period_from_duration("month", 1), "月");
        assert_eq!(period_from_duration("year", 1), "年");
        assert_eq!(period_from_duration("year", 2), "2年");
        assert_eq!(period_from_duration("day", 7), "7天");
        assert_eq!(period_from_duration("hour", 1), "小时");
        assert_eq!(period_from_duration("custom", 0), "自定义");
    }

    #[test]
    fn list_paged_filters_by_type_status_keyword() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        for (i, (no, user, ot, st)) in [
            ("s1", "u1", "new", "paid"),
            ("s2", "u1", "renew", "paid"),
            ("s3", "u2", "new", "cancelled"),
            ("s4", "u2", "renew", "expired"),
            ("s5", "u1", "new", "paid"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut o = order(no, user, ot, st, (i as i64 + 1) * 10);
            // 让关键字能命中 plan_name
            if no == "s3" {
                o.plan_name = "年度会员".into();
            }
            s.create(o).unwrap();
        }

        // 无过滤：按 create_time 倒序
        let (items, total) = s.list_paged(None, None, None, 1, 10);
        assert_eq!(total, 5);
        let nos: Vec<_> = items.iter().map(|o| o.order_no.as_str()).collect();
        assert_eq!(nos, ["s5", "s4", "s3", "s2", "s1"]);

        // order_type 过滤
        let (items, total) = s.list_paged(None, Some("new"), None, 1, 10);
        assert_eq!(total, 3);
        assert!(items.iter().all(|o| o.order_type == "new"));

        // status 过滤
        let (items, total) = s.list_paged(None, None, Some("paid"), 1, 10);
        assert_eq!(total, 3);
        assert!(items.iter().all(|o| o.status == "paid"));

        // 组合过滤：new + paid
        let (_, total) = s.list_paged(None, Some("new"), Some("paid"), 1, 10);
        assert_eq!(total, 2);

        // 关键字按 user_id
        let (items, total) = s.list_paged(Some("U2"), None, None, 1, 10);
        assert_eq!(total, 2);
        assert!(items.iter().all(|o| o.user_id == "u2"));

        // 关键字按 plan_name（大小写不敏感）
        let (items, total) = s.list_paged(Some("年度"), None, None, 1, 10);
        assert_eq!(total, 1);
        assert_eq!(items[0].order_no, "s3");

        // 分页
        let (p1, total) = s.list_paged(None, None, None, 1, 2);
        assert_eq!((p1.len(), total), (2, 5));
        assert_eq!(p1[0].order_no, "s5");
        let (p3, _) = s.list_paged(None, None, None, 3, 2);
        assert_eq!(p3.len(), 1);
        let (p4, _) = s.list_paged(None, None, None, 4, 2);
        assert!(p4.is_empty());
    }

    #[test]
    fn customer_order_pages_are_stable_scoped_and_bound_overflow() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.create(order("a", "u1", "new", "paid", 10)).unwrap();
        s.create(order("b", "u2", "new", "paid", 10)).unwrap();
        s.create(order("c", "u1", "renew", "paid", 10)).unwrap();
        let list = |page, size| s.list_paged_by_user("u1", None, None, None, page, size);
        let (first, total) = list(1, 1);
        let (second, second_total) = list(2, 1);
        assert_eq!((total, second_total), (2, 2));
        assert_eq!(first[0].order_no, "c");
        assert_eq!(second[0].order_no, "a");
        assert!(list(usize::MAX, 200).0.is_empty());
    }

    #[test]
    fn list_by_user_returns_only_that_user_desc() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.create(order("a", "u1", "new", "paid", 10)).unwrap();
        s.create(order("b", "u2", "new", "paid", 30)).unwrap();
        s.create(order("c", "u1", "renew", "paid", 20)).unwrap();

        let list = s.list_by_user("u1");
        let nos: Vec<_> = list.iter().map(|o| o.order_no.as_str()).collect();
        assert_eq!(nos, ["c", "a"]);
        assert!(s.list_by_user("u3").is_empty());
    }

    #[test]
    fn list_paged_by_user_scopes_to_user() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.create(order("a", "u1", "new", "paid", 10)).unwrap();
        s.create(order("b", "u2", "new", "paid", 20)).unwrap();
        s.create(order("c", "u1", "renew", "paid", 30)).unwrap();

        let (items, total) = s.list_paged_by_user("u1", None, None, None, 1, 10);
        assert_eq!(total, 2);
        assert!(items.iter().all(|o| o.user_id == "u1"));

        let (items, total) = s.list_paged_by_user("u1", None, Some("renew"), None, 1, 10);
        assert_eq!(total, 1);
        assert_eq!(items[0].order_no, "c");
    }

    #[test]
    fn update_status_persists_and_reloads() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.create(order("s1", "u1", "new", "pending", 100)).unwrap();
        let updated = s.update_status("s1", "paid", Some(200)).unwrap().unwrap();
        assert_eq!(updated.status, "paid");
        assert_eq!(updated.paid_time, Some(200));
        // 落盘
        let s2 = store(&dir);
        assert_eq!(s2.get("s1").unwrap().status, "paid");
        // 不存在返回 None
        assert!(s.update_status("missing", "paid", None).unwrap().is_none());
    }
}
