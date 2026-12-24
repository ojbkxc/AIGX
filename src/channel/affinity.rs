//! 渠道亲和性路由 — session+model 粘性路由 + HRW 一致性哈希。
//!
//! 参照 burncloud `crates/router/src/affinity.rs`：
//! - 同一 `(session_id, model)` 优先路由到上次成功的渠道（保留上游 KV 缓存）
//! - 双 TTL：「粘性 TTL」内直接返回缓存渠道；「硬 TTL」过期强制清除
//! - 缓存未命中时，调用方用 `pick_hrw` 在候选渠道中按 HRW 一致性哈希选取
//! - 失败时调用 `evict` 清除亲和性，下次请求重新走 HRW
//!
//! HRW（Highest Random Weight）算法：score = hash(key, channel_id) × weight × health，
//! 选 score 最大的渠道。相比一致性哈希更适合候选集小且频繁变更的场景。

#![allow(dead_code)] // 亲和性哈希（预留）
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use dashmap::DashMap;

/// 默认粘性 TTL（5 分钟）：窗口内直接返回缓存渠道。
pub const DEFAULT_STICKY_TTL: Duration = Duration::from_secs(5 * 60);
/// 默认硬 TTL（30 分钟）：过期强制清除条目。
pub const DEFAULT_HARD_TTL: Duration = Duration::from_secs(30 * 60);
/// 缓存容量上限。防止大量一次性 session（如单次请求无后续）撑爆内存。
const MAX_ENTRIES: usize = 100_000;

/// 复合缓存键 `(session_id, model)` — 同 session 不同模型独立路由。
type CacheKey = (String, String);

/// 绑定版本单调递增计数器：每次「新建 / 改绑」都取一个新值，供管理面
/// 改绑时做 CAS（「当前绑定版本」不匹配 → 拒绝，避免并发把刚写的绑定覆盖）。
static BINDING_VERSION: AtomicU64 = AtomicU64::new(1);

fn next_binding_version() -> u64 {
    BINDING_VERSION.fetch_add(1, Ordering::Relaxed)
}

/// 缓存条目：渠道 ID + 创建时间（TTL）+ 租户（API Key id）+ 绑定版本。
#[derive(Debug, Clone)]
struct CacheEntry {
    channel_id: String,
    created_at: Instant,
    /// 写入这条绑定的租户标识（网关 Key id）。空串 = 旧条目/未记录租户。
    tenant: String,
    /// 绑定版本（CAS 令牌）：同一键每次写入/改绑都会换新值。
    version: u64,
}

/// 管理面粘滞条目视图（`AffinityCache::snapshot` 产出的只读副本，
/// 供 `GET /api/routing/sticky` 组 JSON；不走 serde，由 handler 手动组）。
#[derive(Debug, Clone)]
pub struct StickySnapshotEntry {
    pub session_id: String,
    pub model: String,
    pub channel_id: String,
    /// 距写入的秒数
    pub age_secs: u64,
    /// 粘性窗口剩余秒数（0 = 已出粘性窗口但未过硬 TTL，下次选路重走 HRW）
    pub sticky_remaining_secs: u64,
    /// 硬过期剩余秒数（到期后条目被 `lookup` 顺带清除）
    pub hard_remaining_secs: u64,
    /// 写入该绑定的租户（网关 Key id；空串 = 未记录）
    pub tenant: String,
    /// 绑定版本（改绑 CAS 令牌）
    pub version: u64,
}

/// 一条会话粘滞绑定的完整只读视图（含租户 / 版本 / TTL，管理面改绑用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StickyBinding {
    pub session_id: String,
    pub model: String,
    pub channel_id: String,
    pub tenant: String,
    pub version: u64,
    pub age_secs: u64,
    pub sticky_remaining_secs: u64,
    pub hard_remaining_secs: u64,
}

/// 改绑失败原因（管理面映射为 HTTP 状态码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StickyRebindError {
    /// 条目不存在或已过期
    NotFound,
    /// 原请求租户与当前上下文不一致（含未记录租户的旧条目）
    TenantMismatch,
    /// 绑定版本已变化（并发写入 / 别的窗口已改绑）——调用方应重新读取
    VersionConflict { current_version: u64 },
    /// 目标渠道为空
    InvalidTarget,
}

