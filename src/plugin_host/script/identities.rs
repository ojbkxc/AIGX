//! 脚本插件提供商身份映射的清理、持久化与跨机对齐。
//!
//! 同一脚本插件包在不同机器上可能因历史安装顺序不同而拿到不同的提供商 ID
//! （例如原名 `teleagent` 与冲突避让名 `teleagent-plugin`）。本模块负责：
//!   1. 卸载或启动时清理「已卸载且账号库中已无账号」的占位，避免永久霸占原名；
//!   2. 将活跃与仍留有账号的包身份映射（不含本机路径或凭据）写入保留键
//!      `scriptPluginIdentities`，随云同步与整库备份一起迁移；
//!   3. 云同步下载、整库恢复或启动时将本机别名表与库中记录对齐；
//!   4. 账号导出 / 导入时按同一包 ID 做安全重映射，并支持旧快照手动关联冲突别名。
//!
//! AIGX 的存储形态与上游不同：包表（`Vec<ScriptPackage>`）与别名表
//! （[`Identities`]）分两个 KV 键，身份映射快照另落 `scriptPluginIdentities`。
//! 本模块只依赖 [`FileStore`]，不持有任何全局单例。

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::source::{self as source_mod, InstallSource};
use super::storage::Identities;
use super::types::{ScriptPackage, ScriptProviderInfo, ScriptSource};
use crate::storage::FileStore;

mod transfer;
pub use transfer::{export_for_providers, prepare_import};

/// `kv` 表中的保留键名（已登记到云同步白名单）。
pub const KV_KEY: &str = "scriptPluginIdentities";

const MAX_SYNCED_PACKAGES: usize = 256;
const MAX_ALIASES_PER_PACKAGE: usize = 64;

fn version_one() -> u32 {
    1
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentityRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncedIdentities {
    #[serde(default = "version_one")]
    pub version: u32,
    #[serde(default)]
    pub packages: BTreeMap<String, IdentityRecord>,
}

impl Default for SyncedIdentities {
    fn default() -> Self {
        Self {
            version: version_one(),
            packages: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReconcileOutcome {
    pub changed: bool,
    pub needs_reload: bool,
}

/// 账号表中实际出现过的全部提供商 ID（含当前隐藏的账号）。
pub fn account_providers(
    sessions: &crate::account_session::AccountSessionStore,
) -> HashSet<String> {
    sessions
        .all()
        .into_iter()
        .map(|session| session.provider.trim().to_string())
        .filter(|provider| !provider.is_empty())
        .collect()
}

pub fn valid_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-_.".contains(&ch))
        && !id.starts_with("custom-")
}

fn valid_original_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .next()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|ch| ch.is_ascii_alphanumeric() || b"-_.".contains(&ch))
}

/// AIGX 的包 id 就是 npm 包名（`@scope/name` 或裸名）。
fn valid_package_id(id: &str) -> bool {
    super::packages::validate_name(id).is_ok()
}

/// 内置 / 原生已占用的 provider：脚本不得作为别名抢占。
fn is_builtin_or_suspended(id: &str) -> bool {
    crate::plugin_host::registry::is_hard_reserved(id)
        || crate::account_session::registry::PROVIDERS
            .iter()
            .any(|spec| spec.kind == id)
        || crate::account_session::registry::SESSION_PROVIDERS
            .iter()
            .any(|(kind, _)| *kind == id)
}

/// 包当前生效的「声明 id → 实际 id」映射（别名表为空时按同名兜底）。
pub fn package_aliases(package: &ScriptPackage) -> BTreeMap<String, String> {
    let mut aliases: BTreeMap<String, String> = package
        .provider_aliases
        .iter()
        .filter_map(|(declared, actual)| {
            actual
                .as_str()
                .map(|actual| (declared.clone(), actual.to_string()))
        })
        .collect();
    if aliases.is_empty() {
        aliases = package
            .providers
            .iter()
            .map(|info| (info.id.clone(), info.id.clone()))
            .collect();
    }
    aliases
}

/// 从 `source_ref` 里拆出 `(name, version)`；scoped 名（`@scope/name`）的
/// 前导 `@` 不是版本分隔符。
fn split_ref(source_ref: &str) -> (String, String) {
    match source_ref.rsplit_once('@') {
        Some((name, version)) if !name.is_empty() => (name.to_string(), version.to_string()),
        _ => (source_ref.to_string(), String::new()),
    }
}

fn record_from_package(package: &ScriptPackage) -> Option<IdentityRecord> {
    let aliases = package_aliases(package);
    if aliases.is_empty() {
        return None;
    }
    let (source, selector, repository) = match package.source {
        ScriptSource::Local => (None, None, None),
        ScriptSource::Github => {
            let (repository, reference) = split_ref(&package.source_ref);
            (
                Some(format!("github:{repository}")),
                (!reference.trim().is_empty()).then_some(reference),
                Some(repository),
            )
        }
        ScriptSource::Magpie => {
            let (name, version) = split_ref(&package.source_ref);
            (
                Some(format!("magpie:{name}")),
                (!version.trim().is_empty()).then_some(version),
                None,
            )
        }
        ScriptSource::Npm => {
            let (name, version) = split_ref(&package.source_ref);
            (
                Some(name),
                (!version.trim().is_empty()).then_some(version),
                None,
            )
        }
    };
    Some(IdentityRecord {
        // 用 npm 包名（= 包 id）做 name：前端按目录条目 name 精准匹配缺失插件。
        name: Some(package.id.clone()),
        source,
        selector,
        repository,
        aliases,
    })
}

fn clean_text(value: Option<&str>, limit: usize) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() || trimmed.len() > limit || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.to_string())
}

