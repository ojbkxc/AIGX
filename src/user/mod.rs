//! 用户系统 — 多用户与配额账本。
//!
//! 仿 new-api 的用户与额度模型：每个用户拥有可消费配额 (quota) 与已用配额
//! (used_quota)。API Key 可绑定到用户，调用推理时按 token 估算扣费。
//! 管理员通过 /api/users 进行用户管理，并通过易支付充值订单入账。
//!
//! 登录方式：统一使用邮箱(email)作为唯一标识，username 仅作展示昵称。

use anyhow::Result;
use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use parking_lot::RwLock;
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use crate::metrics::WalletQuotaLockOp;

use crate::plan::auto_renew::{
    operation_id as renewal_operation_id, RenewalConsent, RenewalStatus, OP_PREFIX,
};
use crate::storage::FileStore;

mod cashback;
pub mod checkin;
pub(crate) mod wallet;
use wallet::{WalletChange, WalletEventKind, WalletJournal};

/// 内置默认管理员邮箱（首次启动自动创建，用户要求不可更改/删除/禁用）。
/// main.rs 的 ensure_default_admin 与 admin users.rs 的锁定逻辑共用此常量。
pub const DEFAULT_ADMIN_EMAIL: &str = "admin@gmail.com";

/// 用户角色
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    #[default]
    User,
}

// Default impl removed — derived via #[derive(Default)]

/// 单笔配额预留记录（P0-2）。
///
/// 替代原先的裸 `reserved_quota + reserved_at` 单值：同一用户并发请求各自
/// 持有一个 token，结算/释放按 token 精确摘除，超时回收只清过期条目，
/// 不会误伤仍在进行中的预留。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReservationEntry {
    /// 预留 token（对应 `reserve_quota` 的返回值；0 保留表示空预留）
    pub token: u64,
    /// 预留金额
    pub amount: i64,
    /// 预留时间戳（超时回收依据）
    pub at: i64,
}

/// Remaining nonnegative headroom without wrapping when counters are near i64::MAX.
pub(crate) fn quota_headroom(limit: i64, used: i64, reserved: i64) -> i64 {
    (i128::from(limit) - i128::from(used) - i128::from(reserved)).clamp(0, i128::from(i64::MAX))
        as i64
}

pub(crate) fn reservation_total(reservations: &[ReservationEntry]) -> i64 {
    reservations
        .iter()
        .fold(0i64, |total, entry| total.saturating_add(entry.amount))
}

/// Apply an incurred charge without wrapping persisted counters. Calculate the
/// new overdraft before clamping used, so it still records the part above the
/// largest representable use counter. A key with no limit has no overdraft.
pub(crate) fn accrue_usage(
    used: &mut i64,
    overdraft: &mut i64,
    limit: Option<i64>,
    amount: i64,
) -> i64 {
    let over = limit.map_or(0, |limit| (amount - quota_headroom(limit, *used, 0)).max(0));
    *used = used.saturating_add(amount);
    *overdraft = overdraft.saturating_add(over);
    over
}

/// Confirmed wallet ledger increment, distinguishing its unfunded portion.
pub(crate) struct WalletUsageReceipt {
    pub applied: i64,
    pub overdraft: i64,
}

pub(crate) enum WalletUsageOutcome {
    Confirmed(WalletUsageReceipt),
    Rejected,
    Unconfirmed,
}

/// 用户记录
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    /// 邮箱（唯一标识，用于登录）
    ///
    /// **必须 `serde(default)`**：这个字段是后来才加的（首版 `User` 只有
    /// `username`，email 由 `2eae0f0f2` 引入），升级前写入的 `user:*` 记录里
    /// 没有这个键 —— 缺默认值时 serde 报 `missing field 'email'`，整条用户
    /// 记录读不出来（用户列表少人、登录查无此用户）。同结构体里其余 String
    /// 字段早都有 default，只有它漏了。
    #[serde(default)]
    pub email: String,
    /// 用户名（展示昵称，可空）
    #[serde(default)]
    pub username: String,
    /// 密码哈希 (argon2)
    pub password: String,
    #[serde(default)]
    pub role: Role,
    /// 总配额（充值 + 赠送）
    #[serde(default)]
    pub quota: i64,
    /// Durable credit receipts keyed by top-up order number. Written with the quota so
    /// a retry after a crash never needs to guess whether the money was posted.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    topup_receipts: HashMap<String, i64>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    cashback_receipts: HashMap<String, crate::payment::cashback::CashbackReceipt>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    quota_adjustments: HashMap<String, QuotaAdjustment>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    balance_purchases: HashMap<String, BalancePurchase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_renew: Option<RenewalConsent>,
    #[serde(default, skip_serializing_if = "WalletJournal::is_empty")]
    wallet_journal: WalletJournal,
    /// 已用配额
    #[serde(default)]
    pub used_quota: i64,
    /// 逐笔未结算预留（P0-2：替代裸 reserved_quota，支持并发请求各自精确回收）
    #[serde(default)]
    pub reservations: Vec<ReservationEntry>,
    /// 预留 token 分配器（单调递增；0 保留表示「空预留」）
    #[serde(default)]
    pub next_reservation_token: u64,
    /// 结算击穿限额的累计溢出额（P0-3；仅记账展示，remaining 仍以 0 为下限）
    #[serde(default)]
    pub overdraft_quota: i64,
    /// 版本号（P1-4：异步落盘防乱序，每次修改自增）
    #[serde(default)]
    pub version: u64,
    /// 状态: active / disabled
    #[serde(default = "default_status")]
    pub status: String,
    /// 用户分组（计费倍率与模型权限依据，参照 new-api user.group）
    #[serde(default = "default_group")]
    pub group: String,
    /// Last explicitly assigned administrative group. Historical records may
    /// have no known baseline; never infer it from the effective group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    manual_group_baseline: Option<String>,
    #[serde(default)]
    manual_group_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    usage_pack_group: Option<UsagePackGroup>,
    /// TOTP 密钥（base32，空=未设置 2FA）。
    ///
    /// 明文存储：位于管理后台文件权限范围内（与密码哈希同级机密度），
    /// 后续可增加静态加密（见 ROADMAP）。
    #[serde(default)]
    pub totp_secret: String,
    /// 是否已启用 TOTP 二次验证（secret 已绑定且经过一次有效验证）
    #[serde(default)]
    pub totp_enabled: bool,
    /// 是否必须在下次登录后修改密码（首次启动的内置管理员置 true）。
    ///
    /// 内置管理员用固定的弱口令 `123456` 初始化；该标记让前端在登录成功后
    /// 强制跳转改密页（不阻断登录本身 —— 否则用户拿不到初始密码就无法进入）。
    /// 用户改过一次密码后置 false。旧数据缺该字段时为 false（不影响存量用户）。
    #[serde(default)]
    pub must_change_password: bool,
    /// TOTP 一次性恢复码的 SHA-256 哈希（G3：备换设备时使用）。
    ///
    /// 只存哈希不存明文：恢复码明文仅在生成时展示一次，落盘即
    /// 不可逆。存哈希意味着「备份/恢复场景下用户看到自己的 secret
    /// 明文」的泄露面不会扩展到恢复码。空数组 = 未生成恢复码
    /// （兼容旧数据与未启用 TOTP 的用户）。
    #[serde(default)]
    pub totp_recovery_codes: Vec<String>,
    /// 邀请码（4 位随机字符，对齐 new-api AffCode；空=未生成）
    #[serde(default)]
    pub aff_code: String,
    /// 已成功邀请人数
    #[serde(default)]
    pub aff_count: i64,
    /// 邀请奖励余额（可划转到可用配额）
    #[serde(default)]
    pub aff_quota: i64,
    /// 累计邀请获得配额（历史总量，划转不减）
    #[serde(default)]
    pub aff_history_quota: i64,
    /// 邀请人 ID（注册时携带邀请码写入，空=自然注册）
    #[serde(default)]
    pub inviter_id: String,
    /// 管理员备注（用户管理后台添加，对齐 v2board 用户备注）
    #[serde(default)]
    pub remark: String,
    /// GitHub 账号身份（上游返回的用户 id 字符串；空 = 未绑定）。
    ///
    /// OAuth 登录/绑定按「显式身份优先」匹配：只要某 GitHub 账号绑到某用户，
    /// 该账号再走 OAuth 只会登进这个用户，即使其邮箱与他人相同 —— 杜绝
    /// 「换个相同邮箱就能登进别人账号」的接管面。邮箱匹配仅在身份未绑定时
    /// 作为兜底（命中后自动把身份写入，升级为显式绑定）。
    #[serde(default)]
    pub oauth_github: String,
    /// Google 账号身份（`sub` claim，稳定唯一；空 = 未绑定）
    #[serde(default)]
    pub oauth_google: String,
    /// LinuxDO 账号身份（上游用户 id 字符串；空 = 未绑定）
    #[serde(default)]
    pub oauth_linuxdo: String,
    /// 是否已设置真实登录密码。
    ///
    /// OAuth 首次自动建号时随机密码不可用，置 false；密码注册 / 改密 / 重置 /
    /// 成功密码登录后置 true（自愈）。**旧数据缺该字段按 false 处理**——让存量
    /// OAuth 账号在身份字段还是空时仍走邮箱兜底登录（首次登录即补写身份，
    /// 升级为显式绑定）；而任何用密码成功登录过的账号都会被翻成 true，从而
    /// 关闭「他人用相同邮箱注册密码账号后、凭 OAuth 登进该账号」的接管面。
    /// 另用于解绑前的防锁死校验（确认还有其它登录方式）。
    #[serde(default)]
    pub password_set: bool,
    #[serde(default)]
    pub created_at: i64,
}

fn default_status() -> String {
    "active".to_string()
}

fn default_group() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct QuotaAdjustment {
    pub delta: i64,
    pub reason: String,
    pub actor: String,
    pub quota: i64,
    pub remaining: i64,
    pub recorded_at: i64,
}

#[derive(Debug)]
pub(crate) enum QuotaAdjustmentError {
    MissingUser,
    Conflict,
    InvalidBalance,
    Storage(anyhow::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct UsagePackGroup {
    subscription_id: String,
    group: String,
    previous_group: String,
}

impl User {
    pub(crate) fn assign_manual_group(&mut self, group: &str) {
        self.group = group.to_owned();
        self.manual_group_baseline = Some(group.to_owned());
        self.manual_group_revision = self.manual_group_revision.saturating_add(1);
        self.usage_pack_group = None;
    }

    pub(crate) fn edit_manual_group(&mut self, group: &str) {
        // The legacy edit form includes the effective group even for unrelated
        // changes. An unchanged value is not evidence of a manual assignment.
        if !group.is_empty() && self.group != group {
            self.assign_manual_group(group);
        }
    }

    pub(crate) fn manual_group_revision(&self) -> u64 {
        self.manual_group_revision
    }

    pub(crate) fn manual_group_baseline(&self) -> Option<&str> {
        self.manual_group_baseline.as_deref()
    }

    /// True when the effective group is the administrator's last explicit
    /// assignment. Legacy packs without ownership must never move it.
    pub(crate) fn has_current_manual_group(&self) -> bool {
        self.manual_group_revision > 0
            && self.manual_group_baseline.as_deref() == Some(self.group.as_str())
    }

    pub(crate) fn owns_usage_pack_group(&self) -> bool {
        self.usage_pack_group
            .as_ref()
            .is_some_and(|active| self.group == active.group)
    }

    fn follows_topup_receipts_of(&self, current: &Self) -> bool {
        current.auto_renew.as_ref().is_none_or(|previous| {
            self.auto_renew
                .as_ref()
                .is_some_and(|next| next.revision > previous.revision || next == previous)
        }) && current
            .topup_receipts
            .iter()
            .all(|(order, amount)| self.topup_receipts.get(order) == Some(amount))
            && current
                .cashback_receipts
                .iter()
                .all(|(order, receipt)| self.cashback_receipts.get(order) == Some(receipt))
            && current
                .quota_adjustments
                .iter()
                .all(|(id, receipt)| self.quota_adjustments.get(id) == Some(receipt))
            && current.balance_purchases.iter().all(|(id, receipt)| {
                self.balance_purchases.get(id).is_some_and(|next| {
                    next.order.order_no == receipt.order.order_no
                        && (!receipt.completed || next.completed)
                })
            })
    }

    /// 剩余可用配额（扣除已用 + 已预留，非负）
    pub fn remaining(&self) -> i64 {
        quota_headroom(self.quota, self.used_quota, self.reserved_total())
    }

    /// 当前全部未结算预留之和（P0-2：逐笔预留的聚合视图）。
    pub fn reserved_total(&self) -> i64 {
        reservation_total(&self.reservations)
    }

    /// 自增版本号（P1-4：每次修改调用，异步落盘据此丢弃旧快照）。
    pub fn bump_version(&mut self) {
        self.version = self.version.wrapping_add(1);
    }

    /// 是否为管理员
    pub fn is_admin(&self) -> bool {
        matches!(self.role, Role::Admin)
    }

    /// 显示名称：优先用 username，否则用 email
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn display_name(&self) -> &str {
        if self.username.is_empty() {
            &self.email
        } else {
            &self.username
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("user snapshot is already current or superseded")]
struct StaleUserSnapshot;

/// Durable debit receipt and frozen downstream intent. A pending receipt is
/// never discarded on ambiguous downstream errors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct BalancePurchase {
    pub plan: crate::plan::Plan,
    pub subscription: crate::plan::subscription::UserSubscription,
    pub order: crate::payment::subscription_order::SubscriptionOrder,
    pub completed: bool,
}

/// Single-use compensation data for a local balance purchase. This is not a
/// cross-store transaction receipt and is intentionally not a public DTO.
#[cfg(test)]
pub(crate) struct SubscriptionPurchaseDebit {
    amount: i64,
    pub(crate) previous_group: Option<String>,
    upgrade_group: String,
    order_no: String,
}

/// 用户存储
pub struct UserStore {
    store: Arc<FileStore>,
    by_id: RwLock<HashMap<String, User>>,
    /// email -> id 索引
    by_email: RwLock<HashMap<String, String>>,
}

impl UserStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            store,
            by_id: RwLock::new(HashMap::new()),
            by_email: RwLock::new(HashMap::new()),
        };
        // 加载失败**必须留痕**：旧实现 `let _ = s.load()` 把错误吞掉，于是
        // 「用户表读失败」与「一个用户都没有」在日志与行为上完全一样 ——
        // 之后任何人都登不上，而运维看不到任何原因。
        if let Err(e) = s.load() {
            tracing::error!("用户表加载失败（本次按空表运行，登录将全部失败）：{e:#}");
        }
        s
    }