/// 亲和性缓存 — DashMap 实现，双 TTL。
///
/// 线程安全：所有方法通过 DashMap 的内部分片锁保护。
/// TTL 热更新：字段存 `RwLock`（管理面保存时写一次，数据面每读锁取），
/// 「会话粘性」档位切换即生效（对照 Agent2API routingSticky）。
pub struct AffinityCache {
    entries: DashMap<CacheKey, CacheEntry>,
    epoch: uuid::Uuid,
    sticky_ttl: parking_lot::RwLock<Duration>,
    hard_ttl: parking_lot::RwLock<Duration>,
    last_purge_ms: std::sync::atomic::AtomicU64,
}

impl Default for AffinityCache {
    fn default() -> Self {
        Self::with_ttls(DEFAULT_STICKY_TTL, DEFAULT_HARD_TTL)
    }
}

impl AffinityCache {
    /// 用指定 TTL 构造（`sticky_ttl` 必须 ≤ `hard_ttl`，否则 panic）。
    pub fn with_ttls(sticky_ttl: Duration, hard_ttl: Duration) -> Self {
        assert!(
            sticky_ttl <= hard_ttl,
            "sticky_ttl 必须 <= hard_ttl，得到 sticky={:?} hard={:?}",
            sticky_ttl,
            hard_ttl
        );
        Self {
            entries: DashMap::new(),
            epoch: uuid::Uuid::new_v4(),
            sticky_ttl: parking_lot::RwLock::new(sticky_ttl),
            hard_ttl: parking_lot::RwLock::new(hard_ttl),
            last_purge_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// 查询 `(session_id, model)` 的亲和渠道。
    ///
    /// - `Some(id)`：粘性窗口内有缓存条目
    /// - `None`：无条目，或已过硬 TTL（条目被清除），或过粘性 TTL 但未过硬 TTL
    ///   （调用方应重新走 HRW；若 HRW 选回同一渠道，调用 `insert` 续期）
    pub fn lookup(&self, session_id: &str, model: &str) -> Option<String> {
        let compound = (session_id.to_string(), model.to_string());
        let entry = self.entries.get(&compound)?;
        let age = entry.created_at.elapsed();
        if age > *self.hard_ttl.read() {
            let expired_version = entry.version;
            drop(entry);
            self.entries
                .remove_if(&compound, |_, entry| entry.version == expired_version);
            return None;
        }
        if age > *self.sticky_ttl.read() {
            return None;
        }
        Some(entry.channel_id.clone())
    }

    /// 写入或刷新亲和条目 `(session_id, model) → channel_id`。
    ///
    /// 请求成功后调用，建立/续期亲和性。超过容量上限时先清扫过期条目，
    /// 仍满则拒绝新条目（避免无界增长）。
    pub fn insert(&self, session_id: &str, model: &str, channel_id: &str) {
        if self.entries.len() >= MAX_ENTRIES {
            self.purge_expired();
            if self.entries.len() >= MAX_ENTRIES {
                return; // 容量满且无过期可清 → 放弃缓存新条目
            }
        }
        self.insert_with_tenant(session_id, model, channel_id, "");
    }

    /// 与 [`Self::insert`] 相同，但记录租户（网关 Key id）与新的绑定版本。
    ///
    /// 管理面「改绑」会校验：目标会话的绑定租户必须与改绑请求携带的当前
    /// 上下文一致（`tenant`），且版本必须等于调用方读到的 `version`。
    pub fn insert_with_tenant(
        &self,
        session_id: &str,
        model: &str,
        channel_id: &str,
        tenant: &str,
    ) {
        if self.entries.len() >= MAX_ENTRIES
            && !self
                .entries
                .contains_key(&(session_id.to_string(), model.to_string()))
        {
            self.purge_expired();
            if self.entries.len() >= MAX_ENTRIES {
                return; // 容量满且无过期可清 → 放弃缓存新条目
            }
        }
        let compound = (session_id.to_string(), model.to_string());
        self.entries.insert(
            compound,
            CacheEntry {
                channel_id: channel_id.to_string(),
                created_at: Instant::now(),
                tenant: tenant.to_string(),
                version: next_binding_version(),
            },
        );
    }

    /// 管理面只读：取得 `(session_id, model)` 的完整绑定（含租户 / 版本 / TTL）。
    ///
    /// 与 [`Self::lookup`] 不同，这里按**硬 TTL** 判定存在性（过了粘性窗口但
    /// 未过硬 TTL 的条目仍可被管理面看到并改绑，口径同 [`Self::snapshot`]）。
    /// 已过硬 TTL 的条目顺手清除并返回 `None`。
    pub fn lookup_binding(&self, session_id: &str, model: &str) -> Option<StickyBinding> {
        let compound = (session_id.to_string(), model.to_string());
        let entry = self.entries.get(&compound)?;
        let age = entry.created_at.elapsed();
        let hard_ttl = *self.hard_ttl.read();
        if age > hard_ttl {
            let expired_version = entry.version;
            drop(entry);
            self.entries
                .remove_if(&compound, |_, entry| entry.version == expired_version);
            return None;
        }
        let sticky_ttl = *self.sticky_ttl.read();
        Some(StickyBinding {
            session_id: session_id.to_string(),
            model: model.to_string(),
            channel_id: entry.channel_id.clone(),
            tenant: entry.tenant.clone(),
            version: entry.version,
            age_secs: age.as_secs(),
            sticky_remaining_secs: sticky_ttl.saturating_sub(age).as_secs(),
            hard_remaining_secs: hard_ttl.saturating_sub(age).as_secs(),
        })
    }

    /// 管理面：强制改绑会话粘滞（CAS）。
    ///
    /// 校验顺序（任一不满足都拒绝，绝不「拿全局渠道清单随便改」）：
    ///   1. 条目存在且未过硬 TTL（否则 `NotFound`）；
    ///   2. 租户一致：`entry.tenant` 必须等于 `expected_tenant`（`TenantMismatch`）；
    ///      未记录租户的旧条目（空串）只有 `expected_tenant` 也为空时才允许 ——
    ///      无法确认原请求租户时默认拒绝；
    ///   3. 绑定版本一致：`entry.version == expected_version`（`VersionConflict`）；
    ///   4. 目标渠道 ≠ 当前渠道：相同则幂等返回当前绑定（不刷新、不换版本）。
    ///
    /// 成功时写入新绑定（版本换新、重新计时）。
    pub fn rebind(
        &self,
        session_id: &str,
        model: &str,
        expected_tenant: &str,
        expected_version: u64,
        new_channel_id: &str,
    ) -> Result<StickyBinding, StickyRebindError> {
        if new_channel_id.trim().is_empty() {
            return Err(StickyRebindError::InvalidTarget);
        }
        let compound = (session_id.to_string(), model.to_string());
        let hard_ttl = *self.hard_ttl.read();
        let sticky_ttl = *self.sticky_ttl.read();
        let mut entry = match self.entries.get_mut(&compound) {
            Some(entry) => entry,
            None => return Err(StickyRebindError::NotFound),
        };
        if entry.created_at.elapsed() > hard_ttl {
            let expired_version = entry.version;
            drop(entry);
            self.entries
                .remove_if(&compound, |_, entry| entry.version == expired_version);
            return Err(StickyRebindError::NotFound);
        }
        if entry.tenant != expected_tenant {
            return Err(StickyRebindError::TenantMismatch);
        }
        if entry.version != expected_version {
            return Err(StickyRebindError::VersionConflict {
                current_version: entry.version,
            });
        }
        if entry.channel_id == new_channel_id {
            let age = entry.created_at.elapsed();
            return Ok(StickyBinding {
                session_id: session_id.to_string(),
                model: model.to_string(),
                channel_id: entry.channel_id.clone(),
                tenant: entry.tenant.clone(),
                version: entry.version,
                age_secs: age.as_secs(),
                sticky_remaining_secs: sticky_ttl.saturating_sub(age).as_secs(),
                hard_remaining_secs: hard_ttl.saturating_sub(age).as_secs(),
            });
        }
        entry.channel_id = new_channel_id.to_string();
        entry.created_at = Instant::now();
        entry.version = next_binding_version();
        Ok(StickyBinding {
            session_id: session_id.to_string(),
            model: model.to_string(),
            channel_id: entry.channel_id.clone(),
            tenant: entry.tenant.clone(),
            version: entry.version,
            age_secs: 0,
            sticky_remaining_secs: sticky_ttl.as_secs(),
            hard_remaining_secs: hard_ttl.as_secs(),
        })
    }

    /// 清扫全部过硬 TTL 的条目（满表高频插入时节流，最多每 5 秒全表扫一次）。
    fn purge_expired(&self) {
        use std::sync::atomic::Ordering;
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let last = self.last_purge_ms.load(Ordering::Relaxed);
        if last > 0 && now_ms.saturating_sub(last) < 5_000 {
            return;
        }
        if self
            .last_purge_ms
            .compare_exchange(last, now_ms, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        let now = Instant::now();
        let hard = *self.hard_ttl.read();
        self.entries
            .retain(|_, entry| now.duration_since(entry.created_at) <= hard);
    }

    /// 清除 `(session_id, model)` 的亲和条目。
    ///
    /// 渠道故障时调用，避免下次还粘到病渠道。
    pub fn evict(&self, session_id: &str, model: &str) {
        let compound = (session_id.to_string(), model.to_string());
        self.entries.remove(&compound);
    }

    /// 仅当当前绑定**正是** `channel_id` 时清除（对齐上游 v3.5.1
    /// `route_sticky::forget` 的候选匹配语义）。
    ///
    /// 为什么需要条件删除：同一会话 + 同一模型的并发请求里，A 失败时 B 可能
    /// 已经成功并写入了新的健康绑定；无条件 `evict` 会把 B 刚建立的亲和删掉，
    /// 下次请求又回到 HRW 首次分配——粘性收益白白丢掉，且表现为「偶发不粘」。
    /// 返回是否确实删除（供测试与管理面回执）。
    pub fn evict_if(&self, session_id: &str, model: &str, channel_id: &str) -> bool {
        if session_id.is_empty() || channel_id.is_empty() {
            return false;
        }
        let compound = (session_id.to_string(), model.to_string());
        self.entries
            .remove_if(&compound, |_, entry| entry.channel_id == channel_id)
            .is_some()
    }

    /// Opaque snapshot identifier, scoped to this cache instance and exact write.
    pub fn generation_token(&self, generation: u64) -> String {
        format!("{}:{generation}", self.epoch)
    }

    /// Remove only the entry acknowledged in a management snapshot.
    pub fn evict_generation(
        &self,
        session_id: &str,
        model: &str,
        epoch: uuid::Uuid,
        generation: u64,
    ) -> bool {
        if epoch != self.epoch || generation == 0 {
            return false;
        }
        self.evict_version(session_id, model, generation)
            .unwrap_or(false)
    }

    /// Compare and delete while holding the same shard guard. A replaced entry
    /// must never be removed on the strength of an earlier management read.
    pub fn evict_version(&self, session_id: &str, model: &str, version: u64) -> Result<bool, u64> {
        use dashmap::mapref::entry::Entry;
        let hard = *self.hard_ttl.read();
        match self
            .entries
            .entry((session_id.to_owned(), model.to_owned()))
        {
            Entry::Vacant(_) => Ok(false),
            Entry::Occupied(entry) if entry.get().created_at.elapsed() > hard => {
                entry.remove();
                Ok(false)
            }
            Entry::Occupied(entry) if entry.get().version == version => {
                entry.remove();
                Ok(true)
            }
            Entry::Occupied(entry) => Err(entry.get().version),
        }
    }

    /// 管理面：清除指定 `(session_id, model)` 的亲和条目。返回是否确实删除。
    ///
    /// 语义与 [`Self::evict`] 相同（只删内存亲和记录，不动策略配置）；
    /// 单独提供返回值供管理端点回执「清除了几条」。
    pub fn evict_session(&self, session_id: &str, model: &str) -> bool {
        self.entries
            .remove(&(session_id.to_string(), model.to_string()))
            .is_some()
    }

    /// 管理面：清空全部亲和条目，返回清除条数（并发下近似值）。
    ///
    /// 只影响亲和缓存本身；策略设置（sticky 档位）不受影响。
    pub fn clear_all(&self) -> usize {
        let n = self.entries.len();
        self.entries.clear();
        n
    }

    /// 删除某渠道的全部亲和条目（渠道删除级联，见 `ChannelStore::remove`）。
    ///
    /// 亲和键是 `(session_id, model)`，值里才带渠道 id —— 只能全表扫一遍
    /// （低频管理操作，可接受）。不清会怎样：命中已删除渠道的亲和会把请求
    /// 引向一个不存在的渠道，白白消耗一轮 failover。
    ///
    /// 返回值只用于展示/日志，用 `saturating_sub`：`len()` 与 `retain` 不在
    /// 同一原子临界区，并发的数据面 `insert` 可能让前后两次计数对不上，
    /// 减法下溢会 panic；最坏也只是把删除条数报小一点。
    pub fn forget_channel(&self, channel_id: &str) -> usize {
        let before = self.entries.len();
        self.entries
            .retain(|_, entry| entry.channel_id != channel_id);
        before.saturating_sub(self.entries.len())
    }

    /// 管理面：粘滞条目只读快照（供 `GET /api/routing/sticky`）。
    ///
    /// **性能红线**：管理面低频路径。`DashMap::iter` 逐分片取读锁、逐条
    /// clone 后随 Guard 释放——单条 O(1)、不持全局锁，数据面 lookup/insert
    /// 的分片写只被单条 clone 时长的读锁短暂交错，不被长阻塞。
    /// 过滤已过硬 TTL 的僵尸条目（只过滤不清除——管理面读不触发数据面写，
    /// 清除仍归 `purge_expired` 的容量路径与 `lookup` 顺带清除）。
    ///
    /// 返回 `(条目视图, 过滤后总数)`；`limit` 截断视图，超出由调用方按
    /// `total > 视图长` 回执 truncated（参照 #26 `ROUTE_REPLAY_MAX_*` 口径）。
    pub fn snapshot(&self, limit: usize) -> (Vec<StickySnapshotEntry>, usize) {
        let now = Instant::now();
        let sticky_ttl = *self.sticky_ttl.read();
        let hard_ttl = *self.hard_ttl.read();
        let mut all: Vec<StickySnapshotEntry> = self
            .entries
            .iter()
            .map(|kv| {
                let (session_id, model) = kv.key();
                let entry = kv.value();
                let age = now.duration_since(entry.created_at);
                StickySnapshotEntry {
                    session_id: session_id.clone(),
                    model: model.clone(),
                    channel_id: entry.channel_id.clone(),
                    age_secs: age.as_secs(),
                    sticky_remaining_secs: sticky_ttl.saturating_sub(age).as_secs(),
                    hard_remaining_secs: hard_ttl.saturating_sub(age).as_secs(),
                    tenant: entry.tenant.clone(),
                    version: entry.version,
                }
            })
            .collect();
        all.retain(|e| e.hard_remaining_secs > 0);
        let total = all.len();
        all.truncate(limit);
        (all, total)
    }

    /// 热更新 TTL（路由设置「会话粘性」档位切换时调用）。
    ///
    /// 已有条目按**新 TTL** 判定（收紧立即生效；放宽只是多粘一会儿，
    /// 均可接受）。
    pub fn update_ttls(&self, sticky_ttl: Duration, hard_ttl: Duration) {
        assert!(
            sticky_ttl <= hard_ttl,
            "sticky_ttl 必须 <= hard_ttl，得到 sticky={:?} hard={:?}",
            sticky_ttl,
            hard_ttl
        );
        *self.sticky_ttl.write() = sticky_ttl;
        *self.hard_ttl.write() = hard_ttl;
    }

    /// 近似条目数（DashMap len 在并发下是近似值）。
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// 是否为空（近似）。
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// 用 HRW（Rendezvous Hashing）为 `session_id` 在候选渠道中选一个。
///
/// `score(channel_i) = hash(session_id, channel_i.id) × weight_i × health_i`
///
/// - `candidates`：`(&Channel id, weight)` 列表（已过滤过的候选池）
/// - `health_of`：返回渠道健康分 `[0, 1]`；`0.0` 的渠道被跳过（病渠道不能赢 HRW）
///
/// 仅当候选池为空或所有候选健康分都为 0 时返回 `None`。
///
/// 注：此处用 `(&str, u32)` 而非 burncloud 的 `(&Channel, i32)`，避免本模块依赖
/// `Channel` 结构，保持解耦。调用方负责把 `Channel` 投影成 `(id, weight)`。
pub fn pick_hrw<F>(session_id: &str, candidates: &[(&str, u32)], health_of: F) -> Option<String>
where
    F: Fn(&str) -> f64,
{
    let mut best: Option<(String, f64)> = None;
    for (ch_id, weight) in candidates {
        let health = health_of(ch_id);
        if health <= 0.0 {
            continue;
        }
        let h = mix_hash(session_id, ch_id);
        // u64 哈希映射到 (0, 1] 均匀浮点，再乘权重与健康分
        let r = (h as f64 + 1.0) / (u64::MAX as f64 + 1.0);
        let score = r * (*weight as f64).max(1.0) * health;
        match &best {
            Some((_, best_score)) if *best_score >= score => {}
            _ => best = Some((ch_id.to_string(), score)),
        }
    }
    best.map(|(id, _)| id)
}

/// 混合哈希 `(key, channel_id)` — 用标准库 DefaultHasher（足够 HRW 用）。
fn mix_hash(key: &str, channel_id: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    channel_id.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hrw_is_deterministic() {
        let cands: Vec<(&str, u32)> = vec![("c1", 1), ("c2", 1), ("c3", 1)];
        let p1 = pick_hrw("user-A", &cands, |_| 1.0);
        let p2 = pick_hrw("user-A", &cands, |_| 1.0);
        assert_eq!(p1, p2);
        assert!(p1.is_some());
    }

    #[test]
    fn hrw_skips_dead_candidates() {
        let cands: Vec<(&str, u32)> = vec![("c1", 100), ("c2", 1)];
        // c1 权重 100 但已死 → 必须选 c2
        let pick = pick_hrw("user-A", &cands, |id| if id == "c1" { 0.0 } else { 1.0 });
        assert_eq!(pick.as_deref(), Some("c2"));
    }

    #[test]
    fn hrw_returns_none_on_empty() {
        let pick = pick_hrw("user-A", &[], |_| 1.0);
        assert_eq!(pick, None);
    }

    #[test]
    fn hrw_returns_none_when_all_dead() {
        let cands: Vec<(&str, u32)> = vec![("c1", 1), ("c2", 1)];
        let pick = pick_hrw("user-A", &cands, |_| 0.0);
        assert_eq!(pick, None);
    }

    #[test]
    fn cache_round_trip() {
        let cache = AffinityCache::default();
        cache.insert("sess-1", "glm-5.1", "ch-42");
        assert_eq!(cache.lookup("sess-1", "glm-5.1").as_deref(), Some("ch-42"));
    }

    #[test]
    fn cache_separates_per_model() {
        let cache = AffinityCache::default();
        cache.insert("sess-1", "glm-5.1", "ch-1");
        cache.insert("sess-1", "claude", "ch-2");
        assert_eq!(cache.lookup("sess-1", "glm-5.1").as_deref(), Some("ch-1"));
        assert_eq!(cache.lookup("sess-1", "claude").as_deref(), Some("ch-2"));
    }

    #[test]
    fn cache_evict_removes_entry() {
        let cache = AffinityCache::default();
        cache.insert("sess-1", "glm-5.1", "ch-7");
        cache.evict("sess-1", "glm-5.1");
        assert_eq!(cache.lookup("sess-1", "glm-5.1"), None);
    }

    /// 条件删除：只删「当前绑定的正是这个渠道」那条（对齐上游 v3.5.1 forget）。
    #[test]
    fn management_clear_does_not_remove_a_refresh_or_other_instance() {
        let cache = AffinityCache::default();
        cache.insert("session", "model", "channel");
        let old = cache.snapshot(1).0[0].version;
        cache.insert("session", "model", "channel");
        let current = cache.snapshot(1).0[0].version;
        assert_ne!(current, old);
        assert_eq!(cache.evict_version("session", "model", old), Err(current));
        assert!(!cache.evict_generation("session", "model", cache.epoch, old));
        assert!(!cache.evict_generation("session", "model", uuid::Uuid::new_v4(), current));
        let rebound = cache
            .rebind("session", "model", "", current, "other")
            .unwrap();
        assert!(!cache.evict_generation("session", "model", cache.epoch, current));
        assert!(cache.evict_generation("session", "model", cache.epoch, rebound.version));
        assert!(!cache.evict_generation("session", "model", cache.epoch, current));
    }

    #[test]
    fn cache_evict_if_only_removes_matching_binding() {
        let cache = AffinityCache::default();
        cache.insert("s1", "m1", "ch-bad");
        // 失败的是 ch-bad，但绑定已被并发请求改写成健康渠道 ch-good
        cache.insert("s1", "m1", "ch-good");
        assert!(!cache.evict_if("s1", "m1", "ch-bad"), "不匹配不该删");
        assert_eq!(
            cache.lookup("s1", "m1").as_deref(),
            Some("ch-good"),
            "并发写入的健康绑定不能被旧失败删掉"
        );
        // 匹配时才删
        assert!(cache.evict_if("s1", "m1", "ch-good"));
        assert_eq!(cache.lookup("s1", "m1"), None);
        // 空参数防御（无绑定可删时也不能误伤别的条目）
        cache.insert("s2", "m1", "ch-x");
        assert!(!cache.evict_if("", "m1", "ch-x"));
        assert!(!cache.evict_if("s2", "m1", ""));
        assert_eq!(cache.lookup("s2", "m1").as_deref(), Some("ch-x"));
    }

    #[test]
    fn sticky_ttl_returns_none_after_expiry() {
        let cache = AffinityCache::with_ttls(Duration::from_millis(20), Duration::from_secs(60));
        cache.insert("u", "m", "ch-9");
        assert_eq!(cache.lookup("u", "m").as_deref(), Some("ch-9"));
        std::thread::sleep(Duration::from_millis(40));
        // 过粘性但未过硬 → 返回 None（调用方重走 HRW）
        assert_eq!(cache.lookup("u", "m"), None);
    }

    #[test]
    fn hard_ttl_removes_entry() {
        let cache = AffinityCache::with_ttls(Duration::from_millis(10), Duration::from_millis(30));
        cache.insert("u", "m", "ch-9");
        std::thread::sleep(Duration::from_millis(50));
        let _ = cache.lookup("u", "m");
        assert_eq!(cache.len(), 0, "硬 TTL 应物理删除条目");
    }

    #[test]
    #[should_panic(expected = "sticky_ttl 必须 <= hard_ttl")]
    fn ttls_must_be_ordered() {
        let _ = AffinityCache::with_ttls(Duration::from_secs(60), Duration::from_secs(30));
    }

    #[test]
    fn insert_respects_capacity_limit() {
        // 用极小的 hard_ttl 构造：过期条目被清扫，新条目可以写入
        let cache = AffinityCache::with_ttls(Duration::from_millis(10), Duration::from_millis(10));
        cache.insert("u", "m", "ch-1");
        std::thread::sleep(Duration::from_millis(30));
        // 清扫发生在 insert 内部，不直接暴露 purge_expired；这里验证 insert 后总量有限
        cache.insert("u2", "m", "ch-1");
        assert!(cache.len() <= 2);
    }

    // ── 改绑版本保护（#28）：租户 + 版本 CAS ──────────────────────────

    #[test]
    fn insert_with_tenant_records_tenant_and_bumps_version() {
        let cache = AffinityCache::default();
        cache.insert_with_tenant("s", "m", "ch-1", "key-a");
        let first = cache.lookup_binding("s", "m").expect("binding exists");
        assert_eq!(first.tenant, "key-a");
        assert_eq!(first.channel_id, "ch-1");
        // 旧接口 insert 不记录租户，但同样换新版本
        cache.insert("s", "m", "ch-2");
        let second = cache.lookup_binding("s", "m").expect("binding exists");
        assert_eq!(second.tenant, "");
        assert_ne!(second.version, first.version, "每次写入都换新版本");
    }

    #[test]
    fn rebind_requires_matching_tenant_and_version() {
        let cache = AffinityCache::default();
        cache.insert_with_tenant("s", "m", "ch-1", "key-a");
        let before = cache.lookup_binding("s", "m").unwrap();

        // 租户不符 → 拒绝，绑定不变
        assert_eq!(
            cache.rebind("s", "m", "key-b", before.version, "ch-2"),
            Err(StickyRebindError::TenantMismatch)
        );
        // 未记录租户的旧条目：带非空租户的改绑一律拒绝（管理面入口还会先拒空租户）
        cache.insert("s2", "m", "ch-1");
        let old = cache.lookup_binding("s2", "m").unwrap();
        assert_eq!(old.tenant, "");
        assert_eq!(
            cache.rebind("s2", "m", "key-a", old.version, "ch-2"),
            Err(StickyRebindError::TenantMismatch)
        );

        // 版本不符 → 拒绝并回报当前版本
        assert_eq!(
            cache.rebind("s", "m", "key-a", before.version + 99, "ch-2"),
            Err(StickyRebindError::VersionConflict {
                current_version: before.version
            })
        );
        assert_eq!(cache.lookup("s", "m").as_deref(), Some("ch-1"));

        // 正常改绑：渠道变更、版本换新、重新计时
        let updated = cache
            .rebind("s", "m", "key-a", before.version, "ch-2")
            .unwrap();
        assert_eq!(updated.channel_id, "ch-2");
        assert_eq!(updated.tenant, "key-a");
        assert_ne!(updated.version, before.version);
        assert_eq!(updated.age_secs, 0);
        assert_eq!(cache.lookup("s", "m").as_deref(), Some("ch-2"));

        // 旧版本再次改绑（并发窗口 / 旧页面）→ 409 语义
        assert_eq!(
            cache.rebind("s", "m", "key-a", before.version, "ch-3"),
            Err(StickyRebindError::VersionConflict {
                current_version: updated.version
            })
        );
    }

    #[test]
    fn rebind_same_channel_is_idempotent() {
        let cache = AffinityCache::default();
        cache.insert_with_tenant("s", "m", "ch-1", "key-a");
        let before = cache.lookup_binding("s", "m").unwrap();
        let same = cache
            .rebind("s", "m", "key-a", before.version, "ch-1")
            .unwrap();
        assert_eq!(same.channel_id, "ch-1");
        assert_eq!(same.version, before.version, "同渠道幂等：不刷新、不换版本");
        // 空目标 / 不存在的条目
        assert_eq!(
            cache.rebind("s", "m", "key-a", before.version, "  "),
            Err(StickyRebindError::InvalidTarget)
        );
        assert_eq!(
            cache.rebind("nope", "m", "key-a", 1, "ch-2"),
            Err(StickyRebindError::NotFound)
        );
    }

    #[test]
    fn lookup_binding_survives_sticky_window_until_hard_ttl() {
        let cache = AffinityCache::with_ttls(Duration::from_millis(10), Duration::from_secs(60));
        cache.insert_with_tenant("u", "m", "ch-9", "key-a");
        std::thread::sleep(Duration::from_millis(30));
        // lookup 已过粘性窗口 → None；但管理面仍可在硬 TTL 内看到并改绑
        assert_eq!(cache.lookup("u", "m"), None);
        let binding = cache.lookup_binding("u", "m").expect("within hard ttl");
        assert_eq!(binding.version, cache.snapshot(10).0[0].version);
        let rebound = cache
            .rebind("u", "m", "key-a", binding.version, "ch-10")
            .unwrap();
        assert_eq!(rebound.channel_id, "ch-10");
    }

    #[test]
    fn snapshot_carries_tenant_and_version() {
        let cache = AffinityCache::default();
        cache.insert_with_tenant("s", "m", "ch-1", "key-a");
        let binding = cache.lookup_binding("s", "m").unwrap();
        let (entries, _) = cache.snapshot(10);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].tenant, "key-a");
        assert_eq!(entries[0].version, binding.version);
    }
}
