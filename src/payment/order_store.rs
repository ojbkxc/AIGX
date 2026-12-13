//! 订单存储 — 基于 FileStore 的 TopUpOrder 持久化。

use anyhow::Result;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::sync::Arc;

use super::TopUpOrder;
use crate::storage::FileStore;

pub struct OrderStore {
    store: Arc<FileStore>,
    by_no: RwLock<HashMap<String, TopUpOrder>>,
}

/// Settlement result: only `Completed` permits a new success notification.
#[derive(Debug)]
pub(crate) enum TopUpSettlement {
    Completed {
        order: TopUpOrder,
        credited_quota: i64,
    },
    AlreadyPaid,
    NotPending,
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

    /// Credit (idempotently) first, then persist and publish the paid state.
    ///
    /// The callback must atomically write the balance and an order receipt in
    /// the user record. A failure/crash after credit but before the order write
    /// leaves an unpaid order that can safely retry from the durable receipt.
    /// Hold the order write lock across both operations so notify/return/admin
    /// cannot concurrently settle the same order or send duplicate notices.
    pub(crate) fn settle_topup(
        &self,
        trade_no: &str,
        credit_once: impl FnOnce(&TopUpOrder) -> Result<i64>,
    ) -> Result<TopUpSettlement> {
        let mut by_no = self.by_no.write();
        let Some(order) = by_no.get_mut(trade_no) else {
            return Ok(TopUpSettlement::NotPending);
        };
        match order.status.as_str() {
            "paid" => return Ok(TopUpSettlement::AlreadyPaid),
            "pending" => {}
            _ => return Ok(TopUpSettlement::NotPending),
        }
        let credited_quota = credit_once(order)?;
        let mut paid = order.clone();
        paid.status = "paid".into();
        paid.paid_time = Some(chrono::Utc::now().timestamp());
        self.store.put(&format!("order:{trade_no}"), &paid)?;
        *order = paid.clone();
        Ok(TopUpSettlement::Completed {
            order: paid,
            credited_quota,
        })
    }

    /// 删除订单（管理面用）。
    pub fn delete(&self, trade_no: &str) -> bool {
        let mut by_no = self.by_no.write();
        if !by_no.contains_key(trade_no) {
            return false;
        }
        if let Err(error) = self.store.delete(&format!("order:{trade_no}")) {
            tracing::error!("Failed to delete order {trade_no}: {error:#}");
            return false;
        }
        by_no.remove(trade_no);
        true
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
    pub fn list_paged(
        &self,
        keyword: Option<&str>,
        status: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<TopUpOrder>, usize) {
        let all = self.list_all();
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        let st = status.unwrap_or("").trim().to_lowercase();
        let filtered: Vec<TopUpOrder> = all
            .into_iter()
            .filter(|o| {
                if !kw.is_empty()
                    && !(o.trade_no.to_lowercase().contains(&kw)
                        || o.user_id.to_lowercase().contains(&kw)
                        || o.payment_method.to_lowercase().contains(&kw))
                {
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
        let start = (page - 1) * page_size;
        let items = if start >= total {
            Vec::new()
        } else {
            let end = (start + page_size).min(total);
            filtered[start..end].to_vec()
        };
        (items, total)
    }

    /// 用户自己的订单分页 + 关键字搜索。
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn list_paged_by_user(
        &self,
        user_id: &str,
        keyword: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> (Vec<TopUpOrder>, usize) {
        let mut all = self.list_by_user(user_id);
        let kw = keyword.unwrap_or("").trim().to_lowercase();
        if !kw.is_empty() {
            all.retain(|o| {
                o.trade_no.to_lowercase().contains(&kw)
                    || o.payment_method.to_lowercase().contains(&kw)
            });
        }
        let total = all.len();
        let page = page.max(1);
        let page_size = page_size.max(1);
        let start = (page - 1) * page_size;
        let items = if start >= total {
            Vec::new()
        } else {
            let end = (start + page_size).min(total);
            all[start..end].to_vec()
        };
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
    fn failed_credit_leaves_pending_and_can_retry() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("t1", "u1", "pending", 100)).unwrap();
        assert!(s
            .settle_topup("t1", |_| anyhow::bail!("credit unavailable"))
            .is_err());
        assert_eq!(store(&dir).get("t1").unwrap().status, "pending");
        assert!(s.get("t1").unwrap().paid_time.is_none());
        assert!(matches!(
            s.settle_topup("t1", |_| Ok(100)).unwrap(),
            TopUpSettlement::Completed {
                credited_quota: 100,
                ..
            }
        ));
        assert_eq!(store(&dir).get("t1").unwrap().status, "paid");
        assert!(matches!(
            s.settle_topup("t1", |_| panic!("must not credit paid order"))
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
        assert_eq!(users.get_by_id(&user_id).unwrap().quota, 150);
        let settlement = orders
            .settle_topup("t1", |o| {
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
        assert_eq!(OrderStore::new(db).get("t1").unwrap().status, "paid");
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
                    s.settle_topup("t1", |_| {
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
                s.settle_topup(no, |_| panic!("must not credit nonpending order"))
                    .unwrap(),
                TopUpSettlement::NotPending
            ));
        }
    }

    #[test]
    fn delete_removes_memory_and_disk() {
        let dir = TempDir::new().unwrap();
        let s = store(&dir);
        s.insert(&order("t1", "u1", "pending", 100)).unwrap();
        assert!(s.delete("t1"));
        assert!(s.get("t1").is_none());
        assert!(!s.delete("t1"));
        // 重启后仍不存在
        assert!(store(&dir).get("t1").is_none());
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