/// 校验并归一化外部或库内读取的身份映射，剔除非法包、本机路径与跨包冲突分配。
pub fn sanitize_synced(raw: SyncedIdentities) -> SyncedIdentities {
    let entries: Vec<_> = raw
        .packages
        .into_iter()
        .take(MAX_SYNCED_PACKAGES)
        .filter(|(pkg_id, _)| valid_package_id(pkg_id))
        .collect();
    // 统计跨包重复声明的 allocated ID：出现冲突时对冲突项全部丢弃。
    let mut alloc_counts: HashMap<String, usize> = HashMap::new();
    for (_, record) in &entries {
        let mut per_pkg = HashSet::new();
        for (original, allocated) in record.aliases.iter().take(MAX_ALIASES_PER_PACKAGE) {
            if valid_original_id(original)
                && valid_provider_id(allocated)
                && !is_builtin_or_suspended(allocated)
                && per_pkg.insert(allocated.clone())
            {
                *alloc_counts.entry(allocated.clone()).or_insert(0) += 1;
            }
        }
    }

    let mut packages = BTreeMap::new();
    for (pkg_id, record) in entries {
        let name = clean_text(record.name.as_deref(), 180);
        let raw_source = clean_text(record.source.as_deref(), 260);
        let raw_selector = clean_text(record.selector.as_deref(), 200);
        let (source, selector, repository) = match raw_source.as_deref() {
            Some(source) => match source_mod::parse(source) {
                Ok(InstallSource::Local { .. }) | Err(_) => (None, None, None),
                Ok(InstallSource::Github {
                    repository,
                    reference,
                }) => (
                    Some(format!("github:{repository}")),
                    (!reference.is_empty()).then_some(reference),
                    Some(repository),
                ),
                Ok(InstallSource::Magpie { name, .. }) => {
                    (Some(format!("magpie:{name}")), raw_selector.clone(), None)
                }
                Ok(InstallSource::Npm { name, .. }) => (Some(name), raw_selector.clone(), None),
            },
            None => (None, None, None),
        };
        let mut aliases = BTreeMap::new();
        let mut seen_in_pkg = HashSet::new();
        for (original, allocated) in record.aliases.into_iter().take(MAX_ALIASES_PER_PACKAGE) {
            if !valid_original_id(&original)
                || !valid_provider_id(&allocated)
                || is_builtin_or_suspended(&allocated)
                || alloc_counts.get(&allocated).copied().unwrap_or(0) > 1
            {
                continue;
            }
            if seen_in_pkg.insert(allocated.clone()) {
                aliases.insert(original, allocated);
            }
        }
        if aliases.is_empty() {
            continue;
        }
        packages.insert(
            pkg_id,
            IdentityRecord {
                name,
                source,
                selector,
                repository,
                aliases,
            },
        );
    }
    SyncedIdentities {
        version: version_one(),
        packages,
    }
}

