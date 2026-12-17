//! Metadata-only collector inspection. Root values are not resolved or exposed.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{check_wasm_entry, read_manifest, valid_id, valid_version, Archive, Finding, TARGET};

#[derive(Debug, Deserialize)]
struct Identity {
    id: String,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    id: String,
    version: String,
    category: String,
    protocol: u32,
    collector: Identity,
    entry: BTreeMap<String, String>,
    #[serde(default)]
    providers: Vec<serde::de::IgnoredAny>,
    #[serde(default)]
    ui: Option<serde::de::IgnoredAny>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
enum RootKind {
    Home,
    AppConfig,
    AppData,
    LocalAppData,
    EnvOrHome,
}

#[derive(Debug, Deserialize)]
struct Root {
    base: RootKind,
}

#[derive(Debug, Deserialize)]
struct Permissions {
    abi: u32,
    #[serde(default)]
    requires: Vec<String>,
    allowed_roots: Vec<Root>,
    #[serde(default)]
    origins: Vec<serde::de::IgnoredAny>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CollectorPreview {
    pub(super) id: String,
    collector_id: String,
    pub(super) version: String,
    protocol: u32,
    abi: u32,
    module_target: &'static str,
    wasm_header_present: bool,
    declared_capabilities: Vec<String>,
    root_category_counts: BTreeMap<RootKind, usize>,
    uninspected_permission_fields: usize,
}

pub(super) fn inspect(archive: &mut Archive<'_>) -> Result<CollectorPreview, Finding> {
    for name in archive.file_names() {
        let short = name
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or_default();
        if ["script.js", "plugin.js"]
            .iter()
            .any(|s| short.eq_ignore_ascii_case(s))
            || ["pack.json", "wasm.json"]
                .iter()
                .any(|s| short.eq_ignore_ascii_case(s) && name != *s)
        {
            return Err(Finding::AmbiguousCollectorLayout);
        }
    }
    let pack: Manifest = read_manifest(
        archive,
        "pack.json",
        Finding::MissingPack,
        Finding::InvalidPack,
    )?;
    if pack.category != "local_collector" || !pack.providers.is_empty() || pack.ui.is_some() {
        return Err(Finding::AmbiguousCollectorLayout);
    }
    if !valid_id(&pack.id)
        || !valid_id(&pack.collector.id)
        || !pack.collector.id.as_bytes()[0].is_ascii_lowercase()
        || !valid_version(&pack.version)
    {
        return Err(Finding::InvalidPack);
    }
    if pack.protocol != 1 {
        return Err(Finding::UnsupportedProtocol);
    }
    let permissions: Permissions = read_manifest(
        archive,
        "wasm.json",
        Finding::MissingPermissions,
        Finding::InvalidPermissions,
    )?;
    if permissions.abi != 1 {
        return Err(Finding::UnsupportedAbi);
    }
    if !permissions.origins.is_empty()
        || permissions.requires.len() > 4
        || permissions.requires.iter().any(|capability| {
            !matches!(
                capability.as_str(),
                "collector.fs.v1" | "collector.sqlite.v1" | "clock.v1" | "runtime.platform.v1"
            )
        })
    {
        return Err(Finding::UnsupportedCollectorCapability);
    }
    if permissions.allowed_roots.is_empty()
        || permissions.allowed_roots.len() > 64
        || permissions.extra.len() > 32
    {
        return Err(Finding::InvalidPermissions);
    }
    let wasm = pack
        .entry
        .get(TARGET)
        .filter(|_| pack.entry.len() == 1)
        .ok_or(Finding::UnsupportedTarget)?;
    check_wasm_entry(archive, wasm)?;
    let mut roots = BTreeMap::new();
    for rule in permissions.allowed_roots {
        *roots.entry(rule.base).or_insert(0) += 1;
    }
    Ok(CollectorPreview {
        id: pack.id,
        collector_id: pack.collector.id,
        version: pack.version,
        protocol: pack.protocol,
        abi: permissions.abi,
        module_target: TARGET,
        wasm_header_present: true,
        declared_capabilities: permissions.requires,
        root_category_counts: roots,
        uninspected_permission_fields: permissions.extra.len(),
    })
}
