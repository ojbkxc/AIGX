//! 网络代理池（对照 Agent2API 的 `core::proxy_pool` + ds2api 的 `admin/proxies`）。
//!
//! ## 设计（去掉 Clash / 订阅镜像后的最小完整版）
//!
//! 出口曾经只能逐账号手填一个代理 URL 串：同一个出口用在三处要填三遍、
//! 改一次端口要改三处，也看不到「这个出口通不通、出口 IP 是多少」。
//! 代理池把「出口」抽成独立实体：配一次、测一次、按 `pool:<id>` 引用。
//!
//! ## 存储
//!
//! 条目数量级是几个到几十个、无查询需求（永远是整份读、整份写），
//! 与 `account_rotation_policy` 同类零散状态 —— 落 FileStore KV 的固定键
//! [`KV_KEY`]（SQLite / PG 两后端通用），不新增表。
//!
//! ## 引用编码（解析统一走 [`resolve_proxy`]）
//!
//! | 引用值 | 语义 |
//! |---|---|
//! | `None` / 空串 | 直连 |
//! | `pool:<id>` | 引用池条目（条目被删/禁用时**报错**而不是静默直连） |
//! | 其余（`http://` / `socks5://` / `socks5h://` …） | 原样当代理 URL（存量数据零迁移） |

use serde::{Deserialize, Serialize};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant};

use crate::storage::FileStore;

pub mod clash;
pub mod settings;
pub mod system;

/// KV 键名（整份 JSON 数组读写）。
pub const KV_KEY: &str = "proxy_pool_items";

/// 名称 / 主机 / 用户名的长度上限（照 A2A 的量级）。
const MAX_NAME_LENGTH: usize = 60;
const MAX_HOST_LENGTH: usize = 255;
const MAX_USER_LENGTH: usize = 200;
/// 密码长度上限。
const MAX_PASSWORD_LENGTH: usize = 200;

/// 批量导入单次上限（对齐 A2A `PROXY_IMPORT_LIMIT = 500`）。
pub const MAX_IMPORT_BATCH: usize = 500;

/// 进程级存储句柄（main.rs 启动时 install 一次；测试里也用它）。
static STORE: OnceLock<std::sync::Arc<FileStore>> = OnceLock::new();

/// 测试并发时各模块私有锁互不管用，统一拿这一把（与 secret::test_lock 同思路）。
#[cfg(test)]
pub static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 接线（main.rs 启动时调用）。重复调用无副作用。
pub fn install(store: std::sync::Arc<FileStore>) {
    let _ = STORE.set(store);
}

pub(crate) fn store() -> Result<&'static std::sync::Arc<FileStore>, String> {
    STORE
        .get()
        .ok_or_else(|| "proxy pool storage not installed".to_string())
}

/// 出口连通性测试的默认目标（照 A2A 的取舍：判据是「能连上一个常规
/// HTTPS 站点」，拿到任意 HTTP 响应（含 401/404）就算通）。设置页
/// （[`settings`]，`GET/POST /api/proxies/settings`）可覆盖。
pub(crate) const DEFAULT_TEST_URL: &str = "https://www.cloudflare.com/cdn-cgi/trace";
/// 测试超时（毫秒）。
const TEST_TIMEOUT_MS: u64 = 10_000;
/// 出口 IP 回显服务（测试成功后顺带查出口 IP；失败一律吞掉——
/// 查不到 IP 不代表出口不可用）。
const IP_ECHO_URL: &str = "https://api.ipify.org?format=json";

// ─── 数据模型 ───────────────────────────────────────────────────────

/// 池条目（手动录入；协议 http / https / socks5 / socks5h，地址 + 可选认证）。
///
/// `source` 区分条目来源：`manual`（手填）/ `clash`（从 Clash Verge 镜像）。
/// `listener_uid` 仅 clash 来源有值，是 Clash Verge 监听器的稳定标识。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyEntry {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// `manual`（默认，兼容存量数据）或 `clash`（镜像自 Clash Verge）。
    #[serde(default)]
    pub source: String,
    /// clash 来源条目的监听器 uid（manual 来源为空）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub listener_uid: String,
    /// `http` / `https` / `socks5` / `socks5h`（socks5h = 域名由代理远端
    /// 解析；socks5 经 EgressCache 归一后也是远端解析）。
    #[serde(default)]
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    /// 上次测试结果（历史事实，不参与选路；编辑配置后保留）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_test: Option<LastTest>,
}

fn default_true() -> bool {
    true
}

/// 上次测试结果（照 A2A：重启、切页后仍能看到「上次测出来是什么」）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LastTest {
    pub success: bool,
    #[serde(default)]
    pub ip: String,
    pub duration_ms: u64,
    #[serde(default)]
    pub error: Option<String>,
    pub tested_at: i64,
}