    /// 从 KV 全量加载用户表。
    ///
    /// **成功才替换**：旧实现先 `clear()` 两棵索引、再逐条读，中途任何一条
    /// 读失败（`?` 直接冒泡）都会留下**半张表**——已清掉的用户从内存里消失，
    /// 调用方（`Reload` 接口 / SIGHUP 热重载）却可能继续用这份残缺快照服务：
    /// 登录报「用户不存在」、配额扣费找不到人。改为先建临时表，整趟成功后
    /// 才在写锁内换入；失败时内存态保持原样，调用方能拿到 `Err` 去告警。
    pub fn load(&self) -> Result<()> {
        let keys = self.store.list("user:")?;
        let mut next_by_id: HashMap<String, User> = HashMap::with_capacity(keys.len());
        let mut next_by_email: HashMap<String, String> = HashMap::with_capacity(keys.len());
        let mut skipped = 0usize;
        for key in &keys {
            // **单条解析失败不能否掉整张表**：
            // `get::<User>` 在值不是合法 JSON 时报错（线上实况：两条 `user:` 记录是
            // Ruby inspect 输出 `{id: …, email: …}` 而不是 JSON），旧实现用 `?` 让
            // 整个 load 失败 → 用户表按空表运行 → 登录全挂 → 系统误判「首次启动」
            // 创建随机密码 admin 覆盖原密码。一条脏数据不该有这个权力。
            //
            // 区分两类错误：存储层故障（连接/IO）仍然冒泡 —— 那是真故障，静默会变成
            // 「用户莫名消失」；只有「值是坏的」（serde 解析错）才跳过，并点名 key。
            let raw = match self.store.get::<serde_json::Value>(key) {
                Ok(v) => v,
                Err(e) if e.downcast_ref::<serde_json::Error>().is_some() => {
                    skipped += 1;
                    tracing::warn!(
                        "用户记录解析失败已跳过（key={key}，原因：{e}）：该条不是合法 JSON；\
                         其余用户不受影响"
                    );
                    continue;
                }
                Err(e) => return Err(e),
            };
            let Some(raw) = raw else { continue };
            match serde_json::from_value::<User>(raw) {
                Ok(u) => {
                    next_by_id.insert(u.id.clone(), u.clone());
                    if !u.email.is_empty() {
                        next_by_email.insert(u.email.clone(), u.id.clone());
                    }
                }
                Err(e) => {
                    skipped += 1;
                    tracing::warn!(
                        "用户记录解析失败已跳过（key={key}，原因：{e}）：该条不是合法 JSON 或字段类型不符；\
                         其余用户不受影响"
                    );
                }
            }
        }
        if skipped > 0 {
            tracing::warn!(
                "用户表加载完成：成功 {} 条，**跳过 {} 条损坏记录**（详见上一条 WARN 的 key）",
                next_by_id.len(),
                skipped
            );
        }
        // 向后兼容旧数据：无 email 字段的用户以 username 作为 email
        for user in next_by_id.values() {
            if user.email.is_empty() && !user.username.is_empty() {
                next_by_email
                    .entry(user.username.clone())
                    .or_insert_with(|| user.id.clone());
            }
        }
        *self.by_id.write() = next_by_id;
        *self.by_email.write() = next_by_email;
        Ok(())
    }

    /// 落盘（**带版本门**的原子读-改-写）。
    ///
    /// 旧实现是裸 `store.put(key, user)`：`update()` 在 `by_id` 写锁内改内存、
    /// **释放锁之后**才落盘，因此两个并发 `update` 的落盘顺序与内存修改顺序
    /// 可以相反 —— 后写的那次带的是更旧的快照（`version` 更小、字段更旧），
    /// 磁盘上于是留下旧值。重启后 `load()` 把旧值装回内存：**配额、分组、
    /// 密码、禁用状态全部回退**，而内存态在重启前一直是新的（没人会发现）。
    ///
    /// 修法：`mutate` 把「读盘上现值 → 比较 version → 写」压进同一段临界区
    /// （SQLite 持连接锁、PG 是 actor 单命令、JSON 后端持写锁）。盘上版本
    /// **严格更高**时放弃本次写入——`version` 在 `by_id` 写锁内自增、快照也在
    /// 同一临界区克隆，所以「更高版本的快照必然包含更低版本快照的全部修改」，
    /// 丢弃旧快照不会丢字段更新。
    fn persist(&self, user: &User) -> Result<()> {
        Self::persist_snapshot(&self.store, user.clone(), true)
    }