pub fn parse_synced_value(value: &Value) -> Result<SyncedIdentities, String> {
    if !value.is_object() {
        return Err("scriptPluginIdentities 必须是 JSON 对象".into());
    }
    let parsed: SyncedIdentities = serde_json::from_value(value.clone())
        .map_err(|_| "scriptPluginIdentities 格式无效".to_string())?;
    Ok(sanitize_synced(parsed))
}

pub fn load_from_db(store: &FileStore) -> Option<SyncedIdentities> {
    store
        .get::<SyncedIdentities>(KV_KEY)
        .ok()
        .flatten()
        .map(sanitize_synced)
}

/// 清理「未安装且账号库中已无任何残留账号」的历史占位。
pub fn prune_unused(
    identities: &mut Identities,
    installed: &HashSet<String>,
    active_accounts: &HashSet<String>,
) -> bool {
    let before = identities.len();
    identities.retain(|pkg_id, aliases| {
        installed.contains(pkg_id)
            || aliases
                .values()
                .any(|provider| active_accounts.contains(provider))
    });
    identities.len() != before
}

/// 构建准备写入 `scriptPluginIdentities` 的身份映射快照。
pub fn build_synced_snapshot(
    packages: &[ScriptPackage],
    identities: &Identities,
    existing: Option<&SyncedIdentities>,
    active_accounts: Option<&HashSet<String>>,
) -> SyncedIdentities {
    let mut synced = BTreeMap::new();
    let mut used_allocated = HashSet::new();

    for package in packages {
        if let Some(record) = record_from_package(package) {
            for allocated in record.aliases.values() {
                used_allocated.insert(allocated.clone());
            }
            synced.insert(package.id.clone(), record);
        }
    }

    let retain_uninstalled = |aliases: &BTreeMap<String, String>, used: &HashSet<String>| {
        !aliases.is_empty()
            && aliases.values().all(|id| !used.contains(id))
            && active_accounts
                .is_none_or(|accounts| aliases.values().any(|id| accounts.contains(id)))
    };

    if let Some(existing) = existing {
        for (pkg_id, record) in &existing.packages {
            if synced.contains_key(pkg_id) {
                continue;
            }
            if retain_uninstalled(&record.aliases, &used_allocated) {
                for allocated in record.aliases.values() {
                    used_allocated.insert(allocated.clone());
                }
                synced.insert(pkg_id.clone(), record.clone());
            }
        }
    }

    for (pkg_id, aliases) in identities {
        if synced.contains_key(pkg_id) {
            continue;
        }
        if retain_uninstalled(aliases, &used_allocated) {
            for allocated in aliases.values() {
                used_allocated.insert(allocated.clone());
            }
            synced.insert(
                pkg_id.clone(),
                IdentityRecord {
                    aliases: aliases.clone(),
                    ..IdentityRecord::default()
                },
            );
        }
    }

    sanitize_synced(SyncedIdentities {
        version: version_one(),
        packages: synced,
    })
}

/// 将本机身份映射同步落库；内容确实变更时通知云同步排期。
pub fn sync_to_db(
    store: &FileStore,
    packages: &[ScriptPackage],
    identities: &Identities,
    active_accounts: Option<&HashSet<String>>,
) {
    let existing = load_from_db(store);
    let next = build_synced_snapshot(packages, identities, existing.as_ref(), active_accounts);
    if existing.is_none() && next.packages.is_empty() {
        return;
    }
    if existing.as_ref() == Some(&next) {
        return;
    }
    if store.put(KV_KEY, &next).is_err() {
        return;
    }
    if let Err(error) =
        crate::scheduled_tasks::task_state::schedule_now(crate::sync::scheduler::TASK_KEY)
    {
        tracing::debug!("[Script] 通知云同步排期失败：{error}");
    }
}