/// 批量导入的单条输入（对齐 A2A `ProxyImportDraft`）：前端解析后逐条提交，
/// 后端再做校验与去重。
#[derive(Debug, Clone, Deserialize)]
pub struct ImportEntryInput {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// 新建 / 编辑请求体（管理 API 的写入口形状）。
#[derive(Debug, Default, Deserialize)]
pub struct EntryInput {
    /// 编辑时必带（新建忽略）。
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub protocol: String,
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub username: String,
    /// 编辑时留空 = 保留旧密码（与渠道 api_key 的三态口径一致：密码不回传，
    /// 前端编辑时不回显，留空提交即「不改」）。
    #[serde(default)]
    pub password: String,
}

// ─── 存取 ───────────────────────────────────────────────────────────

/// 进程内条目快照缓存：`(载入时刻, 条目)`。
///
/// **为什么需要**：`resolve_proxy` 落在每请求的出口解析路径上（账号桥每次
/// 建连、每轮 failover、插件/任务出口解析都调它），底层 `FileStore::get` 是
/// 同步 SQLite 读（`block_in_place`，持连接与语句缓存）。条目不变时每次请求
/// 都去摸库纯属放大：池内容只有「网络代理」页的写操作会改。
///
/// **失效口径**：本模块所有写入口（`write_entries` 之后）显式 [`invalidate_cache`]，
/// 不靠 TTL 兜底正确性——TTL 只是外部改库（备份导入 / 云同步 / 手改 SQLite）
/// 的最后一道保险，正常管理面写入即时可见。
static CACHE: RwLock<Option<(Instant, Arc<Vec<ProxyEntry>>)>> = RwLock::new(None);

/// 缓存的最长寿命（秒）：外部工具/备份导入直接写 KV 时本进程无从得知，
/// 用短 TTL 让其半分钟内生效（管理面自身的写路径走显式失效，不受此限）。
const CACHE_TTL: Duration = Duration::from_secs(30);

fn cache_read() -> Option<Arc<Vec<ProxyEntry>>> {
    let guard = match CACHE.read() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    // 闭包参数显式取字段（不用元组解构）：`filter` 的实参是
    // `&(Instant, Arc<Vec<ProxyEntry>>)`，解构写法要依赖 match ergonomics
    // 的自动配平，显式 `.0/.1` 零歧义。
    guard
        .as_ref()
        .filter(|cached| cached.0.elapsed() < CACHE_TTL)
        .map(|cached| Arc::clone(&cached.1))
}

fn cache_store(entries: Vec<ProxyEntry>) -> Arc<Vec<ProxyEntry>> {
    let snapshot = Arc::new(entries);
    let mut guard = match CACHE.write() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = Some((Instant::now(), Arc::clone(&snapshot)));
    snapshot
}

/// 显式失效（每个写入口在落库成功后调用）。
fn invalidate_cache() {
    let mut guard = match CACHE.write() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = None;
}

/// 读库（不经缓存）。写入口专用：写是「读 → 改 → 写」，若读缓存，外部
/// 写者（备份导入 / 云同步）刚恢复的条目会在 TTL 窗口内被旧缓存覆盖回去。
fn load_entries_from_store() -> Vec<ProxyEntry> {
    STORE
        .get()
        .and_then(|s| s.get::<Vec<ProxyEntry>>(KV_KEY).ok())
        .flatten()
        .unwrap_or_default()
}

/// 读全部条目（库不可用 / 解析失败按空表处理——被外部工具改坏时页面表现为
/// 「池空了」，比整页报错更可恢复）。
///
/// 走进程内快照（见 [`CACHE`]）：命中即零 IO；未命中从库读一次并缓存。
/// 返回 `Arc` 让调用方（含 `pick_at` 的多次解析）共享同一份快照。
fn read_entries_cached() -> Arc<Vec<ProxyEntry>> {
    if let Some(hit) = cache_read() {
        return hit;
    }
    cache_store(load_entries_from_store())
}

/// 读全部条目（公开形态，调用方拿到独立副本）。**每次都直读库**（不经缓存）：
/// 公开 API 保持「读到的就是盘上最新」的原语义零惊喜；写入口的「读 → 改 →
/// 写」也用它（若读缓存，外部写者——备份导入 / 云同步——刚恢复的条目会在
/// TTL 窗口内被旧缓存覆盖回去）。缓存只服务解析热路径与展示（见
/// [`read_entries_cached`]）。
pub fn read_entries() -> Vec<ProxyEntry> {
    load_entries_from_store()
}

/// 整份写回（条目数量小，整份重写开销可忽略）。
///
/// 写成功后**显式失效缓存**，并把刚写入的条目直接灌入缓存——写入口拿到的是
/// 最新值，随后的读无需再摸库。失败时同样失效（盘上状态未知，宁可下次重读）。
fn write_entries(entries: &[ProxyEntry]) -> Result<(), String> {
    let store = store()?;
    match store.put(KV_KEY, &entries.to_vec()) {
        Ok(()) => {
            cache_store(entries.to_vec());
            Ok(())
        }
        Err(e) => {
            invalidate_cache();
            Err(format!("save proxy pool: {e}"))
        }
    }
}

/// 公开形态（密码不回传，只回 has_password —— 与渠道 api_key 脱敏同口径；
/// 编辑时密码留空 = 保留旧值）。
fn public(entry: &ProxyEntry) -> serde_json::Value {
    serde_json::json!({
        "id": entry.id,
        "name": entry.name,
        "enabled": entry.enabled,
        "source": if entry.source.is_empty() { "manual" } else { entry.source.as_str() },
        "listenerUid": entry.listener_uid,
        "protocol": entry.protocol,
        "host": entry.host,
        "port": entry.port,
        "username": entry.username,
        "has_password": !entry.password.trim().is_empty(),
        // 对齐 A2A `canRemoveItem`：clash 镜像条目只读，只能在 Clash 里删
        "deletable": entry.source != "clash",
        "createdAt": entry.created_at,
        "updatedAt": entry.updated_at,
        "lastTest": entry.last_test,
    })
}

/// 列表（公开形态）。
pub fn list_public() -> Vec<serde_json::Value> {
    read_entries_cached().iter().map(public).collect()
}

#[cfg(test)]
fn find(id: &str) -> Option<ProxyEntry> {
    if id.is_empty() {
        return None;
    }
    read_entries().into_iter().find(|e| e.id == id)
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// 条目 id：`px_<毫秒>_<8 位随机>`（A2A 同手法，不引依赖）。
fn new_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(now() as u64);
    hasher.write_u64(std::process::id() as u64);
    let suffix = (hasher.finish() & 0xffff_ffff) as u32;
    format!("px_{}_{suffix:08x}", now())
}

fn clean(input: &str, max: usize) -> String {
    input.trim().chars().take(max).collect()
}

/// 校验并归一输入（新建传 `existing = None`；编辑时沿用 id / created_at /
/// last_test，密码留空沿用旧值）。
fn normalize(input: &EntryInput, existing: Option<&ProxyEntry>) -> Result<ProxyEntry, String> {
    let name = clean(&input.name, MAX_NAME_LENGTH);
    if name.is_empty() {
        return Err("请填写代理名称".to_string());
    }
    let protocol = {
        let p = clean(&input.protocol, 10).to_lowercase();
        if p.is_empty() {
            "http".to_string()
        } else {
            p
        }
    };
    if !matches!(protocol.as_str(), "http" | "https" | "socks5" | "socks5h") {
        return Err("代理协议只支持 http / https / socks5 / socks5h".to_string());
    }
    let host = clean(&input.host, MAX_HOST_LENGTH);
    if host.is_empty() {
        return Err("请填写代理主机地址".to_string());
    }
    let port = input.port.ok_or("代理端口必须是 1-65535 的整数")?;
    if port == 0 {
        return Err("代理端口必须是 1-65535 的整数".to_string());
    }
    let timestamp = now();
    let password = if input.password.is_empty() {
        existing.map(|e| e.password.clone()).unwrap_or_default()
    } else {
        clean(&input.password, MAX_PASSWORD_LENGTH)
    };
    Ok(ProxyEntry {
        id: existing
            .map(|e| e.id.clone())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(new_id),
        name,
        enabled: input.enabled,
        // 保留已有条目的来源（clash 镜像条目被手动编辑时不降级为 manual）
        source: existing
            .map(|e| e.source.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "manual".to_string()),
        listener_uid: existing.map(|e| e.listener_uid.clone()).unwrap_or_default(),
        protocol,
        host,
        port,
        username: clean(&input.username, MAX_USER_LENGTH),
        password,
        created_at: existing.map(|e| e.created_at).unwrap_or(timestamp),
        updated_at: timestamp,
        last_test: existing.and_then(|e| e.last_test.clone()),
    })
}

// ─── 写操作 ─────────────────────────────────────────────────────────

/// 进程级 Egress 缓存句柄（main.rs 启动时 install；缺失时写操作静默跳过）。
///
/// 为什么需要它：出口 Client 按代理 URL 缓存，代理条目被编辑（host/端口/
/// 认证变了）后旧 URL 的 Client 仍留在缓存里，账号持着同一 URL 会继续复用
/// 旧连接池。`EgressCache::invalidate(Some(url))` 能精确踢掉该 URL 的缓存。
/// 代理池写操作没有 Egress 句柄，用与 [`STORE`] 同样的 OnceLock 形态接线。
static EGRESS: OnceLock<Arc<crate::egress::EgressCache>> = OnceLock::new();

/// 接线（main.rs 启动时紧随 [`install`]）。重复调用无副作用。
pub fn install_egress(egress: Arc<crate::egress::EgressCache>) {
    let _ = EGRESS.set(egress);
}

/// 代理条目变更后按 URL 使 egress 缓存失效（精确 key 删除，不波及别的出口）。
fn invalidate_egress_urls(urls: &[String]) {
    let Some(egress) = EGRESS.get() else { return };
    for url in urls {
        // 显式 as_str：`Option<&String>` 不经 deref 强转自动变 `Option<&str>`
        egress.invalidate(Some(url.as_str()));
    }
}

/// 批量导入结果报告（对齐 A2A `ProxyImportReport`）。
///
/// - `added`：成功落库的条目（index 为请求体下标，id 为新条目 id）；
/// - `duplicates`：与池内既有条目或本批内重复的下标（按协议+主机+端口+认证
///   判重，与 A2A `proxyIdentity` 同口径）；
/// - `errors`：校验失败的下标与原因（单条失败不阻塞其余条目）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ImportReport {
    pub added: Vec<serde_json::Value>,
    pub duplicates: Vec<usize>,
    pub errors: Vec<serde_json::Value>,
}