    fn persist_snapshot(store: &FileStore, desired: User, allow_create: bool) -> Result<()> {
        let key = format!("user:{}", desired.id);
        let result = store.mutate::<User, _>(&key, move |current| {
            if let Some(current) = current {
                // Do not write the same value back; that would add storage IO
                // for every outdated async snapshot in a burst.
                if current.version >= desired.version {
                    return Err(StaleUserSnapshot.into());
                }
                anyhow::ensure!(
                    desired.follows_topup_receipts_of(&current),
                    "user snapshot would overwrite a durable top-up receipt"
                );
            } else if !allow_create {
                anyhow::bail!("user no longer exists");
            }
            Ok(desired)
        });
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.is::<StaleUserSnapshot>() => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Version check and write must run in the same storage operation. A queued
    /// old snapshot must not erase a top-up receipt written while it was waiting.
    fn persist_async(&self, user: &User) {
        let store = Arc::clone(&self.store);
        let snapshot = user.clone();
        let write = move || {
            let id = snapshot.id.clone();
            if let Err(error) = Self::persist_snapshot(&store, snapshot, false) {
                tracing::error!("Failed to persist user {id}: {error:#}");
            }
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            drop(runtime.spawn_blocking(write));
        } else {
            write();
        }
    }

    /// 创建用户（email 必填，username 可选）
    pub fn create(&self, email: &str, password: &str, role: Role, quota: i64) -> Result<User> {
        if email.is_empty() {
            anyhow::bail!("email cannot be empty");
        }
        if !is_valid_email(email) {
            anyhow::bail!("invalid email format");
        }
        if self.by_email.read().contains_key(email) {
            anyhow::bail!("email already exists");
        }
        let user = User {
            id: uuid::Uuid::new_v4().to_string(),
            email: email.to_string(),
            username: String::new(),
            password: hash_password(password),
            role,
            quota,
            topup_receipts: HashMap::new(),
            cashback_receipts: HashMap::new(),
            quota_adjustments: HashMap::new(),
            balance_purchases: HashMap::new(),
            auto_renew: None,
            wallet_journal: WalletJournal::default(),
            used_quota: 0,
            reservations: Vec::new(),
            next_reservation_token: 0,
            overdraft_quota: 0,
            version: 0,
            status: "active".into(),
            group: default_group(),
            manual_group_baseline: Some(default_group()),
            manual_group_revision: 0,
            usage_pack_group: None,
            totp_secret: String::new(),
            totp_enabled: false,
            must_change_password: false,
            totp_recovery_codes: Vec::new(),
            aff_code: String::new(),
            aff_count: 0,
            aff_quota: 0,
            aff_history_quota: 0,
            inviter_id: String::new(),
            remark: String::new(),
            oauth_github: String::new(),
            oauth_google: String::new(),
            oauth_linuxdo: String::new(),
            password_set: true,
            created_at: chrono::Utc::now().timestamp(),
        };
        self.insert_user(user)
    }

    /// 创建用户（带邮箱和用户名）
    pub fn create_with_username(
        &self,
        email: &str,
        username: &str,
        password: &str,
        role: Role,
        quota: i64,
    ) -> Result<User> {
        if email.is_empty() {
            anyhow::bail!("email cannot be empty");
        }
        if !is_valid_email(email) {
            anyhow::bail!("invalid email format");
        }
        if self.by_email.read().contains_key(email) {
            anyhow::bail!("email already exists");
        }
        let user = User {
            id: uuid::Uuid::new_v4().to_string(),
            email: email.to_string(),
            username: username.to_string(),
            password: hash_password(password),
            role,
            quota,
            topup_receipts: HashMap::new(),
            cashback_receipts: HashMap::new(),
            quota_adjustments: HashMap::new(),
            balance_purchases: HashMap::new(),
            auto_renew: None,
            wallet_journal: WalletJournal::default(),
            used_quota: 0,
            reservations: Vec::new(),
            next_reservation_token: 0,
            overdraft_quota: 0,
            version: 0,
            status: "active".into(),
            group: default_group(),
            manual_group_baseline: Some(default_group()),
            manual_group_revision: 0,
            usage_pack_group: None,
            totp_secret: String::new(),
            totp_enabled: false,
            must_change_password: false,
            totp_recovery_codes: Vec::new(),
            aff_code: String::new(),
            aff_count: 0,
            aff_quota: 0,
            aff_history_quota: 0,
            inviter_id: String::new(),
            remark: String::new(),
            oauth_github: String::new(),
            oauth_google: String::new(),
            oauth_linuxdo: String::new(),
            password_set: true,
            created_at: chrono::Utc::now().timestamp(),
        };
        self.insert_user(user)
    }

    /// 为 OAuth 首次登录创建用户：随机密码不可用（password_set=false），
    /// 并写入对应 provider 的稳定身份 id。OAuth 用户不走密码登录。
    pub fn create_oauth_user(
        &self,
        email: &str,
        username: &str,
        provider: &str,
        identity: &str,
        quota: i64,
    ) -> Result<User> {
        if email.is_empty() {
            anyhow::bail!("email cannot be empty");
        }
        if !is_valid_email(email) {
            anyhow::bail!("invalid email format");
        }
        if self.by_email.read().contains_key(email) {
            anyhow::bail!("email already exists");
        }
        let mut user = User {
            id: uuid::Uuid::new_v4().to_string(),
            email: email.to_string(),
            username: username.to_string(),
            // 随机密码：OAuth 用户不用密码登录；password_set=false 让解绑保护生效
            password: hash_password(&uuid::Uuid::new_v4().to_string()),
            role: Role::User,
            quota,
            topup_receipts: HashMap::new(),
            cashback_receipts: HashMap::new(),
            quota_adjustments: HashMap::new(),
            balance_purchases: HashMap::new(),
            auto_renew: None,
            wallet_journal: WalletJournal::default(),
            used_quota: 0,
            reservations: Vec::new(),
            next_reservation_token: 0,
            overdraft_quota: 0,
            version: 0,
            status: "active".into(),
            group: default_group(),
            manual_group_baseline: Some(default_group()),
            manual_group_revision: 0,
            usage_pack_group: None,
            totp_secret: String::new(),
            totp_enabled: false,
            must_change_password: false,
            totp_recovery_codes: Vec::new(),
            aff_code: String::new(),
            aff_count: 0,
            aff_quota: 0,
            aff_history_quota: 0,
            inviter_id: String::new(),
            remark: String::new(),
            oauth_github: String::new(),
            oauth_google: String::new(),
            oauth_linuxdo: String::new(),
            password_set: false,
            created_at: chrono::Utc::now().timestamp(),
        };
        match provider {
            "github" => user.oauth_github = identity.to_string(),
            "google" => user.oauth_google = identity.to_string(),
            "linuxdo" => user.oauth_linuxdo = identity.to_string(),
            _ => anyhow::bail!("unknown oauth provider {provider}"),
        }
        self.insert_user(user)
    }

    /// 按 provider 稳定身份查找用户（显式绑定优先）。返回 None 表示该身份未绑定任何人。
    pub fn find_by_oauth(&self, provider: &str, identity: &str) -> Option<User> {
        if identity.is_empty() {
            return None;
        }
        self.list().into_iter().find(|u| match provider {
            "github" => u.oauth_github == identity,
            "google" => u.oauth_google == identity,
            "linuxdo" => u.oauth_linuxdo == identity,
            _ => false,
        })
    }

    /// 某 provider 身份是否已被「别的用户」占用（绑定冲突检测）。
    /// `self_email` 允许为空（新绑定场景），只要有任何用户的该身份槽位
    /// 等于 identity 且 email 不同即视为冲突。
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn oauth_taken_by_other(&self, provider: &str, identity: &str, self_email: &str) -> bool {
        if identity.is_empty() {
            return false;
        }
        self.list().iter().any(|u| {
            let same_identity = match provider {
                "github" => u.oauth_github == identity,
                "google" => u.oauth_google == identity,
                "linuxdo" => u.oauth_linuxdo == identity,
                _ => false,
            };
            same_identity && u.email != self_email
        })
    }

    /// Project matching rows under one read guard. Callers must not acquire
    /// other store locks or do I/O here. Only the requested page is mapped.
    pub(crate) fn project_page<T>(
        &self,
        start: usize,
        size: usize,
        rank: impl Fn(&User) -> Option<u8>,
        project: impl Fn(&User) -> T,
    ) -> (Vec<T>, usize) {
        let users = self.by_id.read();
        let mut matches: Vec<_> = users
            .values()
            .filter_map(|user| {
                rank(user).map(|r| {
                    (
                        (r, std::cmp::Reverse(user.created_at), user.id.as_str()),
                        user,
                    )
                })
            })
            .collect();
        let total = matches.len();
        if start >= total {
            return (Vec::new(), total);
        }
        if start > 0 {
            matches.select_nth_unstable_by_key(start, |entry| entry.0);
        }
        let tail = &mut matches[start..];
        if size < tail.len() {
            tail.select_nth_unstable_by_key(size, |entry| entry.0);
        }
        let page = &mut tail[..size.min(total - start)];
        page.sort_unstable_by_key(|entry| entry.0);
        (page.iter().map(|entry| project(entry.1)).collect(), total)
    }

    pub fn list(&self) -> Vec<User> {
        let mut users: Vec<User> = self.by_id.read().values().cloned().collect();
        users.sort_by_key(|b| std::cmp::Reverse(b.created_at));
        users
    }

    pub fn get_by_id(&self, id: &str) -> Option<User> {
        self.by_id.read().get(id).cloned()
    }

    /// 通过邮箱查找用户
    pub fn get_by_email(&self, email: &str) -> Option<User> {
        let id = self.by_email.read().get(email)?.clone();
        self.by_id
            .read()
            .get(&id)
            .filter(|user| user.email == email)
            .cloned()
    }

    /// 兼容旧接口：通过 username 查找（优先 email 索引）
    pub fn get_by_username(&self, name: &str) -> Option<User> {
        if let Some(u) = self.get_by_email(name) {
            return Some(u);
        }
        // 回退：遍历查找 username 匹配
        for user in self.by_id.read().values() {
            if user.username == name {
                return Some(user.clone());
            }
        }
        None
    }

    /// 校验密码并返回用户（通过 email 登录）
    pub fn authenticate(&self, email: &str, password: &str) -> Option<User> {
        let user = self.get_by_email(email).or_else(|| {
            // 兼容旧模式：允许用 username 登录（无 email 字段的用户）
            self.get_by_username(email)
        })?;
        if user.status != "active" {
            return None;
        }
        if verify_password(password, &user.password) {
            Some(user)
        } else {
            None
        }
    }

    fn insert_user(&self, user: User) -> Result<User> {
        let mut users = self.by_id.write();
        let mut emails = self.by_email.write();
        anyhow::ensure!(!emails.contains_key(&user.email), "email already exists");
        self.persist(&user)?;
        users.insert(user.id.clone(), user.clone());
        emails.insert(user.email.clone(), user.id.clone());
        Ok(user)
    }

    /// A synchronous accepted edit must actually persist, not silently lose a
    /// stale-write race (unlike best-effort background snapshots).
    fn commit_user_edit(&self, before: &User, next: User) -> Result<User> {
        if wallet::book_balance(before) != wallet::book_balance(&next) {
            return self.commit_wallet_change(before, next, WalletEventKind::OtherAdjustment, None);
        }
        let key = format!("user:{}", next.id);
        self.store.mutate::<User, _>(&key, move |current| {
            let current = current.ok_or_else(|| anyhow::anyhow!("user no longer exists"))?;
            anyhow::ensure!(
                current.version < next.version && next.follows_topup_receipts_of(&current),
                "user snapshot is behind storage"
            );
            Ok(next)
        })
    }

    fn commit_wallet_change(
        &self,
        before: &User,
        next: User,
        kind: WalletEventKind,
        reference: Option<String>,
    ) -> Result<User> {
        let change = WalletChange::new(before, kind, reference);
        wallet::mutate(&self.store, &before.id, move |current| {
            anyhow::ensure!(
                current.version < next.version && next.follows_topup_receipts_of(current),
                "wallet snapshot is behind storage"
            );
            Ok((next, Some(change)))
        })
    }

    fn finish_wallet_usage(&self, current: &mut User, mut next: User) -> bool {
        match self.commit_wallet_change(current, next.clone(), WalletEventKind::WalletUsage, None) {
            Ok(saved) => {
                *current = saved;
                true
            }
            Err(error) => {
                // Keep the preexisting charge semantics on storage failure: accrue it
                // in memory rather than giving away quota. Mark the loss of exact
                // evidence before any later snapshot or background retry can obscure it.
                tracing::error!(user = %current.id, %error, "Wallet usage journal unavailable");
                next.wallet_journal.gap = true;
                self.persist_async(&next);
                *current = next;
                false
            }
        }
    }

    pub fn update(&self, id: &str, mutator: impl FnOnce(&mut User)) -> Result<User> {
        let mut by_id = self.by_id.write();
        let current = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        let mut next = current.clone();
        mutator(&mut next);
        if next.group != current.group {
            next.usage_pack_group = None;
        }
        let changed_email = next.email != current.email;
        let mut emails = changed_email.then(|| self.by_email.write());
        if let Some(emails) = &emails {
            anyhow::ensure!(is_valid_email(&next.email), "invalid email format");
            anyhow::ensure!(
                !emails.get(&next.email).is_some_and(|owner| owner != id),
                "email already exists"
            );
        }
        next.version = current
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        let next = self.commit_user_edit(current, next)?;
        if let Some(emails) = &mut emails {
            emails.remove(&current.email);
            emails.insert(next.email.clone(), next.id.clone());
        }
        *current = next.clone();
        Ok(next)
    }

    pub(crate) fn usage_pack_group_users(&self) -> Vec<String> {
        self.by_id
            .read()
            .values()
            .filter(|user| user.owns_usage_pack_group())
            .map(|user| user.id.clone())
            .collect()
    }

    /// Fresh grants can install a group. An expiry or cancellation can only
    /// move a group that this code still owns. The revision fences grant replays.
    pub(crate) fn sync_usage_pack_group(
        &self,
        id: &str,
        grant_revision: Option<u64>,
        target: Option<(&str, &str)>,
    ) -> Result<String> {
        let mut users = self.by_id.write();
        let Some(current) = users.get_mut(id) else {
            return Ok(String::new());
        };
        let active = current
            .usage_pack_group
            .as_ref()
            .filter(|active| current.group == active.group);
        if grant_revision.is_some_and(|revision| revision != current.manual_group_revision)
            || (grant_revision.is_none() && active.is_none())
            || target.is_some_and(|(id, group)| {
                active.is_some_and(|active| id == active.subscription_id && group == active.group)
            })
        {
            return Ok(String::new());
        }
        let mut next = current.clone();
        if let Some((subscription_id, group)) = target {
            next.usage_pack_group = Some(UsagePackGroup {
                subscription_id: subscription_id.to_owned(),
                group: group.to_owned(),
                previous_group: active.map_or_else(
                    || {
                        current
                            .manual_group_baseline
                            .clone()
                            .filter(|baseline| !baseline.is_empty())
                            .unwrap_or_else(|| current.group.clone())
                    },
                    |active| active.previous_group.clone(),
                ),
            });
            next.group = group.to_owned();
        } else if let Some(active) = active {
            next.group.clone_from(&active.previous_group);
            next.usage_pack_group = None;
        }
        if next.group == current.group && next.usage_pack_group == current.usage_pack_group {
            return Ok(String::new());
        }
        let changed_group = if next.group != current.group {
            next.group.clone()
        } else {
            String::new()
        };
        next.version = current
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        *current = self.commit_user_edit(current, next)?;
        Ok(changed_group)
    }

    /// Clears usage-pack group ownership when the last effective pack ends.
    /// Prefers an active legacy upgrade group, otherwise restores the group
    /// remembered when the pack took ownership. A manual group change clears
    /// ownership first, so it is never overwritten here.
    pub(crate) fn release_usage_pack_group(
        &self,
        id: &str,
        fallback_group: Option<&str>,
    ) -> Result<String> {
        let mut users = self.by_id.write();
        let Some(current) = users.get_mut(id) else {
            return Ok(String::new());
        };
        let Some(active) = current
            .usage_pack_group
            .as_ref()
            .filter(|active| current.group == active.group)
            .cloned()
        else {
            return Ok(String::new());
        };
        let target = fallback_group
            .map(str::trim)
            .filter(|group| !group.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| active.previous_group.clone());
        let mut next = current.clone();
        next.usage_pack_group = None;
        if !target.is_empty() && next.group != target {
            next.group.clone_from(&target);
        }
        if next.group == current.group && next.usage_pack_group == current.usage_pack_group {
            return Ok(String::new());
        }
        let changed_group = if next.group != current.group {
            next.group.clone()
        } else {
            String::new()
        };
        next.version = current
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        *current = self.commit_user_edit(current, next)?;
        Ok(changed_group)
    }

    pub(crate) fn adjust_quota(
        &self,
        id: &str,
        operation_id: &str,
        delta: i64,
        reason: &str,
        actor: &str,
    ) -> std::result::Result<(QuotaAdjustment, bool), QuotaAdjustmentError> {
        let mut users = self.by_id.write();
        let current = users.get_mut(id).ok_or(QuotaAdjustmentError::MissingUser)?;
        if let Some(receipt) = current.quota_adjustments.get(operation_id) {
            if receipt.delta != delta || receipt.reason != reason || receipt.actor != actor {
                return Err(QuotaAdjustmentError::Conflict);
            }
            return Ok((receipt.clone(), false));
        }
        if delta == 0 || (delta < 0 && delta.unsigned_abs() > current.remaining() as u64) {
            return Err(QuotaAdjustmentError::InvalidBalance);
        }
        let mut next = current.clone();
        next.quota = next
            .quota
            .checked_add(delta)
            .filter(|quota| (0..=9_007_199_254_740_991).contains(quota))
            .ok_or(QuotaAdjustmentError::InvalidBalance)?;
        next.version = next.version.checked_add(1).ok_or_else(|| {
            QuotaAdjustmentError::Storage(anyhow::anyhow!("user version overflow"))
        })?;
        let receipt = QuotaAdjustment {
            delta,
            reason: reason.to_owned(),
            actor: actor.to_owned(),
            quota: next.quota,
            remaining: next.remaining(),
            recorded_at: chrono::Utc::now().timestamp(),
        };
        next.quota_adjustments
            .insert(operation_id.to_owned(), receipt.clone());
        *current = self
            .commit_wallet_change(
                current,
                next,
                WalletEventKind::ManualAdjustment,
                Some(operation_id.to_owned()),
            )
            .map_err(QuotaAdjustmentError::Storage)?;
        Ok((receipt, true))
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let mut users = self.by_id.write();
        if let Some(user) = users.get(id) {
            self.store.delete(&format!("user:{id}"))?;
            self.by_email.write().remove(&user.email);
            users.remove(id);
        }
        Ok(())
    }

    /// Cheap candidate filter for the maintenance worker; never used as proof.
    pub(crate) fn has_topup_receipt_hint(&self, id: &str, trade_no: &str, quota: i64) -> bool {
        self.by_id
            .read()
            .get(id)
            .and_then(|user| user.topup_receipts.get(trade_no))
            == Some(&quota)
    }

    /// Read only the persisted receipt for the requested user's exact top-up.
    /// The in-memory quota and potentially truncated journal are not proof.
    pub(crate) fn persisted_topup_receipt(&self, id: &str, trade_no: &str) -> Result<Option<i64>> {
        let user: User = self
            .store
            .get(&format!("user:{id}"))?
            .ok_or_else(|| anyhow::anyhow!("order owner record missing"))?;
        anyhow::ensure!(user.id == id, "order owner record mismatch");
        Ok(user.topup_receipts.get(trade_no).copied())
    }

    /// Durably credit one order, returning the amount actually recorded for it.
    ///
    /// Order settlement takes the order lock before this user lock; neither the
    /// storage closure nor any other user mutation acquires an order lock. Publish
    /// to memory only after persistence succeeds. Payment handlers run the full
    /// settlement off the async executor.
    pub(crate) fn credit_topup_once(&self, id: &str, trade_no: &str, quota: i64) -> Result<i64> {
        self.credit_receipt_once(id, trade_no, quota, WalletEventKind::Topup)
    }

    pub(crate) fn credit_redemption_once(
        &self,
        id: &str,
        redemption_id: &str,
        quota: i64,
    ) -> Result<i64> {
        anyhow::ensure!(quota > 0, "invalid redemption amount");
        self.credit_receipt_once(
            id,
            &format!("redemption:{redemption_id}"),
            quota,
            WalletEventKind::Redemption,
        )
    }

    fn credit_receipt_once(
        &self,
        id: &str,
        trade_no: &str,
        quota: i64,
        kind: WalletEventKind,
    ) -> Result<i64> {
        let mut by_id = self.by_id.write();
        let user = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        let trade_no = trade_no.to_owned();
        let receipt_key = trade_no.clone();
        let change = WalletChange::new(user, kind, Some(trade_no.clone()));
        let mut desired = user.clone();
        let saved = wallet::mutate(&self.store, id, move |current| {
            if current.topup_receipts.contains_key(&trade_no) {
                return Ok((current.clone(), None));
            }
            anyhow::ensure!(
                current.version <= desired.version && desired.follows_topup_receipts_of(current),
                "user snapshot is behind storage; unable to settle top-up"
            );
            anyhow::ensure!(
                !desired.topup_receipts.contains_key(&trade_no),
                "top-up receipt is missing from storage"
            );
            desired.quota = desired
                .quota
                .checked_add(quota)
                .ok_or_else(|| anyhow::anyhow!("top-up quota overflow"))?;
            desired.version = desired
                .version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
            desired.topup_receipts.insert(trade_no, quota);
            Ok((desired, Some(change)))
        })?;
        let credited = saved.topup_receipts[&receipt_key];
        // Never regress pending in-memory deductions on a replay.
        if saved.version >= user.version {
            *user = saved;
        }
        Ok(credited)
    }

    /// Credit a balance and journal row together. Wallet payment callbacks must
    /// use the dedicated order-idempotent credit_topup_once entry point.
    pub(crate) fn add_quota_with_kind(
        &self,
        id: &str,
        delta: i64,
        kind: WalletEventKind,
    ) -> Result<User> {
        let mut by_id = self.by_id.write();
        let user = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        if delta == 0 {
            return Ok(user.clone());
        }
        let mut next = user.clone();
        next.quota = next
            .quota
            .checked_add(delta)
            .ok_or_else(|| anyhow::anyhow!("wallet quota overflow"))?;
        next.version = next
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        let saved = self.commit_wallet_change(user, next, kind, None)?;
        *user = saved.clone();
        Ok(saved)
    }

    #[cfg(test)]
    pub fn add_quota_atomic(&self, id: &str, delta: i64) -> Result<User> {
        self.add_quota_with_kind(id, delta, WalletEventKind::OtherAdjustment)
    }

    #[cfg(test)]
    pub fn add_quota(&self, id: &str, amount: i64) -> Result<()> {
        self.add_quota_atomic(id, amount)?;
        Ok(())
    }

    pub(crate) fn balance_purchase(
        &self,
        id: &str,
        operation_id: &str,
    ) -> (Option<BalancePurchase>, bool) {
        let users = self.by_id.read();
        let Some(user) = users.get(id) else {
            return (None, false);
        };
        (
            user.balance_purchases.get(operation_id).cloned(),
            user.balance_purchases
                .values()
                .any(|entry| !entry.completed),
        )
    }

    pub(crate) fn is_active_user(&self, id: &str) -> bool {
        self.by_id
            .read()
            .get(id)
            .is_some_and(|user| user.status == "active")
    }

    pub(crate) fn has_pending_balance_purchase(&self, id: &str) -> bool {
        self.by_id.read().get(id).is_some_and(|user| {
            user.balance_purchases
                .values()
                .any(|entry| !entry.completed)
        })
    }

    pub(crate) fn renewal_consent(&self, id: &str) -> Option<RenewalConsent> {
        self.by_id.read().get(id)?.auto_renew.clone()
    }

    pub(crate) fn has_paid_subscription(&self, id: &str, subscription_id: &str) -> bool {
        self.by_id.read().get(id).is_some_and(|user| {
            user.balance_purchases.values().any(|entry| {
                entry.completed
                    && entry.order.status == "paid"
                    && entry.plan.price > 0.0
                    && entry.subscription.id == subscription_id
            })
        })
    }

    pub(crate) fn due_renewal_users(&self, now: i64) -> Vec<String> {
        self.by_id
            .read()
            .values()
            .filter(|user| {
                user.auto_renew.as_ref().is_some_and(|consent| {
                    consent.next_due_at <= now
                        && (consent.status == RenewalStatus::Enabled
                            || user
                                .balance_purchases
                                .get(&renewal_operation_id(&consent.subscription_id))
                                .is_some_and(|receipt| !receipt.completed))
                })
            })
            .map(|user| user.id.clone())
            .collect()
    }

    pub(crate) fn edit_renewal(
        &self,
        id: &str,
        expected: Option<&RenewalConsent>,
        mut next: RenewalConsent,
    ) -> Result<RenewalConsent> {
        let mut users = self.by_id.write();
        let user = users
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        anyhow::ensure!(
            user.auto_renew.as_ref() == expected,
            "renewal consent changed"
        );
        if next.status == RenewalStatus::Enabled {
            anyhow::ensure!(user.status == "active", "user inactive");
            anyhow::ensure!(
                !user
                    .balance_purchases
                    .values()
                    .any(|entry| !entry.completed),
                "purchase needs recovery before changing consent"
            );
        }
        next.revision = expected
            .map_or(0, |existing| existing.revision)
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("consent version overflow"))?;
        let mut snapshot = user.clone();
        snapshot.auto_renew = Some(next.clone());
        snapshot.version = snapshot
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        *user = self.commit_user_edit(user, snapshot)?;
        Ok(next)
    }