/// 把包的实际 provider 列表与别名重写为 `new_aliases`。
fn remap_package_providers(package: &mut ScriptPackage, new_aliases: &BTreeMap<String, String>) {
    let old_aliases = package_aliases(package);
    let mut old_to_new = HashMap::new();
    for (original, new_id) in new_aliases {
        let old_id = old_aliases
            .get(original)
            .map(String::as_str)
            .unwrap_or(original.as_str());
        if old_id != new_id {
            old_to_new.insert(old_id.to_string(), new_id.clone());
        }
    }
    if !old_to_new.is_empty() {
        let mut next_disabled = Vec::with_capacity(package.disabled_providers.len());
        for id in &package.disabled_providers {
            let mapped = old_to_new.get(id).cloned().unwrap_or_else(|| id.clone());
            if !next_disabled.contains(&mapped) {
                next_disabled.push(mapped);
            }
        }
        package.disabled_providers = next_disabled;
        if !package.provider_options.is_empty() {
            let previous = std::mem::take(&mut package.provider_options);
            let mut next = serde_json::Map::new();
            for (key, value) in previous {
                let mapped = old_to_new.get(&key).cloned().unwrap_or(key);
                next.entry(mapped).or_insert(value);
            }
            package.provider_options = next;
        }
    }
    let mut next_providers: Vec<ScriptProviderInfo> = Vec::new();
    for info in &package.providers {
        let mapped = old_to_new
            .get(&info.id)
            .cloned()
            .unwrap_or_else(|| info.id.clone());
        if new_aliases.values().any(|id| id == &mapped)
            && !next_providers.iter().any(|provider| provider.id == mapped)
        {
            let mut cloned = info.clone();
            cloned.id = mapped;
            next_providers.push(cloned);
        }
    }
    for new_id in new_aliases.values() {
        if !next_providers.iter().any(|provider| &provider.id == new_id) {
            next_providers.push(ScriptProviderInfo::new(new_id.clone(), String::new()));
        }
    }
    package.provider_aliases = new_aliases
        .iter()
        .map(|(declared, actual)| (declared.clone(), Value::String(actual.clone())))
        .collect();
    package.providers = next_providers;
}

/// 将库中的同步身份映射应用到本机（云同步下载、整库恢复与启动对齐）。
pub fn apply_synced(
    packages: &mut [ScriptPackage],
    identities: &mut Identities,
    synced: &SyncedIdentities,
    active_accounts: &HashSet<String>,
) -> ReconcileOutcome {
    let installed: HashSet<String> = packages.iter().map(|package| package.id.clone()).collect();
    let mut effective_remote: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut remote_owners: HashMap<String, String> = HashMap::new();

    for (pkg_id, record) in &synced.packages {
        if record.aliases.is_empty() {
            continue;
        }
        let relevant = installed.contains(pkg_id)
            || record
                .aliases
                .values()
                .any(|provider| active_accounts.contains(provider));
        if !relevant {
            continue;
        }
        for allocated in record.aliases.values() {
            remote_owners.insert(allocated.clone(), pkg_id.clone());
        }
        effective_remote.insert(pkg_id.clone(), record.aliases.clone());
    }

    let mut outcome = ReconcileOutcome::default();

    // 1. 将远端记录的包映射写入本机，并同步更新已安装同包的 provider 列表。
    for (pkg_id, remote_aliases) in &effective_remote {
        if identities.get(pkg_id) != Some(remote_aliases) {
            identities.insert(pkg_id.clone(), remote_aliases.clone());
            outcome.changed = true;
        }
        if let Some(package) = packages.iter_mut().find(|item| &item.id == pkg_id) {
            let current_aliases = package_aliases(package);
            let providers_match = remote_aliases
                .values()
                .all(|id| package.providers.iter().any(|provider| &provider.id == id))
                && package.providers.len() == remote_aliases.len();
            if current_aliases != *remote_aliases || !providers_match {
                remap_package_providers(package, remote_aliases);
                outcome.changed = true;
                if package.enabled {
                    outcome.needs_reload = true;
                }
            }
        }
    }

    // 2. 本机装有远端未记录的其他包时，若其现用 ID 与远端有账号的包撞车，
    //    清空其冲突别名以便重载重分配。
    for package in packages.iter_mut() {
        if effective_remote.contains_key(&package.id) {
            continue;
        }
        let collides = package_aliases(package).values().any(|id| {
            remote_owners
                .get(id)
                .is_some_and(|owner| owner != &package.id)
        });
        if collides {
            package.provider_aliases.retain(|_, allocated| {
                remote_owners
                    .get(allocated.as_str().unwrap_or_default())
                    .is_none_or(|owner| owner == &package.id)
            });
            package.providers.retain(|provider| {
                remote_owners
                    .get(&provider.id)
                    .is_none_or(|owner| owner == &package.id)
            });
            if let Some(saved) = identities.get_mut(&package.id) {
                saved.retain(|_, allocated| {
                    remote_owners
                        .get(allocated)
                        .is_none_or(|owner| owner == &package.id)
                });
                if saved.is_empty() {
                    identities.remove(&package.id);
                }
            }
            outcome.changed = true;
            if package.enabled {
                outcome.needs_reload = true;
            }
        }
    }

    // 3. 移除与远端归属冲突的本机未安装旧占位。
    let before_ids = identities.len();
    identities.retain(|pkg_id, aliases| {
        effective_remote.contains_key(pkg_id)
            || installed.contains(pkg_id)
            || !aliases
                .values()
                .any(|id| remote_owners.get(id).is_some_and(|owner| owner != pkg_id))
    });
    if identities.len() != before_ids {
        outcome.changed = true;
    }

    if prune_unused(identities, &installed, active_accounts) {
        outcome.changed = true;
    }

    outcome
}