/// 批量导入（上限 [`MAX_IMPORT_BATCH`] 条，对齐 A2A PROXY_IMPORT_LIMIT=500）。
///
/// 与 [`create`] 同校验口径（名称/协议/主机/端口/认证长度），但**逐条**
/// 校验：一条非法只记入 `errors`，不阻塞其余条目。新条目排最前（顺序与
/// 请求体一致），并按新 URL 失效 egress 缓存。
pub fn import_entries(items: &[ImportEntryInput]) -> Result<ImportReport, String> {
    if items.is_empty() {
        return Err("请至少提供一条代理".to_string());
    }
    if items.len() > MAX_IMPORT_BATCH {
        return Err(format!("每次最多添加 {MAX_IMPORT_BATCH} 条代理"));
    }
    let identity = |e: &ProxyEntry| {
        format!(
            "{}|{}|{}|{}|{}",
            e.protocol.to_lowercase(),
            e.host.to_lowercase(),
            e.port,
            e.username,
            e.password
        )
    };
    let existing = read_entries();
    let mut seen: std::collections::HashSet<String> = existing.iter().map(identity).collect();
    let mut report = ImportReport {
        added: Vec::new(),
        duplicates: Vec::new(),
        errors: Vec::new(),
    };
    let mut to_add: Vec<ProxyEntry> = Vec::new();
    let mut added_pairs: Vec<(usize, String)> = Vec::new();
    let mut new_urls: Vec<String> = Vec::new();
    for (index, input) in items.iter().enumerate() {
        let normalized = EntryInput {
            id: String::new(),
            name: input.name.clone(),
            enabled: input.enabled,
            protocol: input.protocol.clone(),
            host: input.host.clone(),
            port: input.port,
            username: input.username.clone(),
            password: input.password.clone(),
        };
        match normalize(&normalized, None) {
            Ok(entry) => {
                if seen.contains(&identity(&entry)) {
                    report.duplicates.push(index);
                    continue;
                }
                seen.insert(identity(&entry));
                added_pairs.push((index, entry.id.clone()));
                new_urls.push(entry_url(&entry));
                to_add.push(entry);
            }
            Err(message) => report.errors.push(serde_json::json!({
                "index": index,
                "error": message,
            })),
        }
    }
    if to_add.is_empty() {
        return Ok(report);
    }
    let added_count = to_add.len();
    let mut entries = read_entries();
    for entry in to_add {
        entries.insert(0, entry);
    }
    write_entries(&entries)?;
    invalidate_egress_urls(&new_urls);
    report.added = added_pairs
        .into_iter()
        .map(|(index, id)| serde_json::json!({ "index": index, "id": id }))
        .collect();
    tracing::info!(
        "[ProxyPool] 批量导入代理：新增 {} 条、重复 {} 条、失败 {} 条",
        added_count,
        report.duplicates.len(),
        report.errors.len()
    );
    Ok(report)
}