    pub(crate) fn begin_durable_balance_purchase(
        &self,
        id: &str,
        operation_id: &str,
        amount: i64,
        purchase: BalancePurchase,
    ) -> Result<Option<BalancePurchase>> {
        self.begin_durable_purchase(id, operation_id, amount, purchase, None)
    }

    pub(crate) fn begin_durable_renewal(
        &self,
        id: &str,
        consent: &RenewalConsent,
        purchase: BalancePurchase,
    ) -> Result<Option<BalancePurchase>> {
        self.begin_durable_purchase(
            id,
            &renewal_operation_id(&consent.subscription_id),
            consent.amount_quota,
            purchase,
            Some(consent),
        )
    }

    fn begin_durable_purchase(
        &self,
        id: &str,
        operation_id: &str,
        amount: i64,
        mut purchase: BalancePurchase,
        renewal: Option<&RenewalConsent>,
    ) -> Result<Option<BalancePurchase>> {
        anyhow::ensure!(
            amount >= 0
                && purchase.subscription.user_id == id
                && purchase.order.user_id == id
                && !purchase.completed,
            "invalid subscription purchase"
        );
        let mut users = self.by_id.write();
        let user = users
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        if let Some(existing) = user.balance_purchases.get(operation_id) {
            anyhow::ensure!(
                existing.plan.id == purchase.plan.id,
                "operation plan changed"
            );
            return Ok(Some(existing.clone()));
        }
        anyhow::ensure!(
            !user
                .balance_purchases
                .values()
                .any(|entry| !entry.completed),
            "another purchase needs recovery"
        );
        if let Some(consent) = renewal {
            anyhow::ensure!(
                user.status == "active"
                    && user.auto_renew.as_ref() == Some(consent)
                    && consent.status == RenewalStatus::Enabled
                    && consent.next_due_at <= purchase.subscription.start_time
                    && consent.plan_id == purchase.plan.id
                    && consent.amount_cny == purchase.order.amount
                    && amount > 0
                    && (purchase.subscription.upgrade_group.is_empty()
                        || (purchase.subscription.usage_pack_tier().is_some()
                            && purchase.subscription.pack_group_revision.is_some()
                            && crate::plan::usage_pack::plan_ratio(&purchase.plan).is_some()
                            && purchase.subscription.upgrade_group
                                == purchase.plan.upgrade_group.trim()))
                    && purchase.subscription.downgrade_group.is_empty(),
                "wallet renewal is not authorized"
            );
        }
        if user.remaining() < amount {
            return Ok(None);
        }
        let mut next = user.clone();
        let upgrade = &purchase.subscription.upgrade_group;
        if purchase.subscription.usage_pack_tier().is_some() {
            if renewal.is_none() {
                purchase.subscription.pack_group_revision = Some(user.manual_group_revision());
            }
        } else if !upgrade.is_empty() {
            if &user.group != upgrade {
                purchase
                    .subscription
                    .prev_user_group
                    .clone_from(&user.group);
                next.group.clone_from(upgrade);
                next.usage_pack_group = None;
            } else if purchase.subscription.prev_user_group.trim().is_empty() {
                // The group was already active from another entitlement.
                // Remember the administrator's baseline so expiry cannot leave
                // a stale upgrade group behind.
                purchase.subscription.prev_user_group = user
                    .manual_group_baseline
                    .clone()
                    .filter(|baseline| !baseline.is_empty())
                    .unwrap_or_else(|| user.group.clone());
            }
        }
        next.quota = next
            .quota
            .checked_sub(amount)
            .ok_or_else(|| anyhow::anyhow!("subscription quota underflow"))?;
        next.version = next
            .version
            .checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
        next.balance_purchases
            .insert(operation_id.to_owned(), purchase.clone());
        *user = if let Some(consent) = renewal {
            let consent = consent.clone();
            let change = WalletChange::new(
                user,
                WalletEventKind::SubscriptionPurchase,
                Some(purchase.order.order_no.clone()),
            );
            wallet::mutate(&self.store, id, move |current| {
                anyhow::ensure!(
                    current.status == "active"
                        && current.auto_renew.as_ref() == Some(&consent)
                        && current.version < next.version
                        && next.follows_topup_receipts_of(current)
                        && current.remaining() >= amount,
                    "stored renewal consent or wallet snapshot changed"
                );
                Ok((next, Some(change)))
            })?
        } else {
            self.commit_wallet_change(
                user,
                next,
                WalletEventKind::SubscriptionPurchase,
                Some(purchase.order.order_no.clone()),
            )?
        };
        Ok(Some(purchase))
    }