/// 启动阶段对齐：合并库中的新身份映射并清理无账号僵尸占位。
pub fn reconcile_on_startup(
    packages: &mut [ScriptPackage],
    identities: &mut Identities,
    store: &FileStore,
    active_accounts: &HashSet<String>,
) -> bool {
    if let Some(synced) = load_from_db(store) {
        apply_synced(packages, identities, &synced, active_accounts).changed
    } else {
        let installed: HashSet<String> =
            packages.iter().map(|package| package.id.clone()).collect();
        prune_unused(identities, &installed, active_accounts)
    }
}

/// 检查 `alias` 是否是 `original` 在 `identity.mjs` 规则下的合法身份或冲突派生名。
pub fn is_compatible_alias(original: &str, alias: &str, package_id: &str) -> bool {
    if !valid_original_id(original) || !valid_provider_id(alias) {
        return false;
    }
    if alias == original {
        return true;
    }
    let prefix = if original.starts_with("custom-") {
        "magpie-"
    } else {
        ""
    };
    let truncated = &original[..original.len().min(90)];
    let base = format!("{prefix}{truncated}-plugin");
    if alias == base {
        return true;
    }
    let suffix = &format!("{:x}", Sha256::digest(package_id.as_bytes()))[..12];
    alias == format!("{base}-{suffix}")
}

/// 手动将某个冲突别名关联到本机已安装的同源脚本插件。
#[allow(clippy::too_many_arguments)]
pub fn bind_alias_in_registry(
    packages: &mut [ScriptPackage],
    identities: &mut Identities,
    package_id: &str,
    original: &str,
    alias: &str,
    active_accounts: &HashSet<String>,
    reserved_native: &HashSet<String>,
) -> Result<(), String> {
    let original = original.trim();
    let alias = alias.trim();
    if !is_compatible_alias(original, alias, package_id) {
        return Err("目标提供商标识与该脚本插件不匹配，未执行关联".into());
    }
    if is_builtin_or_suspended(alias) || reserved_native.contains(alias) {
        return Err("目标提供商标识已被内置或原生插件占用".into());
    }
    if !active_accounts.contains(alias) {
        return Err("账号库中没有等待恢复的该提供商账号".into());
    }

    let installed: HashSet<String> = packages.iter().map(|package| package.id.clone()).collect();
    prune_unused(identities, &installed, active_accounts);

    if packages
        .iter()
        .any(|pkg| pkg.id != package_id && pkg.providers.iter().any(|id| id.id == alias))
    {
        return Err("目标提供商标识已被另一个已安装插件占用".into());
    }
    if identities
        .iter()
        .any(|(owner, aliases)| owner != package_id && aliases.values().any(|id| id == alias))
    {
        return Err("目标提供商标识已归属另一插件的历史账号，未覆盖".into());
    }

    let Some(package) = packages.iter_mut().find(|pkg| pkg.id == package_id) else {
        return Err("脚本插件不存在".into());
    };
    let mut aliases = package_aliases(package);
    let Some(current) = aliases.get(original).cloned() else {
        return Err("该脚本插件不提供对应的原始提供商".into());
    };
    if current == alias {
        return Ok(());
    }
    if active_accounts.contains(&current) {
        return Err(format!(
            "当前插件在「{current}」下已有账号，无法直接切换为「{alias}」"
        ));
    }
    aliases.insert(original.to_string(), alias.to_string());
    remap_package_providers(package, &aliases);
    identities.insert(package_id.to_string(), aliases);
    Ok(())
}