/// 新建（新条目排最前——「新加的看得见」）。
pub fn create(input: &EntryInput) -> Result<serde_json::Value, String> {
    let entry = normalize(input, None)?;
    let mut entries = read_entries();
    entries.insert(0, entry.clone());
    write_entries(&entries)?;
    // 新条目 URL 可能与旧条目相同（同机多端口 / 编辑后复用 URL），
    // 无条件失效一次，保证下一次账号请求按最新配置建连
    invalidate_egress_urls(std::slice::from_ref(&entry_url(&entry)));
    tracing::info!("[ProxyPool] 新增代理「{}」", entry.name);
    Ok(public(&entry))
}

/// 编辑（body 带 id；不存在 → None）。
pub fn update(input: &EntryInput) -> Result<serde_json::Value, String> {
    let id = input.id.trim().to_string();
    if id.is_empty() {
        return Err("缺少代理 id".to_string());
    }
    let mut entries = read_entries();
    let existing = entries
        .iter()
        .find(|e| e.id == id)
        .cloned()
        .ok_or_else(|| format!("代理「{id}」不存在或已被删除"))?;
    // 改前 URL：host/端口/认证任一变化都要让旧 Client 失效，否则持同一 URL
    // 的账号会继续复用旧出口（改配置等于没改）
    let previous_url = entry_url(&existing);
    let entry = normalize(input, Some(&existing))?;
    *entries
        .iter_mut()
        .find(|e| e.id == id)
        .expect("found above") = entry.clone();
    write_entries(&entries)?;
    invalidate_egress_urls(&[previous_url, entry_url(&entry)]);
    tracing::info!("[ProxyPool] 更新代理「{}」", entry.name);
    Ok(public(&entry))
}