    pub(crate) fn complete_durable_balance_purchase(
        &self,
        id: &str,
        operation_id: &str,
    ) -> Result<()> {
        // Preserve all balance/activity mutations that occurred during provisioning.
        let mut users = self.by_id.write();
        let user = users
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        let mut next = user.clone();
        let entry = next
            .balance_purchases
            .get_mut(operation_id)
            .ok_or_else(|| anyhow::anyhow!("pending purchase not found"))?;
        if !entry.completed {
            entry.completed = true;
            if operation_id.starts_with(OP_PREFIX) {
                if let Some(consent) = next.auto_renew.as_mut().filter(|consent| {
                    renewal_operation_id(&consent.subscription_id) == operation_id
                }) {
                    // Provision an already debited cycle even after disable, but
                    // never re-enable it or debit for a missed historical cycle.
                    consent.subscription_id.clone_from(&entry.subscription.id);
                    consent.next_due_at = entry.subscription.end_time;
                    consent.revision = consent
                        .revision
                        .checked_add(1)
                        .ok_or_else(|| anyhow::anyhow!("consent version overflow"))?;
                }
            }
            next.version = next
                .version
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("user version overflow"))?;
            let saved = self.commit_user_edit(user, next)?;
            *user = saved;
        }
        Ok(())
    }

    /// Check and apply the balance charge and group upgrade together. A rejected
    /// payment or a failed user snapshot write must not publish a group change.
    #[cfg(test)]
    pub(crate) fn begin_subscription_purchase(
        &self,
        id: &str,
        amount: i64,
        upgrade_group: &str,
        order_no: &str,
    ) -> Result<Option<SubscriptionPurchaseDebit>> {
        anyhow::ensure!(amount >= 0, "negative subscription cost");
        let mut by_id = self.by_id.write();
        let user = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        if user.remaining() < amount {
            return Ok(None);
        }

        let previous_group =
            (!upgrade_group.is_empty() && user.group != upgrade_group).then(|| user.group.clone());
        if amount > 0 || previous_group.is_some() {
            let mut next = user.clone();
            next.quota = next
                .quota
                .checked_sub(amount)
                .ok_or_else(|| anyhow::anyhow!("subscription quota underflow"))?;
            if previous_group.is_some() {
                next.group = upgrade_group.to_owned();
            }
            next.bump_version();
            *user = self.commit_wallet_change(
                user,
                next,
                WalletEventKind::SubscriptionPurchase,
                Some(order_no.to_owned()),
            )?;
        }
        Ok(Some(SubscriptionPurchaseDebit {
            amount,
            previous_group,
            upgrade_group: upgrade_group.to_owned(),
            order_no: order_no.to_owned(),
        }))
    }

    /// Compensate when creating the subscription fails. Retain unrelated
    /// balance changes and do not overwrite a newer move to another group.
    #[cfg(test)]
    pub(crate) fn rollback_subscription_purchase(
        &self,
        id: &str,
        debit: SubscriptionPurchaseDebit,
    ) -> Result<()> {
        let mut by_id = self.by_id.write();
        let user = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        let restore_group = debit
            .previous_group
            .filter(|_| user.group == debit.upgrade_group);
        if debit.amount == 0 && restore_group.is_none() {
            return Ok(());
        }
        let mut next = user.clone();
        next.quota = next
            .quota
            .checked_add(debit.amount)
            .ok_or_else(|| anyhow::anyhow!("subscription refund overflow"))?;
        if let Some(previous) = restore_group {
            next.group = previous;
        }
        next.bump_version();
        *user = self.commit_wallet_change(
            user,
            next,
            WalletEventKind::SubscriptionRefund,
            Some(debit.order_no),
        )?;
        Ok(())
    }

    /// 扣除已用配额，返回是否成功（余额不足则不扣）
    #[cfg(test)]
    pub fn try_charge(&self, id: &str, amount: i64) -> bool {
        self.try_charge_with_receipt(id, amount) != crate::plan::DirectChargeOutcome::Rejected
    }

    pub(crate) fn try_charge_with_receipt(
        &self,
        id: &str,
        amount: i64,
    ) -> crate::plan::DirectChargeOutcome {
        use crate::plan::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        if amount <= 0 {
            return Confirmed;
        }
        let mut by_id = self.by_id.write();
        let user = match by_id.get_mut(id) {
            Some(u) => u,
            None => return Rejected,
        };
        if user.remaining() < amount {
            return Rejected;
        }
        let mut next = user.clone();
        next.used_quota = next.used_quota.saturating_add(amount);
        next.bump_version();
        if self.finish_wallet_usage(user, next) {
            Confirmed
        } else {
            Unconfirmed
        }
    }

    /// 扣费或记欠账（P0-1：单发计费路径的原子入口）。
    ///
    /// 与 [`try_charge_with_receipt`](Self::try_charge_with_receipt) 的区别：余额不足时**不吞单**——
    /// 全额计入 `used_quota`，超出 `quota` 的增量累计进 `overdraft_quota`
    /// （与 [`settle_quota_with_breakdown`](Self::settle_quota_with_breakdown) 的欠账口径逐字一致）。
    /// 单发 `charge_usage` 端点（completions/embeddings/images/responses/
    /// audio）此前在余额不足时整单不扣费、日志 cost=0，可无限白嫖；改走
    /// 本入口后至少如实记账，且 `remaining()` 归零后入口预检会拦住后续请求。
    ///
    /// 返回 false 仅表示用户不存在（不存在就无处记账）。
    #[cfg(test)]
    pub fn charge_or_overdraft(&self, id: &str, amount: i64) -> bool {
        !matches!(
            self.charge_or_overdraft_with_receipt(id, amount),
            WalletUsageOutcome::Rejected
        )
    }

    /// Preserve the debit/debt semantics while reporting durable evidence.
    pub(crate) fn charge_or_overdraft_with_receipt(
        &self,
        id: &str,
        amount: i64,
    ) -> WalletUsageOutcome {
        use WalletUsageOutcome::{Confirmed, Rejected, Unconfirmed};
        if amount <= 0 {
            return Confirmed(WalletUsageReceipt {
                applied: 0,
                overdraft: 0,
            });
        }
        let mut by_id = self.by_id.write();
        let Some(user) = by_id.get_mut(id) else {
            return Rejected;
        };
        let mut next = user.clone();
        let over = accrue_usage(
            &mut next.used_quota,
            &mut next.overdraft_quota,
            Some(next.quota),
            amount,
        );
        if over > 0 {
            tracing::warn!(
                user = %next.id,
                overdraft_delta = over,
                used_quota = next.used_quota,
                quota = next.quota,
                "direct charge exceeded user quota; recorded as overdraft"
            );
        }
        next.bump_version();
        let applied = next.used_quota.saturating_sub(user.used_quota);
        if self.finish_wallet_usage(user, next) {
            Confirmed(WalletUsageReceipt {
                applied,
                overdraft: over,
            })
        } else {
            Unconfirmed
        }
    }

    /// Take one paired observation around the existing wallet write guard.
    fn with_wallet_quota_write<T>(
        &self,
        operation: WalletQuotaLockOp,
        update: impl FnOnce(&mut HashMap<String, User>) -> T,
    ) -> T {
        let waiting = operation.should_sample().then(Instant::now);
        let mut by_id = self.by_id.write();
        let acquired = waiting.map(|_| Instant::now());
        let result = update(&mut by_id);
        let finished = acquired.map(|_| Instant::now());
        drop(by_id);
        if let (Some(waiting), Some(acquired), Some(finished)) = (waiting, acquired, finished) {
            operation.record(
                acquired.duration_since(waiting),
                finished.duration_since(acquired),
            );
        }
        result
    }

    /// 预留配额（P0-2：逐笔预留，返回 token）。
    ///
    /// 在请求发起前调用，把 `amount` 冻结为一笔带 token 的预留记录。
    /// 请求完成后由 `settle_quota(uid, token, actual)` 结算或
    /// `release_quota(uid, token)` 取消；超时回收只清过期条目，
    /// 并发请求各自持有 token、互不误伤。
    ///
    /// 返回 `Some(token)` 表示预留成功（token=0 表示 amount<=0 的空预留）；
    /// `None` 表示余额不足。
    pub fn reserve_quota(&self, id: &str, amount: i64) -> Option<u64> {
        if amount <= 0 {
            return Some(0);
        }
        let (token, snapshot) =
            self.with_wallet_quota_write(WalletQuotaLockOp::Reserve, |by_id| {
                let user = by_id.get_mut(id)?;
                if user.remaining() < amount {
                    return None;
                }
                let token = user.next_reservation_token.wrapping_add(1);
                user.next_reservation_token = token;
                user.reservations.push(ReservationEntry {
                    token,
                    amount,
                    at: chrono::Utc::now().timestamp(),
                });
                user.bump_version();
                Some((token, user.clone()))
            })?;
        // 锁外异步落盘（并发安全：后续修改会再次落盘最新值）
        self.persist_async(&snapshot);
        Some(token)
    }

    /// 结算预留配额（P0-2：按 token 精确摘除；P0-3：超额记 overdraft）。
    ///
    /// 摘除该 token 的预留并把 `actual` 计入 `used_quota`。若结算后
    /// `used_quota` 超过 `quota`，本次新增的超出部分累计进 `overdraft_quota`
    /// —— 债务照记不白送，同时 `remaining()` 以 0 为下限不会为负。
    #[cfg(test)]
    pub fn settle_quota(&self, id: &str, token: u64, actual: i64) {
        let _ = self.settle_quota_with_receipt(id, token, actual);
    }

    /// Applied wallet usage with a durably committed journal entry. A missing
    /// hold or an in-memory/storage-fallback charge is not durable evidence.
    pub(crate) fn settle_quota_with_receipt(
        &self,
        id: &str,
        token: u64,
        actual: i64,
    ) -> Option<i64> {
        self.settle_quota_with_breakdown(id, token, actual)
            .map(|receipt| receipt.applied)
    }

    pub(crate) fn settle_quota_with_breakdown(
        &self,
        id: &str,
        token: u64,
        actual: i64,
    ) -> Option<WalletUsageReceipt> {
        if token == 0 {
            return None;
        }
        let actual = actual.max(0);
        self.with_wallet_quota_write(WalletQuotaLockOp::Settle, |by_id| {
            let user = by_id.get_mut(id)?;
            // A removed reservation is no longer chargeable (including a retry of
            // a completed settlement). Do not emit a second wallet debit.
            let pos = user.reservations.iter().position(|r| r.token == token)?;
            let mut next = user.clone();
            next.reservations.remove(pos);
            let over = accrue_usage(
                &mut next.used_quota,
                &mut next.overdraft_quota,
                Some(next.quota),
                actual,
            );
            if over > 0 {
                tracing::warn!(
                    user = %next.id,
                    overdraft_delta = over,
                    used_quota = next.used_quota,
                    quota = next.quota,
                    "settle_quota exceeded user quota; recorded as overdraft"
                );
            }
            next.bump_version();
            if actual > 0 {
                let applied = next.used_quota.saturating_sub(user.used_quota);
                self.finish_wallet_usage(user, next)
                    .then_some(WalletUsageReceipt {
                        applied,
                        overdraft: over,
                    })
            } else {
                *user = next;
                self.persist_async(user);
                Some(WalletUsageReceipt {
                    applied: 0,
                    overdraft: 0,
                })
            }
        })
    }

    /// 释放预留配额（P0-2：按 token 精确归还，不产生任何消费）。
    ///
    /// 请求失败、预留回滚、预留超时回收都走这里。按 token 摘除对应预留，
    /// 不依赖任何「当前预留量」钳制，并发请求互不干扰。
    pub fn release_quota(&self, id: &str, token: u64) {
        if token == 0 {
            return;
        }
        let Some(snapshot) = self.with_wallet_quota_write(WalletQuotaLockOp::Release, |by_id| {
            let user = by_id.get_mut(id)?;
            let pos = user.reservations.iter().position(|r| r.token == token)?;
            user.reservations.remove(pos);
            user.bump_version();
            Some(user.clone())
        }) else {
            return;
        };
        self.persist_async(&snapshot);
    }

    /// 回收超时未结算的预留（P0-2：只清 `at < cutoff` 的逐笔条目）。
    ///
    /// 进程崩溃 / 流式请求挂死会让预留永久冻结；周期任务按每笔预留的时间戳
    /// 判断超时（默认 30 分钟，远超单请求上限），只归还过期那几笔，
    /// 仍在进行中的并发预留不受影响。返回被回收的账号数。
    pub fn release_stale_reservations(&self, ttl_secs: i64) -> u64 {
        let cutoff = chrono::Utc::now().timestamp() - ttl_secs;
        let mut count = 0u64;
        let mut dirty: Vec<User> = Vec::new();
        {
            let mut by_id = self.by_id.write();
            for user in by_id.values_mut() {
                let before = user.reservations.len();
                user.reservations.retain(|r| r.at >= cutoff);
                if user.reservations.len() != before {
                    user.bump_version();
                    dirty.push(user.clone());
                    count += 1;
                }
            }
        }
        // 锁外异步落盘（P1-4：version 单调校验防乱序覆盖；put_async 内部记错误日志）
        for snapshot in &dirty {
            self.persist_async(snapshot);
        }
        count
    }
    /// 通过邀请码查找用户（对齐 new-api GetUserIdByAffCode）
    pub fn get_by_aff_code(&self, code: &str) -> Option<User> {
        let code = code.trim();
        if code.is_empty() {
            return None;
        }
        self.by_id
            .read()
            .values()
            .find(|u| u.aff_code == code)
            .cloned()
    }

    /// 确保用户拥有邀请码（无则生成 4 位随机码，对齐 new-api GenAffCode）。
    /// 冲突时重试（62^4 = 14M 空间，用户量级内碰撞概率极低）。
    pub fn ensure_aff_code(&self, id: &str) -> Result<String> {
        {
            let by_id = self.by_id.read();
            if let Some(u) = by_id.get(id) {
                if !u.aff_code.is_empty() {
                    return Ok(u.aff_code.clone());
                }
            }
        }
        self.update(id, |u| {
            if u.aff_code.is_empty() {
                u.aff_code = gen_aff_code();
            }
        })?;
        Ok(self
            .by_id
            .read()
            .get(id)
            .map(|u| u.aff_code.clone())
            .unwrap_or_default())
    }

    /// 记录一次成功邀请：邀请人 aff_count+1、双方奖励入账。
    ///
    /// 在注册事务内调用（注册携带有效邀请码时）；奖励值为 0 时跳过入账
    /// 但仍计数。返回 (邀请人奖励, 新用户奖励) 实际入账值。
    pub fn record_aff(
        &self,
        inviter_id: &str,
        invitee_id: &str,
        quota_for_inviter: i64,
        quota_for_invitee: i64,
    ) -> Result<(i64, i64)> {
        // 邀请人：计数 + 奖励进 aff 余额（需划转才可消费，防刷）
        self.update(inviter_id, |u| {
            u.aff_count += 1;
            if quota_for_inviter > 0 {
                u.aff_quota += quota_for_inviter;
                u.aff_history_quota += quota_for_inviter;
            }
        })?;
        // 新用户：奖励直接进可用配额（注册即用）
        if quota_for_invitee > 0 {
            self.add_quota_with_kind(invitee_id, quota_for_invitee, WalletEventKind::Referral)?;
        }
        Ok((quota_for_inviter.max(0), quota_for_invitee.max(0)))
    }

    /// 邀请奖励划转：aff_quota → 可用配额（对齐 new-api TransferAffQuotaToQuota）。
    /// 返回实际划转额度（余额不足时全部划转）。
    pub fn transfer_aff_quota(&self, id: &str) -> Result<i64> {
        let mut by_id = self.by_id.write();
        let user = by_id
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("user not found"))?;
        let amount = user.aff_quota;
        if amount <= 0 {
            return Ok(0);
        }
        let mut next = user.clone();
        next.aff_quota = 0;
        next.quota = next
            .quota
            .checked_add(amount)
            .ok_or_else(|| anyhow::anyhow!("referral quota overflow"))?;
        next.bump_version();
        *user = self.commit_wallet_change(user, next, WalletEventKind::Referral, None)?;
        Ok(amount)
    }

    /// 生成随机默认密码 (8 位)
    #[allow(dead_code)] // 预留/未接线（见 main.rs 债务清单）
    pub fn random_password() -> String {
        let mut rng = rand::thread_rng();
        (0..8)
            .map(|_| {
                let n = rng.gen_range(0..36);
                if n < 10 {
                    (b'0' + n) as char
                } else {
                    (b'a' + n - 10) as char
                }
            })
            .collect()
    }
}

/// 验证邮箱格式
fn is_valid_email(email: &str) -> bool {
    let email = email.trim();
    if email.is_empty() || email.len() > 254 {
        return false;
    }
    let parts: Vec<&str> = email.splitn(2, '@').collect();
    if parts.len() != 2 {
        return false;
    }
    let (local, domain) = (parts[0], parts[1]);
    if local.is_empty() || local.len() > 64 || domain.is_empty() || domain.len() > 255 {
        return false;
    }
    if !domain.contains('.') {
        return false;
    }
    true
}

fn run_cpu_blocking<T>(f: impl FnOnce() -> T) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(f)
        }
        _ => f(),
    }
}

/// Argon2 密码哈希
pub fn hash_password(password: &str) -> String {
    run_cpu_blocking(|| {
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .expect("argon2 hash")
            .to_string()
    })
}

/// 验证密码
pub fn verify_password(password: &str, hash: &str) -> bool {
    // 兼容旧 SHA256 格式
    if hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(password.as_bytes());
        let expected = hex::encode(hasher.finalize());
        return expected.len() == hash.len()
            && expected
                .bytes()
                .zip(hash.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
    }
    // argon2 验证（CPU 密集，多线程运行时走 block_in_place 避免阻塞 async worker）
    run_cpu_blocking(|| {
        PasswordHash::new(hash)
            .and_then(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed))
            .is_ok()
    })
}

/// 生成 4 位随机邀请码（对齐 new-api GenAffCode：字母+数字）
pub fn gen_aff_code() -> String {
    const CHARSET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    (0..4)
        .map(|_| CHARSET[rand::thread_rng().gen_range(0..CHARSET.len())] as char)
        .collect()
}