/// 原生 / 内置已占用的 provider 集合（供 `bind_alias` 拒绝抢占）。
pub fn native_reserved_ids(
    native_registry: &crate::plugin_host::registry::PackRegistry,
) -> HashSet<String> {
    let mut reserved: HashSet<String> = native_registry
        .list()
        .iter()
        .flat_map(|pack| pack.providers.iter().map(|provider| provider.id.clone()))
        .collect();
    reserved.extend(
        crate::account_session::registry::PROVIDERS
            .iter()
            .map(|spec| spec.kind.to_string()),
    );
    reserved.extend(
        crate::account_session::registry::SESSION_PROVIDERS
            .iter()
            .map(|(kind, _)| (*kind).to_string()),
    );
    reserved
}

/// 返回给前端的脚本身份映射（用于缺失插件精准匹配与冲突别名恢复）。
pub fn snapshot_json(store: &FileStore) -> Value {
    let synced = load_from_db(store).unwrap_or_default();
    serde_json::to_value(synced.packages).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_package(id: &str, aliases: &[(&str, &str)], enabled: bool) -> ScriptPackage {
        let provider_aliases = aliases
            .iter()
            .map(|(declared, actual)| ((*declared).to_string(), json!(actual)))
            .collect();
        let providers = aliases
            .iter()
            .map(|(_, actual)| ScriptProviderInfo::new(*actual, String::new()))
            .collect();
        ScriptPackage {
            id: id.into(),
            label: id.into(),
            version: "0.2.1".into(),
            source: ScriptSource::Github,
            source_ref: format!("goodtome/{id}@main"),
            enabled,
            providers,
            provider_aliases,
            ..Default::default()
        }
    }

    #[test]
    fn prune_unused_releases_uninstalled_without_accounts_and_keeps_with_accounts() {
        let mut identities = Identities::from([
            (
                "magpie-teleagent-login".to_string(),
                BTreeMap::from([("teleagent".to_string(), "teleagent".to_string())]),
            ),
            (
                "opencode-teleagent-auth".to_string(),
                BTreeMap::from([("teleagent".to_string(), "teleagent-plugin".to_string())]),
            ),
        ]);
        let installed = HashSet::new();
        let accounts = HashSet::from(["teleagent-plugin".to_string()]);
        assert!(prune_unused(&mut identities, &installed, &accounts));
        assert!(!identities.contains_key("magpie-teleagent-login"));
        assert!(identities.contains_key("opencode-teleagent-auth"));
    }

    #[test]
    fn apply_synced_rebinds_installed_package_to_remote_alias() {
        let mut packages = vec![sample_package(
            "magpie-teleagent-login",
            &[("teleagent", "teleagent")],
            true,
        )];
        let mut identities = Identities::from([(
            "magpie-teleagent-login".to_string(),
            BTreeMap::from([("teleagent".to_string(), "teleagent".to_string())]),
        )]);
        let synced = SyncedIdentities {
            version: 1,
            packages: BTreeMap::from([(
                "magpie-teleagent-login".to_string(),
                IdentityRecord {
                    name: Some("magpie-teleagent-login".into()),
                    source: Some("github:goodtome/magpie-teleagent-login".into()),
                    aliases: BTreeMap::from([("teleagent".into(), "teleagent-plugin".into())]),
                    ..Default::default()
                },
            )]),
        };
        let accounts = HashSet::from(["teleagent-plugin".to_string()]);
        let outcome = apply_synced(&mut packages, &mut identities, &synced, &accounts);
        assert!(outcome.changed);
        assert!(outcome.needs_reload);
        assert_eq!(packages[0].providers[0].id, "teleagent-plugin");
        assert_eq!(
            packages[0]
                .provider_aliases
                .get("teleagent")
                .and_then(Value::as_str),
            Some("teleagent-plugin")
        );
    }

    #[test]
    fn bind_alias_accepts_conflict_suffix_and_blocks_overwrite_when_accounts_exist() {
        let mut packages = vec![sample_package(
            "magpie-teleagent-login",
            &[("teleagent", "teleagent")],
            true,
        )];
        let mut identities = Identities::new();
        let both = HashSet::from(["teleagent".to_string(), "teleagent-plugin".to_string()]);
        assert!(bind_alias_in_registry(
            &mut packages,
            &mut identities,
            "magpie-teleagent-login",
            "teleagent",
            "teleagent-plugin",
            &both,
            &HashSet::new()
        )
        .is_err());
        let only_alias = HashSet::from(["teleagent-plugin".to_string()]);
        assert!(bind_alias_in_registry(
            &mut packages,
            &mut identities,
            "magpie-teleagent-login",
            "teleagent",
            "unrelated-plugin",
            &only_alias,
            &HashSet::new()
        )
        .is_err());
        bind_alias_in_registry(
            &mut packages,
            &mut identities,
            "magpie-teleagent-login",
            "teleagent",
            "teleagent-plugin",
            &only_alias,
            &HashSet::new(),
        )
        .expect("同源冲突别名应允许关联");
        assert_eq!(packages[0].providers[0].id, "teleagent-plugin");
    }

    #[test]
    fn sanitize_synced_strips_local_sources_and_conflicts() {
        let cleaned = sanitize_synced(SyncedIdentities {
            version: 1,
            packages: BTreeMap::from([
                (
                    "pkg-alpha".to_string(),
                    IdentityRecord {
                        name: Some("pkg-alpha".into()),
                        source: Some("file:/etc/passwd".into()),
                        aliases: BTreeMap::from([
                            ("safe".into(), "safe-provider".into()),
                            ("teleagent".into(), "teleagent".into()),
                        ]),
                        ..Default::default()
                    },
                ),
                (
                    "pkg-beta".to_string(),
                    IdentityRecord {
                        name: Some("pkg-beta".into()),
                        source: Some("github:goodtome/magpie-teleagent-login".into()),
                        aliases: BTreeMap::from([
                            ("teleagent".into(), "teleagent".into()),
                            ("other".into(), "workbuddy".into()),
                        ]),
                        ..Default::default()
                    },
                ),
            ]),
        });
        let alpha = cleaned.packages.get("pkg-alpha").expect("合法别名应保留");
        assert_eq!(alpha.source.as_deref(), None, "本地 file: 路径不得参与同步");
        assert_eq!(
            alpha.aliases,
            BTreeMap::from([("safe".into(), "safe-provider".into())]),
            "跨包撞车的 teleagent 应被剔除"
        );
        assert!(!cleaned.packages.contains_key("pkg-beta"));
    }

    /// 本机来源（`ScriptSource::Local`）的**路径本身**不参与跨机同步（测试名里的
    /// 「skips local sources」指路径，不是整条记录）：`source`/`selector`/`repository`
    /// 必须被剥成 `None`。包身份（id + 别名映射）仍要带上——`record_from_package`
    /// 对 Local 只把这三个字段置空，别名照旧；`sanitize_synced` 对 `file:` 来源做
    /// 同样处理（对齐上游 A2A：`PackageSource::Local => (None, None, None)`）。
    /// 若整条丢弃，换机后同名包会拿不到别名映射，「账号导入按同包 ID 重映射」
    /// 就失效了（见 `transfer::prepare_import`）。
    #[test]
    fn build_snapshot_skips_local_sources() {
        let mut local = sample_package("dev-plugin", &[("dev", "dev")], false);
        local.source = ScriptSource::Local;
        local.source_ref = "/home/dev/plugin".into();
        let snap = build_synced_snapshot(&[local], &Identities::new(), None, None);
        let record = snap
            .packages
            .get("dev-plugin")
            .expect("本机来源的包身份仍参与同步（只有路径不参与）");
        assert_eq!(record.source.as_deref(), None, "本机路径不得写进同步快照");
        assert_eq!(record.selector, None);
        assert_eq!(record.repository, None);
        assert_eq!(
            record.aliases,
            BTreeMap::from([("dev".into(), "dev".into())]),
            "别名映射必须原样保留（换机后按包 ID 重映射依赖它）"
        );
    }
}