/// 启用 / 禁用（只碰开关这一个字段）。
pub fn set_enabled(id: &str, enabled: bool) -> Result<serde_json::Value, String> {
    let mut entries = read_entries();
    let entry = entries
        .iter_mut()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("代理「{id}」不存在或已被删除"))?;
    entry.enabled = enabled;
    entry.updated_at = now();
    let result = public(entry);
    let url = entry_url(entry);
    write_entries(&entries)?;
    // 启用/禁用会改变 resolve_proxy 的解析结果（禁用条目不再被选中）：
    // 让该 URL 的出口 Client 失效一次，下一步请求按最新可用性重建。
    invalidate_egress_urls(std::slice::from_ref(&url));
    Ok(result)
}

/// 删除。引用检查（防悬空）由 API 层做（要读账号池）。
pub fn remove(id: &str) -> Result<String, String> {
    let mut entries = read_entries();
    let before = entries.len();
    // 删前 URL：条目没了，下次若有人手填同一 URL 仍会命中旧 Client；
    // 失效一次让缓存反映「池里已无此出口」的最新事实。
    let removed_url = entries
        .iter()
        .find(|e| e.id == id)
        .map(entry_url)
        .unwrap_or_default();
    entries.retain(|e| e.id != id);
    if entries.len() == before {
        return Err(format!("代理「{id}」不存在或已被删除"));
    }
    write_entries(&entries)?;
    if !removed_url.is_empty() {
        invalidate_egress_urls(std::slice::from_ref(&removed_url));
    }
    Ok(id.to_string())
}

/// 记录一次测试结果（失败只影响展示，不影响选路）。
pub fn record_test(id: &str, result: &LastTest) -> Result<(), String> {
    let mut entries = read_entries();
    let entry = entries
        .iter_mut()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("代理「{id}」不存在或已被删除"))?;
    entry.last_test = Some(result.clone());
    entry.updated_at = now();
    write_entries(&entries)
}

// ─── Clash Verge 同步 ────────────────────────────────────────────────

/// 同步结果：变更条数 + 失败原因。
///
/// 「Clash 没装」不是错误路径 —— 池原样保留、不算失败，
/// 只在 `error` 字段给一句说明。
pub struct ClashSyncReport {
    pub changes: usize,
    pub error: Option<String>,
}

/// 把 Clash 当前出口集合整体镜像进池。
///
/// - 手动条目（`source != "clash"`）从不被碰。
/// - 镜像条目按 `listener_uid` 匹配：Clash 改了名称/启用状态就更新，
///   新增的监听器就插入，消失的就删除（严格镜像）。
/// - clash 条目的 host/port 在同步时落库（指向 127.0.0.1:Clash端口）；
///   Clash 改端口后需重新同步（3 秒 TTL 缓存保证 GET 列表读到最新）。
pub fn sync_clash() -> ClashSyncReport {
    let snapshot = clash::clash_snapshot();
    if !snapshot.available {
        return ClashSyncReport {
            changes: 0,
            error: Some(
                snapshot
                    .error
                    .unwrap_or_else(|| clash::CLASH_UNAVAILABLE.to_string()),
            ),
        };
    }

    // 目标集合：混合端口排在最前
    let mut targets: Vec<(String, String, u16, bool)> = Vec::new();
    if let Some(port) = snapshot.mixed_port {
        targets.push((
            clash::CLASH_MIXED_UID.to_string(),
            "Clash 混合端口（按规则分流）".to_string(),
            port,
            true,
        ));
    }
    for listener in &snapshot.listeners {
        targets.push((
            listener.uid.clone(),
            listener.name.clone(),
            listener.port,
            listener.enabled,
        ));
    }

    // ① 目标集合逐条 upsert（Clash → 池的唯一镜像方向）
    let now_ts = now();
    let mut entries = read_entries();
    let mut changes = 0usize;
    // 本次同步中 URL 发生变化 / 被摘掉的条目：写盘成功后统一让 egress 缓存失效
    let mut changed_urls: Vec<String> = Vec::new();

    for (uid, name, port, enabled) in &targets {
        let existing = entries
            .iter()
            .position(|e| e.source == "clash" && e.listener_uid == *uid);
        match existing {
            Some(index) => {
                // 端口变化同样要换 URL（Clash 监听端口可能被改）
                if entries[index].name != *name
                    || entries[index].enabled != *enabled
                    || entries[index].port != *port
                {
                    changed_urls.push(entry_url(&entries[index]));
                    entries[index].name = name.clone();
                    entries[index].enabled = *enabled;
                    entries[index].port = *port;
                    entries[index].updated_at = now_ts;
                    changed_urls.push(entry_url(&entries[index]));
                    changes += 1;
                }
            }
            None => {
                let created = ProxyEntry {
                    id: new_id(),
                    name: name.clone(),
                    enabled: *enabled,
                    source: "clash".to_string(),
                    listener_uid: uid.clone(),
                    protocol: "http".to_string(),
                    host: "127.0.0.1".to_string(),
                    port: *port,
                    username: String::new(),
                    password: String::new(),
                    created_at: now_ts,
                    updated_at: now_ts,
                    last_test: None,
                };
                changed_urls.push(entry_url(&created));
                entries.insert(0, created);
                changes += 1;
            }
        }
    }

    // ② Clash 侧已消失的镜像条目摘掉（严格镜像）
    let before = entries.len();
    let target_uids: std::collections::HashSet<&str> =
        targets.iter().map(|(uid, ..)| uid.as_str()).collect();
    // 被摘掉的镜像条目 URL 也要失效（否则缓存里还留着一条池里已不存在的出口）
    for entry in entries.iter() {
        if entry.source == "clash"
            && (entry.listener_uid.is_empty() || !target_uids.contains(entry.listener_uid.as_str()))
        {
            changed_urls.push(entry_url(entry));
        }
    }
    entries.retain(|e| {
        if e.source != "clash" {
            return true;
        }
        !e.listener_uid.is_empty() && target_uids.contains(e.listener_uid.as_str())
    });
    let removed = before - entries.len();
    if removed > 0 {
        changes += removed;
    }

    if changes > 0 {
        let _ = write_entries(&entries);
        if !changed_urls.is_empty() {
            invalidate_egress_urls(&changed_urls);
        }
    }

    ClashSyncReport {
        changes,
        error: None,
    }
}

