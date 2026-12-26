//! IP 黑名单与防爆破（Fail2ban 风格，对齐 Agent2API v3.7.5 `access/ip_blacklist.rs`）。
//!
//! 与 [`super::IpFilterStore`]（永久 CIDR 黑白名单，作用于 `/v1` 数据面）分工不同：
//! - 本模块负责**登录失败自动封禁 + 手动限时/永久封禁 + 递增封禁 + 解封列表管理**；
//! - 配置（开关 / 阈值 / 基础时长）与 `config.security`（安全策略面板）同源；
//!   `progressive` / `scope` / `exemptLoopback` 持久化在 KV 键 `panelIpBlacklist`；
//! - 当前封禁条目（含精确 `expiresAt` 毫秒时间戳）与 24h 递增次数记录一并持久化到
//!   `FileStore`（SQLite/PG KV），服务重启后依然生效；过期条目读取时惰性清理。

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::storage::FileStore;

pub const KV_IP_BLACKLIST_KEY: &str = "panelIpBlacklist";

pub const DEFAULT_MAX_FAILURES: u32 = 5;
pub const MIN_MAX_FAILURES: u32 = 1;
pub const MAX_MAX_FAILURES: u32 = 100;

pub const DEFAULT_BAN_MINUTES: u64 = 5;
pub const MIN_BAN_MINUTES: u64 = 1;
pub const MAX_BAN_MINUTES: u64 = 43_200; // 30 天

/// 递增封禁的最高自动封禁时长（分钟；若基础时长更高，以基础时长为上限）。
pub const PROGRESSIVE_CAP_MINUTES: u64 = 24 * 60;
/// 递增计数的观察窗口（24 小时内再次触发才递增，否则从第 1 次重新计算）。
const STRIKE_WINDOW_MS: i64 = 24 * 3600 * 1000;

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IpBanScope {
    Panel,
    All,
}

