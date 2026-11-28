// Ported from Agent2API v3.6.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! `desktop.launch.v1` 的客户端声明（`wasm.json` 的 `desktop_launch` 键）。
//!
//! ── 语义 ────────────────────────────────────────────────────────────
//! 插件声明「我能把账号凭证切换进哪些本机客户端」。宿主据此在管理面展示
//! 可启动客户端、校验所选程序确为该客户端、并把凭证写进声明限定的位置。
//! **声明本身即授权边界**：`params` 里的路径/资源名一律对照本声明校验，
//! 声明之外的任何路径都不会被读写。
//!
//! ── 3.6.1 变更（逐条对齐）─────────────────────────────────────────
//! - `Identity::Authenticode { signers }`：以 Authenticode 签名者身份校验
//!   可执行文件（`signers` ≤ 8，见 [`validate`]）。签名读取见
//!   `windows/signature.rs`（Win32 `CryptQueryObject` 等）。
//! - `client.switch_only`：「仅切换凭证」，与 `hot_switch` / `proxy_launch`
//!   互斥——声明同时出现即拒绝（「仅切换凭证的客户端不支持在线重载或代理
//!   启动」）。
//!
//! ── AIGX 侧差异 ────────────────────────────────────────────────────
//! - 上游把 `desktop_launch` 解析成强类型 [`Declaration`] 存进清单；AIGX 的
//!   [`WasmManifest`](super::super::manifest::WasmManifest) 仍存原始 JSON，
//!   `read_manifest` 阶段用本模块**校验**它（见 `manifest.rs`）。运行期需要
//!   结构化声明时再 `serde_json::from_value` 解析。
//! - 上游的 `CredentialPlan`（插件回报的凭证修改方案）属于「实际写凭证」
//!   链路，AIGX 当前未接通该链路（见 `operations.rs` 平台说明），故不在此
//!   定义，避免出现无消费者的死结构。

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// 能力名（与 `CAPABILITIES` / `SERVED_CAPABILITIES` 一致）。
pub const CAPABILITY: &str = "desktop.launch.v1";
/// 宿主 → 插件的「资格检查」方法。
pub const CHECK: &str = "desktop.launch.check";
/// 宿主 → 插件的「准备凭证修改方案」方法。
pub const PREPARE: &str = "desktop.launch.prepare";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Declaration {
    pub version: u32,
    pub clients: Vec<Client>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Client {
    pub id: String,
    pub label: String,
    pub platform: String,
    pub executables: Vec<String>,
    pub locations: Vec<Location>,
    pub identity: Identity,
    /// 「仅切换凭证」：与 `hot_switch` / `proxy_launch` 互斥。
    #[serde(default)]
    pub switch_only: bool,
    #[serde(default)]
    pub hot_switch: Option<HotSwitch>,
    #[serde(default)]
    pub proxy_launch: Option<ProxyLaunch>,
    pub resources: Vec<Resource>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProxyLaunch {
    pub kind: ProxyLaunchKind,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProxyLaunchKind {
    ChromiumEnv,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HotSwitch {
    pub service_executables: Vec<String>,
    #[serde(default = "default_respawn_timeout_ms")]
    pub respawn_timeout_ms: u64,
}

fn default_respawn_timeout_ms() -> u64 {
    15_000
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Location {
    pub root: Root,
    pub path: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Root {
    Home,
    AppData,
    LocalAppData,
    ProgramFiles,
    ProgramFilesX86,
    Installation,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Identity {
    JsonProduct {
        path: String,
        field: String,
        values: Vec<String>,
    },
    PeProduct {
        values: Vec<String>,
        minimum_version: [u16; 3],
        absent: Vec<String>,
    },
    /// 3.6.1 新增：以 Authenticode 签名者身份校验（`signers` ≤ 8）。
    Authenticode { signers: Vec<String> },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Resource {
    pub id: String,
    pub label: String,
    pub storage: Storage,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BaseLocation {
    pub location: Location,
    pub field: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Storage {
    JsonFile {
        location: Location,
        #[serde(default)]
        base_from: Option<BaseLocation>,
        fields: Vec<String>,
        #[serde(default)]
        prefixes: Vec<String>,
        #[serde(default)]
        create: bool,
    },
    Sqlite {
        location: Location,
        #[serde(default)]
        variants: Vec<Location>,
        table: String,
        key_column: String,
        value_column: String,
        keys: Vec<String>,
    },
    Keyring {
        target: String,
        username: String,
    },
}

/// 标识符合法性（客户端 id / 资源 id / 字段名）。
pub fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

/// JSON 字段名合法性（去首尾空白、无控制字符、非原型污染键）。
pub fn json_field(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value.trim() == value
        && !value.chars().any(char::is_control)
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

/// JSON 前缀合法性（必须是 `xxx:` 形态）。
pub fn json_prefix(value: &str) -> bool {
    json_field(value) && value.len() >= 2 && value.ends_with(':')
}

/// 通用文案合法性：非空白、长度受限、无控制字符。
pub fn text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
}

/// 相对路径合法性（拒绝盘符/绝对路径/保留设备名/尾随点空格）。
pub fn relative(value: &str) -> bool {
    !(value.is_empty()
        || value.len() > 1024
        || value.contains(['\\', ':', '\0', '<', '>', '"', '|', '?', '*']))
        && !value.chars().any(char::is_control)
        && value.split('/').all(|part| {
            let base = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.ends_with(['.', ' '])
                && !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                && !((base.starts_with("COM") || base.starts_with("LPT"))
                    && base.len() == 4
                    && matches!(base.as_bytes()[3], b'1'..=b'9'))
        })
}

fn names(values: &[String], maximum: usize) -> bool {
    !values.is_empty()
        && values.len() <= maximum
        && values.iter().all(|value| text(value, 256))
        && values.iter().collect::<HashSet<_>>().len() == values.len()
}

fn resource_location(location: &Location) -> bool {
    if !relative(&location.path)
        || matches!(location.root, Root::ProgramFiles | Root::ProgramFilesX86)
    {
        return false;
    }
    let mut parts = location.path.split('/');
    let first = parts.next().unwrap_or("").to_ascii_lowercase();
    if first == ".zcode" {
        return parts
            .next()
            .is_some_and(|second| second.eq_ignore_ascii_case("v2"))
            && parts.next().is_some();
    }
    !matches!(
        first.as_str(),
        "microsoft"
            | "windows"
            | "programs"
            | "temp"
            | ".ssh"
            | ".aws"
            | ".azure"
            | ".gnupg"
            | ".agent2api"
            | "google"
            | "mozilla"
    ) && location.path.split('/').count() >= 2
}

impl Declaration {
    /// 声明自洽性校验。失败文案与上游逐字一致（前端按文案提示）。
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 || self.clients.is_empty() || self.clients.len() > 8 {
            return Err("本机客户端声明的版本或数量无效".into());
        }
        let mut clients = HashSet::new();
        for client in &self.clients {
            if !identifier(&client.id)
                || !clients.insert(&client.id)
                || !text(&client.label, 128)
                || client.platform != "windows"
                || !names(&client.executables, 8)
                || client.executables.iter().any(|name| {
                    !relative(name)
                        || name.contains('/')
                        || !name.to_ascii_lowercase().ends_with(".exe")
                })
                || client.locations.is_empty()
                || client.locations.len() > 16
                || client.locations.iter().any(|location| {
                    !relative(&location.path) || matches!(location.root, Root::Installation)
                })
            {
                return Err("本机客户端名称、平台或程序范围无效".into());
            }
            match &client.identity {
                Identity::JsonProduct {
                    path,
                    field,
                    values,
                } if relative(path) && identifier(field) && names(values, 8) => {}
                Identity::PeProduct { values, absent, .. }
                    if names(values, 8)
                        && !absent.is_empty()
                        && absent.len() <= 8
                        && absent.iter().all(|path| relative(path)) => {}
                // 3.6.1：Authenticode 签名者 ≤ 8，逐条非空白。
                Identity::Authenticode { signers } if names(signers, 8) => {}
                _ => return Err("本机客户端身份校验声明无效".into()),
            }
            // 3.6.1：仅切换凭证与在线重载/代理启动互斥。
            if client.switch_only && (client.hot_switch.is_some() || client.proxy_launch.is_some())
            {
                return Err("仅切换凭证的客户端不支持在线重载或代理启动".into());
            }
            if let Some(hot_switch) = &client.hot_switch {
                if !names(&hot_switch.service_executables, 8)
                    || hot_switch.service_executables.iter().any(|name| {
                        !relative(name)
                            || name.contains('/')
                            || !name.to_ascii_lowercase().ends_with(".exe")
                            || client
                                .executables
                                .iter()
                                .any(|main_name| main_name.eq_ignore_ascii_case(name))
                    })
                    || !(1_000..=30_000).contains(&hot_switch.respawn_timeout_ms)
                {
                    return Err("本机客户端在线切换配置无效".into());
                }
            }
            let mut resources = HashSet::new();
            if client.resources.is_empty() || client.resources.len() > 8 {
                return Err("本机凭证资源数量无效".into());
            }
            for resource in &client.resources {
                if !identifier(&resource.id)
                    || !resources.insert(&resource.id)
                    || !text(&resource.label, 128)
                {
                    return Err("本机凭证资源标识无效".into());
                }
                match &resource.storage {
                    Storage::JsonFile {
                        location,
                        base_from,
                        fields,
                        prefixes,
                        ..
                    } if resource_location(location)
                        && base_from.as_ref().is_none_or(|base| {
                            resource_location(&base.location) && identifier(&base.field)
                        })
                        && names(fields, 32)
                        && fields.iter().all(|field| json_field(field))
                        && prefixes.len() <= 16
                        && prefixes.iter().all(|prefix| json_prefix(prefix))
                        && prefixes.iter().collect::<HashSet<_>>().len() == prefixes.len()
                        && fields.iter().all(|field| {
                            !prefixes.iter().any(|prefix| field.starts_with(prefix))
                        }) => {}
                    Storage::Sqlite {
                        location,
                        variants,
                        table,
                        key_column,
                        value_column,
                        keys,
                    } if resource_location(location)
                        && variants.len() <= 8
                        && variants.iter().all(resource_location)
                        && [table, key_column, value_column]
                            .iter()
                            .all(|value| identifier(value))
                        && names(keys, 32) => {}
                    Storage::Keyring { target, username }
                        if text(target, 256) && target.contains(':') && text(username, 128) => {}
                    _ => return Err("本机凭证写入范围无效".into()),
                }
            }
        }
        Ok(())
    }

    /// 对外摘要（管理面展示用；不含路径/资源细节）。
    ///
    /// 待接线：桌面宿主接通真实切换链路后由管理面展示调用；网关侧仅做声明
    /// 校验，故此处显式放行未使用告警。
    #[allow(dead_code)]
    pub fn summary(&self) -> Value {
        json!({ "version": self.version, "clients": self.clients.iter().map(|client| json!({
            "id": client.id, "label": client.label, "platform": client.platform,
        })).collect::<Vec<_>>() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 3.6.1 正向：switch_only + Authenticode 客户端应通过；`proxy_launch`
    /// 与 switch_only 并存必须拒绝（「仅切换凭证」文案）。
    #[test]
    fn validates_switch_only_authenticode_client_and_rejects_conflicts() {
        let valid: Declaration = serde_json::from_value(json!({
            "version": 1,
            "clients": [{
                "id": "cli",
                "label": "Antigravity CLI (agy)",
                "platform": "windows",
                "switch_only": true,
                "executables": ["agy.exe"],
                "locations": [{"root": "local_app_data", "path": "agy/bin/agy.exe"}],
                "identity": {"kind": "authenticode", "signers": ["Google LLC"]},
                "resources": [{"id": "oauth", "label": "Antigravity 登录凭证", "storage": {"kind": "keyring", "target": "gemini:antigravity", "username": "antigravity"}}]
            }]
        }))
        .expect("valid cli declaration");
        valid.validate().expect("cli declaration should validate");

        let conflict: Declaration = serde_json::from_value(json!({
            "version": 1,
            "clients": [{
                "id": "cli",
                "label": "Antigravity CLI (agy)",
                "platform": "windows",
                "switch_only": true,
                "executables": ["agy.exe"],
                "locations": [{"root": "local_app_data", "path": "agy/bin/agy.exe"}],
                "identity": {"kind": "authenticode", "signers": ["Google LLC"]},
                "proxy_launch": {"kind": "chromium_env"},
                "resources": [{"id": "oauth", "label": "Antigravity 登录凭证", "storage": {"kind": "keyring", "target": "gemini:antigravity", "username": "antigravity"}}]
            }]
        }))
        .expect("conflict cli declaration");
        assert!(conflict.validate().unwrap_err().contains("仅切换凭证"));
    }

    /// Authenticode 签名者上限 8：9 条必须拒绝。
    #[test]
    fn authenticode_signers_capped_at_eight() {
        let signers: Vec<String> = (0..9).map(|i| format!("Signer {i}")).collect();
        let declaration: Declaration = serde_json::from_value(json!({
            "version": 1,
            "clients": [{
                "id": "cli",
                "label": "CLI",
                "platform": "windows",
                "executables": ["cli.exe"],
                "locations": [{"root": "local_app_data", "path": "cli/bin/cli.exe"}],
                "identity": {"kind": "authenticode", "signers": signers},
                "resources": [{"id": "oauth", "label": "凭证", "storage": {"kind": "keyring", "target": "x:y", "username": "u"}}]
            }]
        }))
        .expect("declaration parses");
        assert!(declaration.validate().is_err());
    }
}