// ─── 解析（引用值 → 可用的代理 URL）────────────────────────────────

/// 条目 → 代理 URL（reqwest 可直接消费的形态；带认证时拼 userinfo）。
///
/// 公开给测试链路用：测试不看禁用位（「先测通、再启用」），直拼即可。
pub fn entry_url(entry: &ProxyEntry) -> String {
    if entry.username.is_empty() && entry.password.is_empty() {
        format!("{}://{}:{}", entry.protocol, entry.host, entry.port)
    } else {
        format!(
            "{}://{}:{}@{}:{}",
            entry.protocol, entry.username, entry.password, entry.host, entry.port
        )
    }
}

/// 引用解析（`pool:<id>`；禁用 / 不存在都报错——静默直连会让账号流量
/// 从错误的出口 IP 发出，那比失败更糟）。
///
/// `entries` 由调用方一次取好传入（见 [`read_entries_cached`]）：轮询的
/// `pick_at` 会连续解析 N 次候选，每次重读库就是 N 倍 IO 放大。
fn resolve_reference(id: &str, entries: &[ProxyEntry]) -> Result<String, String> {
    let entry = entries
        .iter()
        .find(|e| e.id == id)
        .ok_or_else(|| format!("代理「{id}」不存在或已被删除"))?;
    if !entry.enabled {
        return Err(format!(
            "代理「{}」已禁用（在「网络代理」页启用它）",
            entry.name
        ));
    }
    Ok(entry_url(entry))
}

/// 代理引用值的统一解析入口。
///
/// 返回 `Ok(None)` = 直连；`Ok(Some(url))` = 代理 URL（交给
/// `EgressCache::client` 缓存建连）；`Err(原因)` = 配置坏了（调用方
/// 按配置错误报出，不静默直连）。
///
/// 只取**一次**条目快照（本函数是同步路径，可在任意调用栈里用）。
pub fn resolve_proxy(proxy: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = proxy.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(None);
    };
    if let Some(id) = raw.strip_prefix("pool:") {
        let id = id.trim();
        if id.is_empty() {
            return Err("代理引用缺少条目 id".to_string());
        }
        return resolve_reference(id, &read_entries_cached()).map(Some);
    }
    // 存量 / 直接填写的代理 URL 原样透传（合法性由 EgressCache 建连时把关）
    Ok(Some(raw.to_string()))
}

/// 静态描述（列表展示用：这条配置现在大概走哪儿）。
pub fn describe_proxy(proxy: Option<&str>) -> String {
    match resolve_proxy(proxy) {
        Ok(None) => String::new(),
        Ok(Some(url)) => {
            // 描述里不泄露认证信息
            let (scheme, rest) = url.split_once("://").unwrap_or(("", &url));
            match rest.rsplit_once('@') {
                Some((_, hostport)) => format!("{scheme}://{hostport}"),
                None => url.clone(),
            }
        }
        Err(reason) => format!("⚠️ {reason}"),
    }
}

// ─── 连通性测试 ─────────────────────────────────────────────────────

/// 测试结果。
#[derive(Debug, Clone, Serialize)]
pub struct TestResult {
    pub success: bool,
    pub status: Option<u16>,
    pub ip: String,
    pub duration_ms: u64,
    pub error: Option<String>,
}