impl Default for IpBanScope {
    fn default() -> Self {
        Self::Panel
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IpBanSource {
    Auto,
    Manual,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpBanEntry {
    pub ip: String,
    pub source: IpBanSource,
    pub reason: String,
    pub banned_at: i64,
    /// `None` 表示永久封禁；`Some(ms)` 表示到期时间戳（毫秒）。
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub strikes: u32,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StrikeRecord {
    strikes: u32,
    last_banned_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedIpBanState {
    #[serde(default = "default_true")]
    progressive: bool,
    #[serde(default)]
    scope: IpBanScope,
    #[serde(default = "default_true")]
    exempt_loopback: bool,
    #[serde(default)]
    entries: Vec<IpBanEntry>,
    #[serde(default)]
    strikes: BTreeMap<String, StrikeRecord>,
}

struct IpBanRuntime {
    progressive: bool,
    scope: IpBanScope,
    exempt_loopback: bool,
    entries: BTreeMap<String, IpBanEntry>,
    strikes: BTreeMap<String, StrikeRecord>,
    /// 连续失败计数（纯内存，登录成功 / 触发封禁 / 手动解封后清零，与 A2A 一致）。
    failures: BTreeMap<String, u32>,
}

impl Default for IpBanRuntime {
    fn default() -> Self {
        Self {
            progressive: true,
            scope: IpBanScope::Panel,
            exempt_loopback: true,
            entries: BTreeMap::new(),
            strikes: BTreeMap::new(),
            failures: BTreeMap::new(),
        }
    }
}

pub struct IpBanStore {
    store: Arc<FileStore>,
    runtime: Mutex<IpBanRuntime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IpFailureOutcome {
    Ignored,
    Disabled,
    ExemptLoopback,
    Recorded,
    Banned { duration_minutes: u64, strikes: u32 },
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn normalize_ip_addr(addr: IpAddr) -> IpAddr {
    match addr {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        other => other,
    }
}

/// 解析并归一化单个 IP（IPv4-mapped IPv6 归一成 IPv4 文本）。
pub fn normalize_ip_str(text: &str) -> Option<String> {
    text.trim()
        .parse::<IpAddr>()
        .ok()
        .map(|ip| normalize_ip_addr(ip).to_string())
}

fn is_loopback_str(ip: &str) -> bool {
    ip.parse::<IpAddr>()
        .map(|v| v.is_loopback())
        .unwrap_or(false)
}

/// 按基础时长与触发次数计算本次封禁时长（分钟）。
/// 递增模式按 3^(strikes-1) 倍增长，上限 24 小时（或更高的基础时长）。
pub fn compute_ban_minutes(base_minutes: u64, progressive: bool, strikes: u32) -> u64 {
    let base = base_minutes.clamp(MIN_BAN_MINUTES, MAX_BAN_MINUTES);
    if !progressive || strikes <= 1 {
        return base;
    }
    let exp = strikes.saturating_sub(1).min(12);
    let factor = 3u64.saturating_pow(exp);
    let cap = base.max(PROGRESSIVE_CAP_MINUTES);
    base.saturating_mul(factor).min(cap)
}

pub fn format_blocked_message(remaining_seconds: Option<u64>) -> String {
    match remaining_seconds {
        None => "当前 IP 已被管理员永久封禁".to_string(),
        Some(secs) if secs < 60 => format!("当前 IP 已被封禁，请 {} 秒后再试", secs.max(1)),
        Some(secs) => {
            let mins = secs.div_ceil(60);
            format!("当前 IP 已被封禁，请 {mins} 分钟后再试")
        }
    }
}

fn remaining_seconds_of(entry: &IpBanEntry, now: i64) -> Option<u64> {
    entry
        .expires_at
        .map(|until| ((until - now).max(1) as u64).div_ceil(1000))
}

fn prune_expired_locked(rt: &mut IpBanRuntime, now: i64) -> bool {
    let before = rt.entries.len();
    rt.entries
        .retain(|_, entry| entry.expires_at.map(|exp| exp > now).unwrap_or(true));
    before != rt.entries.len()
}

impl IpBanStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        Self {
            store,
            runtime: Mutex::new(IpBanRuntime::default()),
        }
    }

    pub fn load(&self) -> Result<(), anyhow::Error> {
        if let Some(saved) = self.store.get::<PersistedIpBanState>(KV_IP_BLACKLIST_KEY)? {
            let mut rt = self.runtime.lock();
            rt.progressive = saved.progressive;
            rt.scope = saved.scope;
            rt.exempt_loopback = saved.exempt_loopback;
            rt.entries = saved
                .entries
                .into_iter()
                .map(|entry| (entry.ip.clone(), entry))
                .collect();
            rt.strikes = saved.strikes;
        }
        Ok(())
    }

    fn persist_locked(&self, rt: &IpBanRuntime) -> Result<(), String> {
        let state = PersistedIpBanState {
            progressive: rt.progressive,
            scope: rt.scope,
            exempt_loopback: rt.exempt_loopback,
            entries: rt.entries.values().cloned().collect(),
            strikes: rt.strikes.clone(),
        };
        self.store
            .put(KV_IP_BLACKLIST_KEY, &state)
            .map_err(|e| format!("保存 IP 黑名单失败: {e}"))
    }

    /// 检查来源 IP 是否被拦截；返回给调用方展示/记录的封禁说明。
    /// `is_gateway_route = true` 表示 `/v1/*` 等模型转发路由；`false` 表示管理面板路由。
    pub fn check_blocked(&self, ip_text: &str, is_gateway_route: bool) -> Option<String> {
        let ip = normalize_ip_str(ip_text)?;
        let mut rt = self.runtime.lock();
        if prune_expired_locked(&mut rt, now_ms()) {
            if let Err(e) = self.persist_locked(&rt) {
                tracing::warn!("prune expired IP ban persist failed: {e}");
            }
        }
        let entry = rt.entries.get(&ip)?;
        if is_gateway_route && rt.scope == IpBanScope::Panel {
            return None;
        }
        Some(format_blocked_message(remaining_seconds_of(
            entry,
            now_ms(),
        )))
    }

    /// 记录一次面板登录失败；达到阈值时按配置自动加入黑名单（支持递增封禁）。
    /// `lockout_enabled` / `fail_threshold` / `lock_minutes` 取自 `config.security`（同源）。
    pub fn record_login_failure(
        &self,
        ip_text: &str,
        lockout_enabled: bool,
        fail_threshold: u32,
        lock_minutes: u64,
    ) -> IpFailureOutcome {
        let Some(ip) = normalize_ip_str(ip_text) else {
            return IpFailureOutcome::Ignored;
        };
        let now = now_ms();
        let mut rt = self.runtime.lock();
        prune_expired_locked(&mut rt, now);
        if !lockout_enabled {
            return IpFailureOutcome::Disabled;
        }
        if rt.exempt_loopback && is_loopback_str(&ip) {
            return IpFailureOutcome::ExemptLoopback;
        }

        let threshold = fail_threshold.clamp(MIN_MAX_FAILURES, MAX_MAX_FAILURES);
        if rt.failures.len() >= 100_000 && !rt.failures.contains_key(&ip) {
            rt.failures.clear();
        }
        let failures = {
            let count = rt.failures.entry(ip.clone()).or_insert(0);
            *count = count.saturating_add(1);
            *count
        };

        if failures < threshold {
            return IpFailureOutcome::Recorded;
        }

        rt.failures.remove(&ip);
        let strikes = if rt.progressive {
            rt.strikes
                .get(&ip)
                .filter(|rec| now.saturating_sub(rec.last_banned_at) <= STRIKE_WINDOW_MS)
                .map(|rec| rec.strikes.saturating_add(1))
                .unwrap_or(1)
        } else {
            1
        };
        let duration_minutes = compute_ban_minutes(lock_minutes, rt.progressive, strikes);
        let expires_at = now.saturating_add((duration_minutes as i64).saturating_mul(60_000));
        let reason = if rt.progressive && strikes > 1 {
            format!("连续登录失败 {threshold} 次（第 {strikes} 次递增封禁）")
        } else {
            format!("连续登录失败 {threshold} 次")
        };
        rt.strikes.insert(
            ip.clone(),
            StrikeRecord {
                strikes,
                last_banned_at: now,
            },
        );
        rt.entries.insert(
            ip.clone(),
            IpBanEntry {
                ip: ip.clone(),
                source: IpBanSource::Auto,
                reason,
                banned_at: now,
                expires_at: Some(expires_at),
                strikes,
            },
        );
        if let Err(e) = self.persist_locked(&rt) {
            tracing::warn!("auto IP ban persist failed (in-memory ban still active): {e}");
        }
        IpFailureOutcome::Banned {
            duration_minutes,
            strikes,
        }
    }

    /// 登录成功：清空该来源的失败计数与递增封禁记录。
    pub fn clear_login_failures(&self, ip_text: &str) {
        let Some(ip) = normalize_ip_str(ip_text) else {
            return;
        };
        let mut rt = self.runtime.lock();
        rt.failures.remove(&ip);
        if rt.strikes.remove(&ip).is_some() {
            if let Err(e) = self.persist_locked(&rt) {
                tracing::warn!("clear login IP strike persist failed: {e}");
            }
        }
    }

    /// 手动将指定 IP 加入黑名单。`duration_minutes` 为 `None` 或 `Some(0)` 表示永久封禁。
    pub fn ban_ip(
        &self,
        ip_text: &str,
        duration_minutes: Option<u64>,
        reason: Option<&str>,
        requester_ip: Option<&str>,
    ) -> Result<(), String> {
        let ip = normalize_ip_str(ip_text)
            .ok_or_else(|| "请输入有效的 IPv4 或 IPv6 地址".to_string())?;
        if let Some(self_ip) = requester_ip.and_then(normalize_ip_str) {
            if self_ip == ip {
                return Err("不能封禁当前正在使用的 IP 地址".to_string());
            }
        }
        let now = now_ms();
        let expires_at = match duration_minutes {
            None | Some(0) => None,
            Some(mins) => {
                if mins > MAX_BAN_MINUTES {
                    return Err(format!("封禁时长不能超过 {MAX_BAN_MINUTES} 分钟"));
                }
                Some(now.saturating_add((mins as i64).saturating_mul(60_000)))
            }
        };
        let clean_reason = reason
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(120).collect::<String>())
            .unwrap_or_else(|| "管理员手动封禁".to_string());

        let mut rt = self.runtime.lock();
        rt.entries.insert(
            ip.clone(),
            IpBanEntry {
                ip: ip.clone(),
                source: IpBanSource::Manual,
                reason: clean_reason,
                banned_at: now,
                expires_at,
                strikes: 0,
            },
        );
        rt.failures.remove(&ip);
        self.persist_locked(&rt)
    }

    /// 解除指定 IP 的封禁，并清空其失败与递增计数。
    pub fn unban_ip(&self, ip_text: &str) -> Result<bool, String> {
        let ip = normalize_ip_str(ip_text)
            .ok_or_else(|| "请输入有效的 IPv4 或 IPv6 地址".to_string())?;
        let mut rt = self.runtime.lock();
        let removed = rt.entries.remove(&ip).is_some();
        rt.failures.remove(&ip);
        let strike_removed = rt.strikes.remove(&ip).is_some();
        if removed || strike_removed {
            self.persist_locked(&rt)?;
        }
        Ok(removed)
    }

    /// 清空全部封禁记录与递增计数，返回解封条数。
    pub fn clear_all(&self) -> Result<usize, String> {
        let mut rt = self.runtime.lock();
        let count = rt.entries.len();
        rt.entries.clear();
        rt.failures.clear();
        rt.strikes.clear();
        self.persist_locked(&rt)?;
        Ok(count)
    }

    /// 更新仅存于本模块的三项扩展设置（`progressive` / `scope` / `exemptLoopback`）。
    pub fn update_extras(&self, body: &Value) -> Result<(), String> {
        // 先全部校验，再改内存与落盘，避免半套更新。
        let scope_update = match body.get("scope") {
            Some(Value::String(text)) => {
                let scope = match text.trim().to_ascii_lowercase().as_str() {
                    "panel" => IpBanScope::Panel,
                    "all" => IpBanScope::All,
                    _ => return Err("封禁范围只能选择 panel 或 all".to_string()),
                };
                Some(scope)
            }
            Some(Value::Null) | None => None,
            Some(_) => return Err("封禁范围只能选择 panel 或 all".to_string()),
        };
        let mut rt = self.runtime.lock();
        let mut changed = false;
        if let Some(scope) = scope_update {
            if rt.scope != scope {
                rt.scope = scope;
                changed = true;
            }
        }
        if let Some(progressive) = body.get("progressive").and_then(Value::as_bool) {
            if rt.progressive != progressive {
                rt.progressive = progressive;
                changed = true;
            }
        }
        if let Some(exempt) = body.get("exemptLoopback").and_then(Value::as_bool) {
            if rt.exempt_loopback != exempt {
                rt.exempt_loopback = exempt;
                changed = true;
            }
        }
        if changed {
            self.persist_locked(&rt)?;
        }
        Ok(())
    }

    /// 生成供设置页展示的完整快照；`enabled` / `maxFailures` / `banMinutes` 与安全策略同源。
    pub fn snapshot(
        &self,
        client_ip: Option<String>,
        security: &crate::config::SecurityPolicyConfig,
    ) -> Value {
        let now = now_ms();
        let mut rt = self.runtime.lock();
        if prune_expired_locked(&mut rt, now) {
            if let Err(e) = self.persist_locked(&rt) {
                tracing::warn!("prune expired IP ban persist failed: {e}");
            }
        }
        let mut entries: Vec<Value> = rt
            .entries
            .values()
            .map(|entry| {
                json!({
                    "ip": entry.ip,
                    "source": entry.source,
                    "reason": entry.reason,
                    "bannedAt": entry.banned_at,
                    "expiresAt": entry.expires_at,
                    "remainingSeconds": remaining_seconds_of(entry, now),
                    "strikes": entry.strikes,
                })
            })
            .collect();
        entries.sort_by(|a, b| {
            let ta = a.get("bannedAt").and_then(Value::as_i64).unwrap_or(0);
            let tb = b.get("bannedAt").and_then(Value::as_i64).unwrap_or(0);
            tb.cmp(&ta)
        });
        let client_ip_norm = client_ip
            .as_deref()
            .and_then(normalize_ip_str)
            .or_else(|| client_ip.filter(|s| !s.trim().is_empty()))
            .unwrap_or_default();
        json!({
            "settings": {
                "enabled": security.lockout_enabled,
                "maxFailures": security.fail_threshold,
                "banMinutes": security.lock_minutes,
                "progressive": rt.progressive,
                "scope": rt.scope,
                "exemptLoopback": rt.exempt_loopback,
            },
            "entries": entries,
            "clientIp": client_ip_norm,
            "progressiveCapMinutes": PROGRESSIVE_CAP_MINUTES,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_store() -> (TempDir, IpBanStore) {
        let dir = TempDir::new().expect("tempdir");
        let store = Arc::new(FileStore::new(dir.path().to_path_buf()));
        (dir, IpBanStore::new(store))
    }

    #[test]
    fn progressive_duration_scales_and_caps_at_24h() {
        assert_eq!(compute_ban_minutes(5, false, 4), 5);
        assert_eq!(compute_ban_minutes(5, true, 1), 5);
        assert_eq!(compute_ban_minutes(5, true, 2), 15);
        assert_eq!(compute_ban_minutes(5, true, 3), 45);
        assert_eq!(compute_ban_minutes(5, true, 4), 135);
        assert_eq!(compute_ban_minutes(5, true, 10), 1440);
        assert_eq!(compute_ban_minutes(2000, true, 3), 1440);
    }

    #[test]
    fn auto_ban_persists_scope_and_unban_resets() {
        let (_dir, store) = test_store();
        // 未开启锁定时直接返回 Disabled
        assert_eq!(
            store.record_login_failure("203.0.113.7", false, 5, 5),
            IpFailureOutcome::Disabled
        );
        for _ in 0..4 {
            assert_eq!(
                store.record_login_failure("203.0.113.7", true, 5, 5),
                IpFailureOutcome::Recorded
            );
            assert!(store.check_blocked("203.0.113.7", false).is_none());
        }
        // 第 5 次触发自动封禁 5 分钟
        assert_eq!(
            store.record_login_failure("203.0.113.7", true, 5, 5),
            IpFailureOutcome::Banned {
                duration_minutes: 5,
                strikes: 1
            }
        );
        // panel 范围：面板拦截、数据面放行
        assert!(store.check_blocked("203.0.113.7", false).is_some());
        assert!(store.check_blocked("203.0.113.7", true).is_none());
        // 切到 all 范围后数据面也拦截
        store
            .update_extras(&json!({ "scope": "all" }))
            .expect("extras");
        assert!(store.check_blocked("203.0.113.7", true).is_some());

        // 重启（新实例从同一 SQLite KV load）后封禁仍在
        let reloaded = IpBanStore::new(store.store.clone());
        reloaded.load().expect("load persisted");
        assert!(reloaded.check_blocked("203.0.113.7", true).is_some());

        // 手动解封后封禁消失
        assert!(store.unban_ip("203.0.113.7").expect("unban"));
        assert!(store.check_blocked("203.0.113.7", false).is_none());
    }

    #[test]
    fn loopback_exemption_manual_ban_self_protection_and_permanent() {
        let (_dir, store) = test_store();
        assert_eq!(
            store.record_login_failure("127.0.0.1", true, 5, 5),
            IpFailureOutcome::ExemptLoopback
        );
        assert_eq!(
            store.record_login_failure("::1", true, 5, 5),
            IpFailureOutcome::ExemptLoopback
        );

        let me = "198.51.100.2";
        let self_ban_err = store
            .ban_ip(me, None, None, Some("198.51.100.2"))
            .expect_err("self ban must fail");
        assert!(!self_ban_err.is_empty());
        // 封别人永久有效
        store
            .ban_ip("::ffff:198.51.100.9", None, Some("扫描器"), Some(me))
            .expect("ban other");
        assert!(store.check_blocked("198.51.100.9", false).is_some());

        let sec = crate::config::SecurityPolicyConfig::default();
        let snap = store.snapshot(Some(me.to_string()), &sec);
        assert_eq!(
            snap["settings"]["enabled"],
            serde_json::Value::Bool(sec.lockout_enabled)
        );
        assert_eq!(snap["entries"].as_array().map(Vec::len), Some(1));
        assert_eq!(
            snap["entries"][0]["remainingSeconds"],
            serde_json::Value::Null
        );

        assert_eq!(store.clear_all().expect("clear all"), 1);
        assert!(store.check_blocked("198.51.100.9", false).is_none());
    }
}