/// 生成随机 trade_no
pub fn new_trade_no(prefix: &str, user_id: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let rand: String = (0..6)
        .map(|_| {
            let n = rand::thread_rng().gen_range(0..36);
            if n < 10 {
                (b'0' + n) as char
            } else {
                (b'a' + n - 10) as char
            }
        })
        .collect();
    format!("{prefix}{user_id}NO{rand}{now}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    /// 升级前写入的 `user:*` 记录没有 `email` 键（首版 User 只有 username，
    /// email 是 `2eae0f0f2` 才加的）。这条钉住「旧记录必须仍能读出来」——
    /// 把 `#[serde(default)]` 从 `email` 上拿掉，它会因 missing field 直接红。
    #[test]
    fn legacy_user_record_without_email_still_deserializes() {
        let legacy = serde_json::json!({
            "id": "u-legacy",
            "username": "老用户",
            "password": "argon2-hash",
            "quota": 100,
            "used_quota": 40
        });
        let u: User = serde_json::from_value(legacy).expect("旧记录（无 email）必须能读");
        assert_eq!(u.id, "u-legacy");
        assert_eq!(u.username, "老用户");
        // 缺 email 时落到空串（不是报错），调用侧按 DEFAULT_ADMIN_EMAIL / username 兜
        assert_eq!(u.email, "");
        assert_eq!(u.quota, 100);
        assert_eq!(u.used_quota, 40);
    }

    /// 一条值不是合法 JSON 的 `user:` 记录**不能**让整张用户表加载失败。
    ///
    /// 线上实况：PG 里两条 `user:` 记录是 Ruby inspect 输出（`{id: …, email: …}`
    /// 而不是 JSON），旧实现 `get::<User>(key)?` 直接冒泡 → 整表失败 → 按空表运行
    /// → 登录全挂 → 系统误判首次启动、创建随机密码 admin 覆盖原密码。
    ///
    /// 这条钉住：坏记录被跳过（WARN 点名 key），好记录照常加载。
    #[test]
    fn one_corrupt_user_record_does_not_fail_the_whole_table() {
        let s = store();
        // 一条好的（其余字段走 serde 默认，等价于旧记录形态）
        let good: User = serde_json::from_value(serde_json::json!({
            "id": "u-good",
            "email": "good@aigx.local",
            "username": "good",
            "password": "hash",
        }))
        .unwrap();
        s.store.put("user:u-good", &good).unwrap();
        // 一条坏的：值不是 JSON（直接写裸文本）
        s.store
            .put_raw(
                "user:u-bad",
                "{id: u-bad, email: bad@aigx.local, password: =19=19456}",
            )
            .unwrap();

        s.load().expect("单条坏记录不该让整表失败");
        assert!(s.get_by_id("u-good").is_some(), "好记录必须加载进来");
        assert!(s.get_by_email("good@aigx.local").is_some());
        assert!(s.get_by_id("u-bad").is_none(), "坏记录被跳过");
    }

    fn store() -> UserStore {
        UserStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn projected_pages_are_stable_across_timestamp_ties_and_filter_before_paging() {
        let users = store();
        for (id, created_at) in [("c", 1), ("b", 2), ("a", 2), ("d", 4)] {
            let row: User = serde_json::from_value(serde_json::json!({
                "id": id, "username": id, "email": id, "password": "", "created_at": created_at
            }))
            .unwrap();
            users.by_id.write().insert(id.to_owned(), row);
        }
        let page =
            |start| users.project_page(start, 1, |u| (u.id != "d").then_some(0), |u| u.id.clone());
        assert_eq!(page(0), (vec!["a".to_string()], 3));
        assert_eq!(page(1), (vec!["b".to_string()], 3));
        assert_eq!(page(2), (vec!["c".to_string()], 3));
        assert_eq!(page(usize::MAX), (Vec::new(), 3));
    }

    #[test]
    fn rejected_profile_update_never_changes_balance_or_email_index() {
        let s = store();
        let user = s.create("profile@test.com", "pw", Role::User, 100).unwrap();
        let other = s.create("occupied@test.com", "pw", Role::User, 1).unwrap();
        assert!(s
            .update(&user.id, |draft| {
                draft.email.clone_from(&other.email);
                draft.quota = 1;
            })
            .is_err());
        assert_eq!(s.get_by_email(&user.email).unwrap().quota, 100);
        assert_eq!(s.get_by_email(&other.email).unwrap().id, other.id);
        s.store.delete(&format!("user:{}", user.id)).unwrap();
        assert!(s
            .update(&user.id, |draft| draft.remark = "not saved".into())
            .is_err());
        assert!(s.get_by_id(&user.id).unwrap().remark.is_empty());
    }

    #[test]
    fn adjustment_is_durable_idempotent_and_respects_pending_holds() {
        let dir = TempDir::new().unwrap();
        let files = Arc::new(FileStore::new(dir.path().to_owned()));
        let s = UserStore::new(files.clone());
        let user = s.create("wallet@test.com", "pw", Role::User, 100).unwrap();
        assert!(s.reserve_quota(&user.id, 40).is_some());
        assert!(matches!(
            s.adjust_quota(&user.id, "bad", -61, "return", "admin"),
            Err(QuotaAdjustmentError::InvalidBalance)
        ));
        let (first, applied) = s
            .adjust_quota(&user.id, "op-1", -20, "return", "admin")
            .unwrap();
        assert!(applied);
        assert_eq!(first.remaining, 40);
        let restarted = UserStore::new(files);
        restarted.load().unwrap();
        let (replay, applied) = restarted
            .adjust_quota(&user.id, "op-1", -20, "return", "admin")
            .unwrap();
        assert!(!applied);
        assert_eq!(first, replay);
        assert_eq!(restarted.get_by_id(&user.id).unwrap().quota, 80);
        assert!(matches!(
            restarted.adjust_quota(&user.id, "op-1", 20, "different", "admin"),
            Err(QuotaAdjustmentError::Conflict)
        ));
    }

    #[test]
    fn balance_purchase_recovers_after_debit_and_order_without_double_charge() {
        let dir = TempDir::new().unwrap();
        let files = Arc::new(FileStore::new(dir.path().to_owned()));
        let users = UserStore::new(files.clone());
        let user = users
            .create("subscription@test.com", "pw", Role::User, 100)
            .unwrap();
        let purchase: BalancePurchase = serde_json::from_value(serde_json::json!({
            "plan": {"id": "plan", "name": "Plan", "created_at": 1, "updated_at": 1},
            "subscription": {"id": "stable-sub", "user_id": user.id, "plan_id": "plan",
                "start_time": 1, "end_time": 100, "created_at": 1, "upgrade_group": "premium"},
            "order": {"order_no": "stable-order", "user_id": user.id, "plan_id": "plan",
                "plan_name": "Plan", "order_type": "new", "period": "month", "create_time": 1,
                "status": "paid"},
            "completed": false
        }))
        .unwrap();
        assert!(users
            .begin_durable_balance_purchase(&user.id, "op-1", 101, purchase.clone())
            .unwrap()
            .is_none());
        assert!(!users.balance_purchase(&user.id, "op-1").1);
        users
            .begin_durable_balance_purchase(&user.id, "op-1", 40, purchase.clone())
            .unwrap()
            .unwrap();
        assert!(users
            .begin_durable_balance_purchase(&user.id, "op-2", 40, purchase.clone())
            .is_err());
        drop(users);
        let users = UserStore::new(files.clone());
        users.load().unwrap();
        let receipt = users.balance_purchase(&user.id, "op-1").0.unwrap();
        assert_eq!(receipt.subscription.prev_user_group, "default");
        assert!(!receipt.completed);
        users
            .begin_durable_balance_purchase(&user.id, "op-1", 40, purchase)
            .unwrap()
            .unwrap();
        let orders = crate::payment::subscription_order::SubscriptionOrderStore::new(files.clone());
        orders
            .get_or_create_purchase(receipt.order.clone())
            .unwrap();
        drop(orders);
        let orders = crate::payment::subscription_order::SubscriptionOrderStore::new(files.clone());
        orders.load().unwrap();
        let subs = crate::plan::subscription::SubscriptionStore::new(files.clone());
        assert_eq!(
            orders
                .get_or_create_purchase(receipt.order.clone())
                .unwrap()
                .order_no,
            "stable-order"
        );
        let mut already_used = subs
            .get_or_create_purchase(receipt.subscription.clone())
            .unwrap();
        already_used.amount_used = 9;
        subs.create(already_used).unwrap();
        assert_eq!(
            subs.get_or_create_purchase(receipt.subscription)
                .unwrap()
                .amount_used,
            9
        );
        users
            .complete_durable_balance_purchase(&user.id, "op-1")
            .unwrap();
        drop(users);
        let users = UserStore::new(files);
        users.load().unwrap();
        assert!(
            users
                .balance_purchase(&user.id, "op-1")
                .0
                .unwrap()
                .completed
        );
        assert_eq!(users.get_by_id(&user.id).unwrap().quota, 60);
    }

    #[test]
    fn manual_group_assignment_persists_baseline_without_inferring_legacy_groups() {
        let dir = TempDir::new().unwrap();
        let files = Arc::new(FileStore::new(dir.path().to_owned()));
        let users = UserStore::new(files.clone());
        let user = users
            .create("baseline@test.com", "pw", Role::User, 100)
            .unwrap();
        assert_eq!(user.manual_group_baseline.as_deref(), Some("default"));
        // Simulate a pre-existing user who was previously moved into Plus by a
        // purchase. The old record cannot say who assigned that group.
        users
            .update(&user.id, |u| {
                u.group = "Plus".into();
                u.manual_group_baseline = None;
            })
            .unwrap();
        drop(users);
        let users = UserStore::new(files.clone());
        let old = users.get_by_id(&user.id).unwrap();
        assert_eq!(old.group, "Plus");
        assert!(old.manual_group_baseline.is_none());
        users
            .update(&user.id, |u| u.edit_manual_group("Plus"))
            .unwrap();
        assert!(users
            .get_by_id(&user.id)
            .unwrap()
            .manual_group_baseline
            .is_none());
        users
            .update(&user.id, |u| u.edit_manual_group("Basic"))
            .unwrap();
        // An entitlement assignment changes the effective group, not the
        // administrator's recorded baseline.
        users.update(&user.id, |u| u.group = "Pro".into()).unwrap();
        drop(users);
        let saved = UserStore::new(files).get_by_id(&user.id).unwrap();
        assert_eq!(saved.group, "Pro");
        assert_eq!(saved.manual_group_baseline.as_deref(), Some("Basic"));
    }

    #[test]
    fn wallet_renewal_honors_spendable_balance_and_disable_across_restart() {
        let dir = TempDir::new().unwrap();
        let files = Arc::new(FileStore::new(dir.path().to_owned()));
        let users = UserStore::new(files.clone());
        let user = users
            .create("renewal@test.com", "pw", Role::User, 100)
            .unwrap();
        let id = &user.id;
        let purchase: BalancePurchase = serde_json::from_value(serde_json::json!({
            "plan": {"id": "plan", "name": "Plan", "price": 1.0, "created_at": 1, "updated_at": 1},
            "subscription": {"id": "new-sub", "user_id": id, "plan_id": "plan",
                "start_time": 50, "end_time": 150, "created_at": 50},
            "order": {"order_no": "renewal-order", "user_id": id, "plan_id": "plan",
                "plan_name": "Plan", "order_type": "renew", "period": "month", "create_time": 50,
                "status": "paid", "amount": 1.0},
            "completed": false
        }))
        .unwrap();
        assert!(users.renewal_consent(id).is_none());
        let initial = RenewalConsent {
            plan_id: "plan".into(),
            plan_name: "Plan".into(),
            subscription_id: "old-sub".into(),
            status: RenewalStatus::Enabled,
            next_due_at: 50,
            amount_quota: 40,
            amount_cny: 1.0,
            terms_revision: "v1".into(),
            revision: 0,
        };
        assert!(users
            .begin_durable_renewal(id, &initial, purchase.clone())
            .is_err());
        let enabled = users.edit_renewal(id, None, initial).unwrap();
        assert!(users.due_renewal_users(49).is_empty());
        let mut early = purchase.clone();
        early.subscription.start_time = 49;
        assert!(users.begin_durable_renewal(id, &enabled, early).is_err());
        let reserved = users.reserve_quota(id, 61).unwrap();
        assert!(users
            .begin_durable_renewal(id, &enabled, purchase.clone())
            .unwrap()
            .is_none());
        assert_eq!(users.get_by_id(id).unwrap().quota, 100);
        users.release_quota(id, reserved);
        let second = UserStore::new(files.clone());
        second.load().unwrap();
        let mut disabled = enabled.clone();
        disabled.status = RenewalStatus::Disabled;
        let disabled = second.edit_renewal(id, Some(&enabled), disabled).unwrap();
        // This store has a stale enabled snapshot. The persisted debit guard
        // must reject it even when its in-memory check would have permitted it.
        assert!(users
            .begin_durable_renewal(id, &enabled, purchase.clone())
            .is_err());
        drop(users);
        let users = UserStore::new(files.clone());
        assert!(users.due_renewal_users(50).is_empty());
        let mut enable_again = disabled.clone();
        enable_again.status = RenewalStatus::Enabled;
        let enabled = users
            .edit_renewal(id, Some(&disabled), enable_again)
            .unwrap();
        let receipt = users
            .begin_durable_renewal(id, &enabled, purchase.clone())
            .unwrap()
            .unwrap();
        assert_eq!(users.get_by_id(id).unwrap().quota, 60);
        assert_eq!(users.get_by_id(id).unwrap().group, "default");
        let mut disabled = enabled.clone();
        disabled.status = RenewalStatus::Disabled;
        users.edit_renewal(id, Some(&enabled), disabled).unwrap();
        drop(users);
        // Simulate restarting with a committed wallet debit but no entitlement.
        let users = UserStore::new(files.clone());
        assert_eq!(users.due_renewal_users(100), vec![id.clone()]);
        let op = renewal_operation_id(&enabled.subscription_id);
        assert!(!users.balance_purchase(id, &op).0.unwrap().completed);
        assert_eq!(
            users
                .begin_durable_renewal(id, &enabled, purchase)
                .unwrap()
                .unwrap()
                .order
                .order_no,
            receipt.order.order_no
        );
        let orders = crate::payment::subscription_order::SubscriptionOrderStore::new(files.clone());
        let subs = crate::plan::subscription::SubscriptionStore::new(files.clone());
        orders.get_or_create_purchase(receipt.order).unwrap();
        subs.get_or_create_purchase(receipt.subscription).unwrap();
        users.complete_durable_balance_purchase(id, &op).unwrap();
        users.complete_durable_balance_purchase(id, &op).unwrap();
        drop(users);
        let users = UserStore::new(files);
        assert_eq!(users.get_by_id(id).unwrap().quota, 60);
        let renewed = users.renewal_consent(id).unwrap();
        assert_eq!(
            (renewed.subscription_id.as_str(), renewed.next_due_at),
            ("new-sub", 150)
        );
        assert_eq!(renewed.status, RenewalStatus::Disabled);
        assert!(users.due_renewal_users(200).is_empty());
    }

    #[test]
    fn legacy_purchase_into_matching_group_records_baseline_without_changing_group() {
        let users = store();
        let user = users
            .create("matching-group@test.com", "pw", Role::User, 100)
            .unwrap();
        users
            .update(&user.id, |u| u.group = "premium".into())
            .unwrap();
        let purchase: BalancePurchase = serde_json::from_value(serde_json::json!({
            "plan": {"id": "plan", "name": "Plan", "created_at": 1, "updated_at": 1},
            "subscription": {"id": "sub-premium", "user_id": user.id, "plan_id": "plan",
                "start_time": 1, "end_time": 100, "created_at": 1, "upgrade_group": "premium"},
            "order": {"order_no": "order-premium", "user_id": user.id, "plan_id": "plan",
                "plan_name": "Plan", "order_type": "new", "period": "month", "create_time": 1,
                "status": "paid", "amount": 1.0},
            "completed": false
        }))
        .unwrap();
        let receipt = users
            .begin_durable_balance_purchase(&user.id, "op-premium", 40, purchase.clone())
            .unwrap()
            .unwrap();
        assert_eq!(receipt.subscription.prev_user_group, "default");
        let current = users.get_by_id(&user.id).unwrap();
        assert_eq!(current.group, "premium");
        assert_eq!(current.quota, 60);
        assert!(!current.owns_usage_pack_group());

        // Without a known administrator baseline, keep the effective group
        // rather than inventing one.
        let other = users
            .create("unknown-baseline@test.com", "pw", Role::User, 100)
            .unwrap();
        users
            .update(&other.id, |u| {
                u.group = "premium".into();
                u.manual_group_baseline = None;
            })
            .unwrap();
        let mut purchase = purchase;
        purchase.subscription.id = "sub-premium-unknown".into();
        purchase.subscription.user_id = other.id.clone();
        purchase.order.user_id = other.id.clone();
        purchase.order.order_no = "order-premium-unknown".into();
        let receipt = users
            .begin_durable_balance_purchase(&other.id, "op-premium-unknown", 40, purchase)
            .unwrap()
            .unwrap();
        assert_eq!(receipt.subscription.prev_user_group, "premium");
        assert_eq!(users.get_by_id(&other.id).unwrap().group, "premium");
    }

    #[test]
    fn renewal_consent_is_single_snapshot_and_target_switch_requires_revision() {
        let users = store();
        let user = users
            .create("consent@test.com", "pw", Role::User, 100)
            .unwrap();
        let initial = RenewalConsent {
            plan_id: "plan".into(),
            plan_name: "Plan".into(),
            subscription_id: "old-sub".into(),
            status: RenewalStatus::Enabled,
            next_due_at: 50,
            amount_quota: 40,
            amount_cny: 1.0,
            terms_revision: "v1".into(),
            revision: 0,
        };
        let first = users.edit_renewal(&user.id, None, initial).unwrap();
        assert_eq!(first.revision, 1);
        let mut switched = first.clone();
        switched.plan_id = "other-plan".into();
        switched.subscription_id = "other-sub".into();
        assert!(users
            .edit_renewal(&user.id, None, switched.clone())
            .is_err());
        let second = users
            .edit_renewal(&user.id, Some(&first), switched.clone())
            .unwrap();
        assert_eq!(second.revision, 2);
        assert_eq!(second.subscription_id, "other-sub");
        assert!(users
            .edit_renewal(&user.id, Some(&first), switched)
            .is_err());
        assert_eq!(
            users.renewal_consent(&user.id).unwrap().subscription_id,
            "other-sub"
        );
    }

    #[test]
    fn wallet_renewal_requires_tracked_usage_pack_and_keeps_its_revision() {
        let users = store();
        let user = users
            .create("pack-renewal@test.com", "pw", Role::User, 100)
            .unwrap();
        let make_purchase = |revision: Option<u64>| -> BalancePurchase {
            let mut purchase: BalancePurchase = serde_json::from_value(serde_json::json!({
                "plan": {"id": "test-plus-usage", "name": "Plus", "price": 1.0,
                    "plan_type": "subscription", "duration_unit": "day", "duration_value": 30,
                    "total_amount": 100, "quota_reset_period": "never",
                    "upgrade_group": "plus-group", "enabled": true, "allow_balance_pay": true,
                    "created_at": 1, "updated_at": 1},
                "subscription": {"id": "new-plus", "user_id": user.id,
                    "plan_id": "test-plus-usage", "amount_total": 100, "start_time": 50,
                    "end_time": 2592050, "created_at": 50, "upgrade_group": "plus-group"},
                "order": {"order_no": "renewal-plus-order", "user_id": user.id,
                    "plan_id": "test-plus-usage", "plan_name": "Plus", "order_type": "renew",
                    "period": "month", "create_time": 50, "status": "paid", "amount": 1.0},
                "completed": false
            }))
            .unwrap();
            purchase.subscription.pack_group_revision = revision;
            purchase
        };
        let initial = RenewalConsent {
            plan_id: "test-plus-usage".into(),
            plan_name: "Plus".into(),
            subscription_id: "old-plus".into(),
            status: RenewalStatus::Enabled,
            next_due_at: 50,
            amount_quota: 40,
            amount_cny: 1.0,
            terms_revision: "v1".into(),
            revision: 0,
        };
        let enabled = users.edit_renewal(&user.id, None, initial).unwrap();
        assert!(users
            .begin_durable_renewal(&user.id, &enabled, make_purchase(None))
            .is_err());
        assert_eq!(users.get_by_id(&user.id).unwrap().quota, 100);
        assert!(users
            .balance_purchase(&user.id, &renewal_operation_id("old-plus"))
            .0
            .is_none());
        let receipt = users
            .begin_durable_renewal(&user.id, &enabled, make_purchase(Some(0)))
            .unwrap()
            .unwrap();
        assert_eq!(receipt.subscription.pack_group_revision, Some(0));
        assert_eq!(users.get_by_id(&user.id).unwrap().quota, 60);
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "default");
    }

    #[test]
    fn releasing_owned_group_prefers_fallback_and_never_moves_manual_group() {
        let users = store();
        let user = users
            .create("release-group@test.com", "pw", Role::User, 100)
            .unwrap();
        let user = users
            .update(&user.id, |u| u.assign_manual_group("manual-group"))
            .unwrap();
        users
            .sync_usage_pack_group(
                &user.id,
                Some(user.manual_group_revision()),
                Some(("pack-1", "plus-group")),
            )
            .unwrap();
        assert_eq!(users.get_by_id(&user.id).unwrap().group, "plus-group");
        assert_eq!(
            users
                .release_usage_pack_group(&user.id, Some("legacy-group"))
                .unwrap(),
            "legacy-group"
        );
        let released = users.get_by_id(&user.id).unwrap();
        assert_eq!(released.group, "legacy-group");
        assert!(!released.owns_usage_pack_group());
        users
            .sync_usage_pack_group(
                &user.id,
                Some(released.manual_group_revision()),
                Some(("pack-2", "plus-group")),
            )
            .unwrap();
        users
            .update(&user.id, |u| u.assign_manual_group("custom-group"))
            .unwrap();
        let before = users.get_by_id(&user.id).unwrap();
        assert!(users
            .release_usage_pack_group(&user.id, Some("default"))
            .unwrap()
            .is_empty());
        let after = users.get_by_id(&user.id).unwrap();
        assert_eq!(after.group, "custom-group");
        assert_eq!(after.version, before.version);
    }

    #[test]
    fn create_and_auth() {
        let s = store();
        let u = s.create("alice@test.com", "pw", Role::User, 1000).unwrap();
        assert_eq!(u.quota, 1000);
        assert!(s.authenticate("alice@test.com", "pw").is_some());
        assert!(s.authenticate("alice@test.com", "bad").is_none());
    }

    #[test]
    fn charge_quota() {
        let s = store();
        let u = s.create("bob@test.com", "pw", Role::User, 100).unwrap();
        assert!(s.try_charge(&u.id, 30));
        assert_eq!(s.get_by_id(&u.id).unwrap().used_quota, 30);
        assert!(s.try_charge(&u.id, 70));
        assert!(!s.try_charge(&u.id, 1));
    }

    #[test]
    fn duplicate_email() {
        let s = store();
        s.create("dup@test.com", "pw", Role::User, 0).unwrap();
        assert!(s.create("dup@test.com", "pw", Role::User, 0).is_err());
    }

    #[test]
    fn invalid_email() {
        let s = store();
        assert!(s.create("", "pw", Role::User, 0).is_err());
        assert!(s.create("notanemail", "pw", Role::User, 0).is_err());
    }

    /// G3：旧 JSON 用户数据无 `totp_recovery_codes` 字段时，
    /// serde default 将其解析为空数组（向后兼容，不破坏老库）。
    #[test]
    fn user_json_without_recovery_codes_parses() {
        let legacy = r#"{
            "id": "u1",
            "email": "legacy@test.com",
            "username": "",
            "password": "hash",
            "role": "user",
            "quota": 0,
            "used_quota": 0,
            "reserved_quota": 0,
            "status": "active",
            "group": "default",
            "totp_secret": "SECRET",
            "totp_enabled": true,
            "created_at": 0
        }"#;
        let user: User = serde_json::from_str(legacy).unwrap();
        assert!(user.totp_recovery_codes.is_empty());
        assert!(user.totp_enabled);
        // 旧数据无新增字段：reservations/version/overdraft 走 serde default
        assert!(user.reservations.is_empty());
        assert_eq!(user.version, 0);
        assert_eq!(user.overdraft_quota, 0);
    }

    // ── 预留/结算/释放语义测试（P0-2 逐笔 token 化，2026-11-04）──

    /// 预留 → 结算：按 token 精确摘除预留，used 增加实际消费，余额正确。
    #[test]
    fn reserve_then_settle() {
        let s = store();
        let u = s.create("rs1@test.com", "pw", Role::User, 1000).unwrap();
        let tok = s.reserve_quota(&u.id, 300).unwrap();
        assert_eq!(s.get_by_id(&u.id).unwrap().reserved_total(), 300);
        assert_eq!(s.settle_quota_with_receipt(&u.id, tok, 180), Some(180));
        assert_eq!(s.settle_quota_with_receipt(&u.id, tok, 180), None);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 180);
        assert_eq!(after.remaining(), 820);
    }

    #[test]
    fn wallet_settlement_without_a_durable_journal_has_no_receipt() {
        let s = store();
        let user = s
            .create("missing-wallet@test.com", "pw", Role::User, 10)
            .unwrap();
        let token = s.reserve_quota(&user.id, 2).unwrap();
        // Inject loss of the persisted snapshot, not a second debit attempt.
        s.store.delete(&format!("user:{}", user.id)).unwrap();
        assert_eq!(s.settle_quota_with_receipt(&user.id, token, 2), None);
        let current = s.get_by_id(&user.id).unwrap();
        assert_eq!(current.used_quota, 2);
        assert!(current.wallet_journal.gap);
        assert_eq!(s.settle_quota_with_receipt(&user.id, token, 2), None);
    }

    #[test]
    fn direct_wallet_charge_distinguishes_no_debit_from_unconfirmed_debit() {
        use crate::plan::DirectChargeOutcome::{Confirmed, Rejected, Unconfirmed};
        let s = store();
        let user = s
            .create("direct-wallet@test.com", "pw", Role::User, 10)
            .unwrap();
        assert_eq!(s.try_charge_with_receipt(&user.id, 1), Confirmed);
        assert_eq!(s.try_charge_with_receipt(&user.id, 10), Rejected);
        s.store.delete(&format!("user:{}", user.id)).unwrap();
        assert_eq!(s.try_charge_with_receipt(&user.id, 2), Unconfirmed);
        let current = s.get_by_id(&user.id).unwrap();
        assert_eq!(current.used_quota, 3);
        assert!(current.wallet_journal.gap);
    }

    /// 缓存命中：预留 1000、命中成本 300 → 预留归零、used == 300（P0-1 止损）。
    #[test]
    fn cache_hit_settles_reservation() {
        let s = store();
        let u = s.create("cache1@test.com", "pw", Role::User, 5000).unwrap();
        let tok = s.reserve_quota(&u.id, 1000).unwrap();
        // 缓存命中按实际成本 300 结算（预留多出的 700 归还）
        s.settle_quota(&u.id, tok, 300);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 300);
        assert_eq!(after.remaining(), 4700);
    }

    /// 缓存命中成本为 0 → 预留全退、无消费（未配 cache_price）。
    #[test]
    fn cache_hit_zero_cost_releases_all() {
        let s = store();
        let u = s.create("cache2@test.com", "pw", Role::User, 5000).unwrap();
        let tok = s.reserve_quota(&u.id, 1000).unwrap();
        s.release_quota(&u.id, tok);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 0);
        assert_eq!(after.remaining(), 5000);
    }

    /// 预留 → 释放：预留解冻，used 不变（无消费归还）。
    #[test]
    fn reserve_then_release() {
        let s = store();
        let u = s.create("rs2@test.com", "pw", Role::User, 1000).unwrap();
        let tok = s.reserve_quota(&u.id, 300).unwrap();
        s.release_quota(&u.id, tok);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 0);
        assert_eq!(after.remaining(), 1000);
    }

    /// 释放未知 token 是 no-op（不误伤其他预留）。
    #[test]
    fn release_unknown_token_noop() {
        let s = store();
        let u = s.create("rs3@test.com", "pw", Role::User, 1000).unwrap();
        let tok = s.reserve_quota(&u.id, 50).unwrap();
        s.release_quota(&u.id, tok + 999);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 50);
        assert_eq!(after.used_quota, 0);
    }

    /// P0-2（关键）：并发两笔预留，清扫只清过期那条，另一条仍在。
    #[test]
    fn stale_sweep_keeps_fresh_reservation() {
        let s = store();
        let u = s.create("conc@test.com", "pw", Role::User, 1000).unwrap();
        let stale_tok = s.reserve_quota(&u.id, 300).unwrap();
        let fresh_tok = s.reserve_quota(&u.id, 200).unwrap();
        // 只把第一笔拨到 1 小时前（模拟挂死请求）
        {
            let mut by_id = s.by_id.write();
            let entry = by_id
                .get_mut(&u.id)
                .unwrap()
                .reservations
                .iter_mut()
                .find(|r| r.token == stale_tok)
                .unwrap();
            entry.at = chrono::Utc::now().timestamp() - 3600;
        }
        assert_eq!(s.release_stale_reservations(30 * 60), 1);
        let after = s.get_by_id(&u.id).unwrap();
        // 过期那笔被清、在进行中的那笔保留
        assert_eq!(after.reserved_total(), 200);
        assert!(after.reservations.iter().any(|r| r.token == fresh_tok));
        assert!(!after.reservations.iter().any(|r| r.token == stale_tok));
    }

    /// P0-3：结算超额 → used 记全额、overdraft 记超出部分、remaining 不为负。
    #[test]
    fn settle_overdraft_records_excess() {
        let s = store();
        let u = s.create("over@test.com", "pw", Role::User, 1000).unwrap();
        let tok = s.reserve_quota(&u.id, 1000).unwrap();
        // 实际消费 1500（估算严重不足）
        s.settle_quota(&u.id, tok, 1500);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.used_quota, 1500);
        assert_eq!(after.overdraft_quota, 500);
        assert_eq!(after.remaining(), 0); // 不为负
    }

    #[test]
    fn wallet_quota_counters_do_not_wrap_on_large_settlements() {
        let s = store();
        let u = s
            .create("boundary@test.com", "pw", Role::User, i64::MAX)
            .unwrap();
        let first = s.reserve_quota(&u.id, i64::MAX - 1).unwrap();
        let second = s.reserve_quota(&u.id, 1).unwrap();
        assert!(s.reserve_quota(&u.id, 1).is_none());

        s.settle_quota(&u.id, first, i64::MAX);
        assert_eq!(s.get_by_id(&u.id).unwrap().reserved_total(), 1);
        s.settle_quota(&u.id, second, 10);
        assert!(s.charge_or_overdraft(&u.id, 7));
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.used_quota, i64::MAX);
        assert_eq!(after.overdraft_quota, 17);
        assert_eq!(after.reserved_total(), 0);
        assert_eq!(after.remaining(), 0);
        assert!(!s.try_charge(&u.id, 1));
    }

    /// P0-1：单发计费「扣费或记欠账」——余额 1、费用 1000 时必须如实记账
    /// （used 全额、overdraft 记 999、remaining 归零拦住后续请求），
    /// 反向对照：余额充足时与 try_charge 同结果且不产生欠账。
    #[test]
    fn charge_or_overdraft_records_debt_when_balance_short() {
        let s = store();
        let u = s.create("debt@test.com", "pw", Role::User, 100).unwrap();
        // 先消费 99，剩 1（入口预检仍放行的最小正值）
        let tok = s.reserve_quota(&u.id, 99).unwrap();
        s.settle_quota(&u.id, tok, 99);
        assert_eq!(s.get_by_id(&u.id).unwrap().remaining(), 1);

        // 单发费用 1000：成功记账（不是静默不扣）
        assert!(s.charge_or_overdraft(&u.id, 1000));
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.used_quota, 1099);
        assert_eq!(after.overdraft_quota, 999);
        assert_eq!(after.remaining(), 0, "欠账后余额归零，后续请求被预检拦住");

        // 反向对照：余额充足时全额扣、不记欠账
        let u2 = s.create("ok@test.com", "pw", Role::User, 500).unwrap();
        assert!(s.charge_or_overdraft(&u2.id, 200));
        let after2 = s.get_by_id(&u2.id).unwrap();
        assert_eq!(after2.used_quota, 200);
        assert_eq!(after2.overdraft_quota, 0);
        assert_eq!(after2.remaining(), 300);

        // 未知用户：无处记账 → false（不 panic）
        assert!(!s.charge_or_overdraft("missing-user", 10));
    }

    #[test]
    fn direct_usage_receipt_separates_confirmed_funds_and_debt() {
        use WalletUsageOutcome::{Confirmed, Rejected, Unconfirmed};
        let store = store();
        let user = store
            .create("direct-debt@test.com", "pw", Role::User, 10)
            .unwrap();
        let Confirmed(receipt) = store.charge_or_overdraft_with_receipt(&user.id, 15) else {
            panic!("wallet write must produce a receipt");
        };
        assert_eq!(receipt.applied, 15);
        assert_eq!(receipt.overdraft, 5);
        assert!(matches!(
            store.charge_or_overdraft_with_receipt("missing-user", 1),
            Rejected
        ));
        store.store.delete(&format!("user:{}", user.id)).unwrap();
        assert!(matches!(
            store.charge_or_overdraft_with_receipt(&user.id, 2),
            Unconfirmed
        ));
        assert_eq!(store.get_by_id(&user.id).unwrap().used_quota, 17);
    }

    /// G2：未超时的预留不受影响。
    #[test]
    fn fresh_reservation_not_released() {
        let s = store();
        let u = s.create("fresh@test.com", "pw", Role::User, 1000).unwrap();
        s.reserve_quota(&u.id, 300).unwrap();
        assert_eq!(s.release_stale_reservations(30 * 60), 0);
        let after = s.get_by_id(&u.id).unwrap();
        assert_eq!(after.reserved_total(), 300);
    }

    /// P1-4：旧快照后写被丢弃（版本号防乱序覆盖）。
    #[test]
    fn stale_snapshot_write_discarded() {
        let s = store();
        let u = s.create("ver@test.com", "pw", Role::User, 1000).unwrap();
        // 制造一次较新写入（update 同步落盘 + bump version）
        s.update(&u.id, |user| user.username = "newer".to_string())
            .unwrap();
        let newer = s.get_by_id(&u.id).unwrap();
        // 构造一份更旧的快照（version 更小、内容不同）
        let mut older = newer.clone();
        older.username = "stale".to_string();
        older.version = newer.version.saturating_sub(1);
        s.persist_async(&older);
        // 落盘仍是较新那份
        let on_disk: User = s.store.get(&format!("user:{}", u.id)).unwrap().unwrap();
        assert_eq!(on_disk.username, "newer");
        assert_eq!(on_disk.version, newer.version);
    }

    #[test]
    fn get_by_email() {
        let s = store();
        s.create("test@example.com", "pw", Role::User, 0).unwrap();
        assert!(s.get_by_email("test@example.com").is_some());
        assert!(s.get_by_email("nonexist@example.com").is_none());
    }

    /// 坏记录被跳过（不拖垮整表），且**原有用户不丢**。
    ///
    /// 旧实现先 `by_id.clear()` / `by_email.clear()` 再逐条读，中途 `?` 冒泡
    /// 就留下半张（甚至空）表；现在坏记录（合法 JSON 但字段不是 User）只告警
    /// 跳过，整趟 load 成功换入新表——原用户仍在，坏 key 不进索引。
    #[test]
    fn load_failure_keeps_existing_memory_table() {
        let s = store();
        let u = s.create("keep@test.com", "pw", Role::User, 100).unwrap();
        // 塞一条无法反序列化成 User 的键（`list("user:")` 会命中它）
        s.store
            .put("user:broken-entry", &serde_json::json!({ "not_a_user": 1 }))
            .unwrap();
        s.load().expect("单条坏记录应被跳过，而不是让整表失败");
        assert!(
            s.get_by_id(&u.id).is_some(),
            "坏记录不该让原有用户从内存里消失"
        );
        assert_eq!(
            s.get_by_email("keep@test.com").map(|x| x.id),
            Some(u.id.clone()),
            "坏记录不该清空 email 索引"
        );
        assert!(s.get_by_id("broken-entry").is_none(), "坏记录不得进入索引");
    }

    /// 旧快照落盘必须被拒绝（版本门是**原子**的读-比较-写）。
    ///
    /// 旧实现是裸 `put`：`update()` 在锁内改内存、放锁后才落盘，两个并发
    /// `update` 的落盘顺序可以反过来，磁盘上因此留下更旧的那份。
    /// 判据：直接拿一份 version 更小的快照调 `persist`，盘上必须仍是新值。
    #[test]
    fn persist_rejects_older_snapshot() {
        let s = store();
        let u = s.create("gate@test.com", "pw", Role::User, 100).unwrap();
        s.update(&u.id, |user| user.username = "newer".to_string())
            .unwrap();
        let newer = s.get_by_id(&u.id).unwrap();
        // 构造旧快照：version 更小、username 不同
        let mut older = newer.clone();
        older.username = "stale".to_string();
        older.version = newer.version.saturating_sub(1);
        s.persist(&older).unwrap();
        let on_disk: User = s.store.get(&format!("user:{}", u.id)).unwrap().unwrap();
        assert_eq!(on_disk.username, "newer", "旧快照覆盖了盘上的新值");
        assert_eq!(on_disk.version, newer.version);
        assert_eq!(on_disk.quota, 100);
    }

    #[test]
    fn stale_async_snapshot_cannot_erase_a_credit_or_its_receipt() {
        let s = store();
        let stale = s.create("credit@test.com", "pw", Role::User, 100).unwrap();
        assert_eq!(s.credit_topup_once(&stale.id, "t1", 25).unwrap(), 25);
        // The no-runtime worker runs synchronously, but exercises the same
        // storage transaction used by queued writes on the async runtime.
        s.persist_async(&stale);
        let on_disk: User = s.store.get(&format!("user:{}", stale.id)).unwrap().unwrap();
        assert_eq!(on_disk.quota, 125);
        assert_eq!(on_disk.topup_receipts.get("t1"), Some(&25));
    }

    #[test]
    fn rejected_subscription_does_not_deduct_or_upgrade() {
        let s = store();
        let original = s.create("plan-low@test.com", "pw", Role::User, 10).unwrap();
        assert!(s
            .begin_subscription_purchase(&original.id, 11, "premium", "test-order")
            .unwrap()
            .is_none());
        let memory = s.get_by_id(&original.id).unwrap();
        let disk: User = s
            .store
            .get(&format!("user:{}", original.id))
            .unwrap()
            .unwrap();
        for actual in [memory, disk] {
            assert_eq!(actual.quota, original.quota);
            assert_eq!(actual.group, original.group);
            assert_eq!(actual.version, original.version);
        }
    }

    #[test]
    fn subscription_compensation_refunds_only_this_debit() {
        let s = store();
        let original = s
            .create("plan-refund@test.com", "pw", Role::User, 100)
            .unwrap();
        let debit = s
            .begin_subscription_purchase(&original.id, 40, "premium", "test-order")
            .unwrap()
            .unwrap();
        let charged = s.get_by_id(&original.id).unwrap();
        assert_eq!(charged.quota, 60);
        assert_eq!(charged.group, "premium");
        s.add_quota_atomic(&original.id, 15).unwrap();
        s.update(&original.id, |user| user.group = "newer".into())
            .unwrap();
        s.rollback_subscription_purchase(&original.id, debit)
            .unwrap();
        let after = s.get_by_id(&original.id).unwrap();
        assert_eq!(after.quota, 115);
        assert_eq!(after.group, "newer");
    }

    #[test]
    fn zero_cost_subscription_still_restores_group_on_failure() {
        let s = store();
        let original = s.create("plan-free@test.com", "pw", Role::User, 0).unwrap();
        let debit = s
            .begin_subscription_purchase(&original.id, 0, "premium", "test-order")
            .unwrap()
            .unwrap();
        assert_eq!(s.get_by_id(&original.id).unwrap().group, "premium");
        s.rollback_subscription_purchase(&original.id, debit)
            .unwrap();
        let after = s.get_by_id(&original.id).unwrap();
        assert_eq!(after.quota, original.quota);
        assert_eq!(after.group, original.group);
    }

    #[test]
    fn credit_overflow_leaves_both_memory_and_disk_unchanged() {
        let s = store();
        let user = s
            .create("overflow@test.com", "pw", Role::User, i64::MAX)
            .unwrap();
        assert!(s.credit_topup_once(&user.id, "overflow", 1).is_err());
        let disk: User = s.store.get(&format!("user:{}", user.id)).unwrap().unwrap();
        assert_eq!(disk.quota, i64::MAX);
        assert!(disk.topup_receipts.is_empty());
        let memory = s.get_by_id(&user.id).unwrap();
        assert_eq!(memory.quota, disk.quota);
        assert_eq!(memory.version, disk.version);
    }

    /// 并发改两份不同字段：落盘必须包含**全部**修改（不允许整条回退）。
    #[test]
    fn concurrent_updates_do_not_regress_disk_state() {
        let s = store();
        let u = s.create("conc@test.com", "pw", Role::User, 100).unwrap();
        std::thread::scope(|scope| {
            for i in 0..8 {
                let s = &s;
                let id = u.id.clone();
                scope.spawn(move || {
                    s.update(&id, |user| user.remark = format!("r{i}")).unwrap();
                });
            }
        });
        // 内存最新值与盘上必须一致（盘上不能比内存更旧）
        let mem = s.get_by_id(&u.id).unwrap();
        let disk: User = s.store.get(&format!("user:{}", u.id)).unwrap().unwrap();
        assert_eq!(
            disk.version, mem.version,
            "盘上版本落后于内存（最后一次落盘被旧快照覆盖）"
        );
        assert_eq!(disk.remark, mem.remark);
    }
}