/// 测试一个出口（判据：能拿到任意 HTTP 响应；成功后顺带查出口 IP）。
///
/// `proxy_url` 为 `None` = 测直连。测试目标默认 [`DEFAULT_TEST_URL`]，
/// 可在「网络代理 → 连通性测试设置」（[`settings`]）里覆写。
pub async fn test_connectivity(proxy_url: Option<&str>) -> TestResult {
    let started = std::time::Instant::now();
    let target_url = settings::test_url().unwrap_or_else(|| DEFAULT_TEST_URL.to_string());
    let client = if let Some(url) = proxy_url {
        let parsed = match reqwest::Proxy::all(url) {
            Ok(p) => p,
            Err(e) => {
                let safe = crate::config::redact_url_credentials(url);
                return TestResult {
                    success: false,
                    status: None,
                    ip: String::new(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(format!("invalid proxy '{safe}': {e}")),
                };
            }
        };
        match reqwest::Client::builder()
            .http1_only()
            .timeout(Duration::from_millis(TEST_TIMEOUT_MS))
            .connect_timeout(Duration::from_secs(8))
            .proxy(parsed)
            .build()
        {
            Ok(c) => c,
            Err(e) => {
                return TestResult {
                    success: false,
                    status: None,
                    ip: String::new(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(format!("build client: {e}")),
                };
            }
        }
    } else {
        static DIRECT_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        if let Some(cached) = DIRECT_CLIENT.get() {
            cached.clone()
        } else {
            match reqwest::Client::builder()
                .http1_only()
                .timeout(Duration::from_millis(TEST_TIMEOUT_MS))
                .connect_timeout(Duration::from_secs(8))
                .build()
            {
                Ok(c) => DIRECT_CLIENT.get_or_init(|| c).clone(),
                Err(e) => {
                    return TestResult {
                        success: false,
                        status: None,
                        ip: String::new(),
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: Some(format!("build client: {e}")),
                    };
                }
            }
        }
    };
    let response = match client
        .get(&target_url)
        .header("Accept", "text/plain")
        .timeout(Duration::from_millis(TEST_TIMEOUT_MS))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let message = if e.is_timeout() {
                format!("连接超时（{} 秒）", TEST_TIMEOUT_MS / 1000)
            } else {
                describe_error_detail(&e)
            };
            return TestResult {
                success: false,
                status: None,
                ip: String::new(),
                duration_ms: started.elapsed().as_millis() as u64,
                error: Some(message),
            };
        }
    };
    let status = response.status().as_u16();
    drop(response);
    let ip = read_exit_ip(&client).await;
    TestResult {
        success: true,
        status: Some(status),
        ip,
        duration_ms: started.elapsed().as_millis() as u64,
        error: None,
    }
}

/// reqwest 错误链的可读描述（连接类错误常挂在 source 上；去重防重复文案）。
fn describe_error_detail(error: &reqwest::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    let head = error.to_string();
    if !head.is_empty() {
        parts.push(head);
    }
    let mut current: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(error);
    while let Some(source) = current {
        let text = source.to_string();
        if !text.is_empty() && !parts.iter().any(|part| part == &text) {
            parts.push(text);
        }
        current = source.source();
    }
    if parts.is_empty() {
        return "未知错误".to_string();
    }
    parts.join(" → ")
}

async fn read_exit_ip(client: &reqwest::Client) -> String {
    let Ok(response) = client
        .get(IP_ECHO_URL)
        .header("Accept", "application/json")
        .timeout(Duration::from_millis(5_000))
        .send()
        .await
    else {
        return String::new();
    };
    if !response.status().is_success() {
        return String::new();
    }
    let Ok(text) = response.text().await else {
        return String::new();
    };
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(value) => value
            .get("ip")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default(),
        Err(_) => text.trim().chars().take(64).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 轻量存储（tempdir；测试全拿 TEST_LOCK 串行）。
    fn install_temp() -> &'static std::sync::Arc<FileStore> {
        static INIT: OnceLock<std::sync::Arc<FileStore>> = OnceLock::new();
        INIT.get_or_init(|| {
            let dir = std::env::temp_dir().join(format!("aigx-pp-test-{}", std::process::id()));
            std::sync::Arc::new(FileStore::open(dir).expect("open temp store"))
        })
    }

    fn sample(name: &str, port: u16) -> EntryInput {
        EntryInput {
            id: String::new(),
            name: name.to_string(),
            enabled: true,
            protocol: "http".to_string(),
            host: "127.0.0.1".to_string(),
            port: Some(port),
            username: String::new(),
            password: String::new(),
        }
    }

    #[test]
    fn create_list_remove_roundtrip() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let created = create(&sample("节点A", 8080)).expect("create");
        let id = created["id"].as_str().unwrap().to_string();
        assert!(!list_public().is_empty());
        assert!(remove(&id).is_ok());
        assert!(remove(&id).is_err());
    }

    #[test]
    fn update_keeps_password_when_blank() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let mut input = sample("节点B", 8081);
        input.password = "secret".to_string();
        let created = create(&input).expect("create");
        let id = created["id"].as_str().unwrap().to_string();
        // 编辑：不带密码 → 保留
        let mut edit = sample("节点B改", 8082);
        edit.id = id.clone();
        let updated = update(&edit).expect("update");
        assert_eq!(updated["name"], "节点B改");
        let entry = find(&id).unwrap();
        assert_eq!(entry.password, "secret");
        assert_eq!(entry.port, 8082);
    }

    #[test]
    fn validation_rejects_bad_input() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let mut no_name = sample("", 8080);
        no_name.name = String::new();
        assert!(create(&no_name).is_err());
        let mut no_port = sample("X", 8080);
        no_port.port = None;
        assert!(create(&no_port).is_err());
        let mut bad_proto = sample("X", 8080);
        bad_proto.protocol = "grpc".to_string();
        assert!(create(&bad_proto).is_err());
    }

    #[test]
    fn resolve_pool_reference() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let created = create(&sample("引用目标", 9090)).expect("create");
        let id = created["id"].as_str().unwrap().to_string();
        let url = resolve_proxy(Some(&format!("pool:{id}"))).expect("resolve");
        assert_eq!(url.unwrap(), "http://127.0.0.1:9090");
        // 禁用后解析报错
        set_enabled(&id, false).expect("disable");
        assert!(resolve_proxy(Some(&format!("pool:{id}"))).is_err());
        set_enabled(&id, true).expect("enable");
        // 不存在的条目
        assert!(resolve_proxy(Some("pool:px_missing")).is_err());
        // 删除后
        remove(&id).expect("remove");
        assert!(resolve_proxy(Some(&format!("pool:{id}"))).is_err());
    }

    #[test]
    fn resolve_legacy_url_and_direct() {
        // 存量 URL 原样透传
        let url = resolve_proxy(Some("socks5://u:p@1.2.3.4:1080")).expect("legacy");
        assert_eq!(url.as_deref(), Some("socks5://u:p@1.2.3.4:1080"));
        // 直连
        assert_eq!(resolve_proxy(None).unwrap(), None);
        assert_eq!(resolve_proxy(Some("  ")).unwrap(), None);
        // 旧的轮询档已移除：`rotate` 不再被识别为引用（原样当 URL，交给
        // EgressCache 建连时拒绝），不会静默轮询。
        let url = resolve_proxy(Some("rotate")).expect("opaque");
        assert_eq!(url.as_deref(), Some("rotate"));
    }

    #[test]
    fn describe_masks_credentials() {
        let url = describe_proxy(Some("socks5://user:pass@1.2.3.4:1080"));
        assert_eq!(url, "socks5://1.2.3.4:1080");
        assert!(!url.contains("user"));
    }

    #[test]
    fn accepts_socks5h_protocol_entries() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let mut input = sample("远端解析节点", 1080);
        input.protocol = "socks5h".to_string();
        let created = create(&input).expect("create socks5h entry");
        let id = created["id"].as_str().unwrap().to_string();
        // entry_url 直拼 scheme，socks5h 条目解析出 socks5h:// URL
        let url = resolve_proxy(Some(&format!("pool:{id}"))).expect("resolve");
        assert_eq!(url.as_deref(), Some("socks5h://127.0.0.1:1080"));
        // 大小写归一：SOCKS5H 也收
        let mut upper = sample("大写", 1081);
        upper.protocol = "SOCKS5H".to_string();
        assert!(create(&upper).is_ok());
    }

    #[test]
    fn batch_import_dedups_and_isolates_errors() {
        let _guard = TEST_LOCK.lock();
        let _ = STORE.set(install_temp().clone());
        let base_port = 53011u16;
        // 先放一条既有条目，验证跨批与批内去重
        let mut seed = sample("导入种子", base_port);
        seed.username = "u".to_string();
        seed.password = "p".to_string();
        let created = create(&seed).expect("seed create");
        let seed_id = created["id"].as_str().unwrap().to_string();

        let mk = |port: u16, name: &str| ImportEntryInput {
            name: name.to_string(),
            protocol: "http".to_string(),
            host: "127.0.0.1".to_string(),
            port: Some(port),
            username: "u".to_string(),
            password: "p".to_string(),
            enabled: true,
        };
        let items = vec![
            mk(base_port + 1, "新增一"),
            mk(base_port, "重复既有"),     // index 1: 与种子重复
            mk(base_port + 1, "重复本批"), // index 2: 与本批 index 0 重复
            ImportEntryInput {
                port: Some(0),
                name: "坏端口".into(),
                ..mk(base_port + 9, "")
            }, // index 3: 非法
        ];
        let report = import_entries(&items).expect("import_entries");
        assert_eq!(report.added.len(), 1);
        assert_eq!(report.added[0]["index"].as_u64(), Some(0));
        let new_id = report.added[0]["id"].as_str().unwrap().to_string();
        assert_eq!(report.duplicates, vec![1, 2]);
        assert_eq!(report.errors.len(), 1);
        assert_eq!(report.errors[0]["index"].as_u64(), Some(3));

        // 新条目真正落库且可删；deletable 字段为 true
        let list = list_public();
        let new_item = list
            .iter()
            .find(|it| it["id"] == new_id)
            .expect("new item present");
        assert_eq!(new_item["deletable"].as_bool(), Some(true));
        assert!(remove(&new_id).is_ok());
        assert!(remove(&seed_id).is_ok());

        // 上限保护：空列表 / 超上限直接 Err
        assert!(import_entries(&[]).is_err());
    }
}
