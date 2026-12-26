// Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//
//! 工具服务的「本机接入」：把 Skill 包 / MCP 配置写进本机客户端。
//!
//! ── 落点复用现有客户端路径表 ────────────────────────────────
//! AIGX 已有四个客户端目标（`config_files::Target`：claude-code / codex /
//! claude-desktop / dsh）与 JSON / TOML / YAML 的无损渲染器
//! （`config_files::{parse, render}`）。本模块不另维护一份客户端清单：
//!   · Skill：写到客户端配置目录下的 `skills/<package>/…`，包含 SKILL.md、
//!     skill.json、运行时脚本与 `.agent2api.json`（API Key）；目录里有
//!     `skill.json` 且 `name` 匹配才视为「我们装的」，卸载不会删别人的目录；
//!   · MCP：改写客户端配置文件里本服务那一项（JSON / TOML / YAML 由既有
//!     渲染器处理，注释与其余设置原样保留），HTTP 形态填 url + Authorization，
//!     视觉分析还可以用本地桥接（stdio）形态以支持本地图片路径。
//!
//! ── 与上游的两个差异 ────────────────────────────────────────
//! 1. 上游走 `agents::resources` 的预览+确认令牌；AIGX 已移除「客户端接入」
//!    管理面（原整条配置记录的预览令牌），此处直接改写单个
//!    `mcpServers.<name>` 键（原子写 + 渲染后回读校验由 edit::render 保证）；
//! 2. DSH 的凭据文件（`.credentials.yaml`）不参与：MCP 条目把 Authorization
//!    内联在 headers 里，Skill 用包内配置文件，两者都不需要 DSH 凭据引用。

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::config_files as edit;
use super::config_files::Target;

#[derive(Clone, Debug)]
pub struct InstallOutcome {
    pub client_id: String,
    pub label: String,
    pub ok: bool,
    pub path: String,
    pub error: Option<String>,
}

impl InstallOutcome {
    fn ok(client_id: &str, label: &str, path: impl Into<String>) -> Self {
        Self {
            client_id: client_id.into(),
            label: label.into(),
            ok: true,
            path: path.into(),
            error: None,
        }
    }
    fn failed(client_id: &str, label: &str, error: impl Into<String>) -> Self {
        Self {
            client_id: client_id.into(),
            label: label.into(),
            ok: false,
            path: String::new(),
            error: Some(error.into()),
        }
    }
    pub fn to_json(&self) -> Value {
        json!({
            "clientId": self.client_id,
            "label": self.label,
            "ok": self.ok,
            "path": self.path,
            "error": self.error,
        })
    }
}

fn skill_dir(root: &Path, pkg: &str) -> PathBuf {
    root.join(pkg)
}

/// Skill 落点：优先已存在的根目录，否则用首个默认根目录。
fn skill_target(def: Target, pkg: &str) -> PathBuf {
    let roots = def.skill_roots();
    let Some(first) = roots.first() else {
        return PathBuf::new();
    };
    roots
        .iter()
        .map(|root| skill_dir(root, pkg))
        .find(|path| path.exists())
        .unwrap_or_else(|| skill_dir(first, pkg))
}

fn marker_is_ours_for(target: &Path, service: &str, pkg: &str) -> bool {
    if super::custom_skill::is_custom_skill_id(service) {
        let Ok(bytes) = std::fs::read(target.join(super::custom_skill::MANAGED_MARKER_FILE)) else {
            return false;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            return false;
        };
        return value.get("managed_by").and_then(Value::as_str) == Some("agent2api")
            && value.get("slug").and_then(Value::as_str) == Some(pkg);
    }
    let Ok(bytes) = std::fs::read(target.join("skill.json")) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    value.get("name").and_then(Value::as_str) == Some(pkg)
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("创建目录 {} 失败：{error}", parent.display()))?;
    }
    let temp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    std::fs::write(&temp, content)
        .map_err(|error| format!("写入 {} 失败：{error}", temp.display()))?;
    std::fs::rename(&temp, path).map_err(|error| {
        let _ = std::fs::remove_file(&temp);
        format!("落盘 {} 失败：{error}", path.display())
    })
}

/* ─── Skill 目标 ───────────────────────────────────────────── */

pub fn skill_targets_for(service: &str, pkg: &str) -> Vec<Value> {
    if pkg.is_empty() {
        return Vec::new();
    }
    let mut rows = Vec::new();
    for def in Target::ALL {
        if def.skill_roots().is_empty() {
            continue;
        }
        let roots = def.skill_roots();
        let existing = roots
            .iter()
            .map(|root| skill_dir(root, pkg))
            .find(|path| path.exists());
        let target = existing.clone().unwrap_or_else(|| skill_target(def, pkg));
        let installed = existing
            .as_ref()
            .is_some_and(|path| marker_is_ours_for(path, service, pkg));
        let config_exists = def.config_path().exists();
        rows.push(json!({
            "key": def.id(),
            "label": def.label(),
            "path": target.display().to_string(),
            "detected": config_exists,
            "installed": installed,
            "supported": true,
        }));
    }
    rows
}

pub fn install_skill(
    services: &super::ToolServices,
    service: &str,
    variant: &str,
    base_url: &str,
    api_key: &str,
    client_ids: &[String],
) -> Vec<InstallOutcome> {
    let is_custom = super::custom_skill::is_custom_skill_id(service);
    let pkg = super::package_name_owned(services, service);
    let contents: Vec<(String, Vec<u8>)> = if is_custom {
        let Some(record) = super::custom_skill::find(services, service) else {
            return client_ids
                .iter()
                .map(|id| InstallOutcome::failed(id, id, "未找到该自定义 Skill"))
                .collect();
        };
        let mut files = match super::custom_skill::read_package_files(&record.slug) {
            Ok(files) => files,
            Err(error) => {
                return client_ids
                    .iter()
                    .map(|id| {
                        let label = Target::parse(id)
                            .map(|def| def.label())
                            .unwrap_or(id.as_str());
                        InstallOutcome::failed(id, label, error.clone())
                    })
                    .collect();
            }
        };
        let marker = json!({
            "managed_by": "agent2api",
            "service_id": record.id,
            "slug": record.slug,
            "version": record.version,
        });
        files.push((
            super::custom_skill::MANAGED_MARKER_FILE.into(),
            format!(
                "{}\n",
                serde_json::to_string_pretty(&marker).unwrap_or_default()
            )
            .into_bytes(),
        ));
        files
    } else if service == super::PLUGIN_BUILDER_SERVICE_ID {
        super::build_plugin_builder_skill_files()
            .into_iter()
            .map(|file| (file.path.to_string(), file.content.into_bytes()))
            .collect()
    } else if service == super::WEB_SEARCH_SERVICE_ID {
        let files = super::build_skill_files(base_url, variant);
        let mut items: Vec<(String, Vec<u8>)> = files
            .into_iter()
            .map(|file| (file.path.to_string(), file.content.into_bytes()))
            .collect();
        items.push((
            ".agent2api.json".into(),
            format!(
                "{}\n",
                serde_json::to_string_pretty(&json!({ "api_key": api_key })).unwrap_or_default()
            )
            .into_bytes(),
        ));
        items
    } else {
        return client_ids
            .iter()
            .map(|id| InstallOutcome::failed(id, id, "该服务没有 Skill 安装包"))
            .collect();
    };

    install_skill_files(service, &pkg, &contents, is_custom, client_ids)
}

fn install_skill_files(
    service: &str,
    pkg: &str,
    contents: &[(String, Vec<u8>)],
    is_custom: bool,
    client_ids: &[String],
) -> Vec<InstallOutcome> {
    let mut outcomes = Vec::new();
    let mut written_paths = std::collections::HashSet::new();
    for client_id in client_ids {
        let Some(def) = Target::parse(client_id) else {
            outcomes.push(InstallOutcome::failed(client_id, client_id, "未知客户端"));
            continue;
        };
        if def.skill_roots().is_empty() {
            outcomes.push(InstallOutcome::failed(
                client_id,
                def.label(),
                "该客户端不支持 Skill 目录写入",
            ));
            continue;
        }
        let target = skill_target(def, pkg);
        if written_paths.contains(&target) {
            outcomes.push(InstallOutcome::ok(
                client_id,
                def.label(),
                target.display().to_string(),
            ));
            continue;
        }
        let clean_managed =
            is_custom && target.exists() && marker_is_ours_for(&target, service, pkg);
        match write_skill_pack(&target, contents, clean_managed) {
            Ok(()) => {
                written_paths.insert(target.clone());
                outcomes.push(InstallOutcome::ok(
                    client_id,
                    def.label(),
                    target.display().to_string(),
                ));
            }
            Err(error) => outcomes.push(InstallOutcome::failed(client_id, def.label(), error)),
        }
    }
    outcomes
}

fn write_skill_pack(
    target: &Path,
    files: &[(String, Vec<u8>)],
    clean_managed: bool,
) -> Result<(), String> {
    if target.exists() && !target.is_dir() {
        return Err(format!("{} 已存在且不是目录", target.display()));
    }
    if std::fs::symlink_metadata(target).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err("Skill 目录是链接，拒绝写入".into());
    }
    if clean_managed && target.exists() {
        std::fs::remove_dir_all(target)
            .map_err(|error| format!("清理旧版 Skill 目录失败：{error}"))?;
    }
    std::fs::create_dir_all(target).map_err(|error| format!("创建 Skill 目录失败：{error}"))?;
    for (relative, content) in files {
        let rel = Path::new(relative);
        if rel
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err(format!("Skill 文件相对路径不安全：{relative}"));
        }
        let path = target.join(rel);
        let text = std::str::from_utf8(content);
        match text {
            Ok(text) => atomic_write(&path, text)?,
            Err(_) => {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|error| format!("创建子目录失败：{error}"))?;
                }
                std::fs::write(&path, content)
                    .map_err(|error| format!("写入 {} 失败：{error}", path.display()))?;
            }
        }
    }
    Ok(())
}

pub fn uninstall_skill_by_package(
    service: &str,
    pkg: &str,
    client_ids: &[String],
) -> Vec<InstallOutcome> {
    let mut outcomes = Vec::new();
    let mut removed_paths = std::collections::HashSet::new();
    for client_id in client_ids {
        let Some(def) = Target::parse(client_id) else {
            outcomes.push(InstallOutcome::failed(client_id, client_id, "未知客户端"));
            continue;
        };
        let mut removed = Vec::new();
        let mut had_failure = false;
        for root in def.skill_roots() {
            let target = skill_dir(&root, pkg);
            if removed_paths.contains(&target) {
                removed.push(target.display().to_string());
                continue;
            }
            if !target.exists() || !marker_is_ours_for(&target, service, pkg) {
                continue;
            }
            if std::fs::symlink_metadata(&target).is_ok_and(|meta| meta.file_type().is_symlink()) {
                outcomes.push(InstallOutcome::failed(
                    client_id,
                    def.label(),
                    "Skill 目录是链接，拒绝删除",
                ));
                had_failure = true;
                continue;
            }
            match std::fs::remove_dir_all(&target) {
                Ok(()) => {
                    removed_paths.insert(target.clone());
                    removed.push(target.display().to_string());
                }
                Err(error) => {
                    outcomes.push(InstallOutcome::failed(
                        client_id,
                        def.label(),
                        format!("删除失败：{error}"),
                    ));
                    had_failure = true;
                }
            }
        }
        if !removed.is_empty() {
            outcomes.push(InstallOutcome::ok(
                client_id,
                def.label(),
                removed.join(", "),
            ));
        } else if !had_failure {
            outcomes.push(InstallOutcome::failed(client_id, def.label(), "未安装"));
        }
    }
    outcomes
}

/* ─── MCP 目标 ─────────────────────────────────────────────── */

fn server_name(service: &str) -> &'static str {
    super::package_name(service)
}

/// 读取客户端 MCP 配置（目标不支持写入时返回错误）。
fn mcp_snapshot(def: Target) -> Result<(String, Value, PathBuf), String> {
    let path = def
        .mcp_path()
        .ok_or_else(|| "该客户端暂不支持 MCP 配置写入".to_string())?;
    let original = read_mcp_config(&path)?;
    let value = edit::parse(def.format(), &original)?;
    Ok((original, value, path))
}

fn read_mcp_config(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(_) => Err("无法读取客户端配置".to_string()),
    }
}

fn container<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

fn container_mut<'a>(value: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
    let mut current = value;
    for key in path {
        current = current.get_mut(*key)?;
    }
    Some(current)
}

/// 逐级创建容器对象并返回最内层，例如 `["mcp", "servers"]`。
fn ensure_container<'a>(
    value: &'a mut Value,
    path: &[&str],
) -> Result<&'a mut serde_json::Map<String, Value>, String> {
    if path.is_empty() {
        return value
            .as_object_mut()
            .ok_or_else(|| "客户端配置里的 MCP 根节点不是对象".to_string());
    }
    let map = value
        .as_object_mut()
        .ok_or_else(|| "客户端配置根节点不是对象".to_string())?;
    let entry = map.entry(path[0].to_string()).or_insert_with(|| json!({}));
    ensure_container(entry, &path[1..])
}

fn installed_server(def: Target, name: &str) -> Result<bool, String> {
    let (_, value, _) = mcp_snapshot(def)?;
    match container(&value, def.mcp_container()) {
        Some(servers) => servers
            .as_object()
            .map(|servers| servers.contains_key(name))
            .ok_or_else(|| "客户端 MCP 配置必须是对象".to_string()),
        None => Ok(false),
    }
}

pub fn mcp_targets(service: &str) -> Vec<Value> {
    mcp_targets_for(&server_name(service), None)
}

pub fn mcp_targets_for(
    name: &str,
    custom_transport: Option<super::custom_mcp::CustomMcpTransport>,
) -> Vec<Value> {
    if name.is_empty() {
        return Vec::new();
    }
    let mut rows = Vec::new();
    for def in Target::ALL {
        let custom_note = custom_transport
            .and_then(|transport| super::custom_mcp::client_support_note_for(name, transport, def));
        let Some(path) = def.mcp_path() else {
            rows.push(json!({
                "key": def.id(),
                "label": def.label(),
                "path": def.config_path().display().to_string(),
                "detected": def.config_path().exists(),
                "installed": false,
                "supported": false,
                "note": custom_note.unwrap_or_else(|| "该客户端暂不支持 MCP 配置写入".into()),
            }));
            continue;
        };
        if let Some(note) = custom_note {
            rows.push(json!({
                "key": def.id(),
                "label": def.label(),
                "path": path.display().to_string(),
                "detected": def.config_path().exists(),
                "installed": false,
                "supported": false,
                "note": note,
            }));
            continue;
        }
        let installed = installed_server(def, name);
        rows.push(json!({
            "key": def.id(),
            "label": def.label(),
            "path": path.display().to_string(),
            "detected": def.config_path().exists(),
            "installed": installed.as_ref().copied().unwrap_or(false),
            "supported": installed.is_ok(),
            "probe_failed": installed.is_err(),
            "note": match def {
                Target::Codex => Some("写入 [mcp_servers.<name>]；Codex 需重启后生效。".to_string()),
                Target::ClaudeCode => Some("写入用户级 ~/.claude.json 的 mcpServers；项目级 .mcp.json 不受影响。".to_string()),
                Target::GeminiCli => Some("写入 settings.json 的 mcpServers；HTTP 服务使用 httpUrl 字段。".to_string()),
                Target::Zcode => Some("写入 CLI 配置的 mcp.servers；不改模型提供商配置。".to_string()),
                Target::Dsh => custom_transport.map(|_| "写入 DSH settings 的 mcpServers，需重启 DSH 生效。".to_string()),
                _ => None,
            },
        }));
    }
    rows
}

/// 视觉本地桥接脚本的落点（写一次、安装时复用）。
fn ensure_bridge_script() -> Result<PathBuf, String> {
    let dir = crate::crypto::secret::data_dir().join("tools");
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建工具目录失败：{error}"))?;
    let path = dir.join("vision-bridge.js");
    let current = std::fs::read(&path).ok();
    if current.as_deref() != Some(super::VISION_BRIDGE_SCRIPT.as_bytes()) {
        atomic_write(&path, super::VISION_BRIDGE_SCRIPT)?;
    }
    Ok(path)
}

fn timeout_entry(def: Target, timeout: u64) -> Value {
    if timeout == 0 {
        return Value::Null;
    }
    let millis = timeout.saturating_mul(1000);
    match def {
        Target::ClaudeCode => json!({ "timeout": millis }),
        Target::Codex => json!({ "tool_timeout_sec": timeout }),
        Target::Zcode => json!({ "timeoutMs": millis }),
        Target::Dsh => json!({ "toolCallTimeoutMs": millis }),
        _ => Value::Null,
    }
}

fn merge_entry(mut entry: Value, extra: Value) -> Value {
    if let (Some(object), Some(extra)) = (entry.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            object.insert(key.clone(), value.clone());
        }
    }
    entry
}

fn mcp_entry(def: Target, url: &str, api_key: &str, bridge: Option<&Path>, timeout: u64) -> Value {
    let authorization = format!("Bearer {api_key}");
    let extra = timeout_entry(def, timeout);
    let base = match bridge {
        Some(path) => {
            let bridge_path = path.display().to_string();
            let mut env = json!({
                "AGENT2API_VISION_ENDPOINT": url,
                "AGENT2API_VISION_KEY": api_key,
            });
            if timeout > 0 {
                env["AGENT2API_VISION_TIMEOUT_MS"] = json!(timeout.saturating_mul(1000) + 60_000);
            }
            json!({ "command": "node", "args": [bridge_path], "env": env })
        }
        None => match def {
            Target::Codex => json!({
                "url": url,
                "http_headers": { "Authorization": authorization },
            }),
            Target::GeminiCli => json!({
                "httpUrl": url,
                "headers": { "Authorization": authorization },
            }),
            _ => json!({
                "type": "http",
                "url": url,
                "headers": { "Authorization": authorization },
            }),
        },
    };
    merge_entry(base, extra)
}

fn write_mcp_entry(def: Target, name: &str, config: Value) -> Result<String, String> {
    let (original, mut value, path) = mcp_snapshot(def)?;
    let servers = ensure_container(&mut value, def.mcp_container())?;
    servers.insert(name.to_string(), config);
    let rendered = edit::render(def.format(), &original, &value)?;
    atomic_write(&path, &rendered)?;
    Ok(path.display().to_string())
}

fn remove_mcp_entry(def: Target, name: &str) -> Result<bool, String> {
    let (original, mut value, path) = mcp_snapshot(def)?;
    let Some(servers) =
        container_mut(&mut value, def.mcp_container()).and_then(Value::as_object_mut)
    else {
        return Ok(false);
    };
    if servers.remove(name).is_none() {
        return Ok(false);
    }
    let rendered = edit::render(def.format(), &original, &value)?;
    atomic_write(&path, &rendered)?;
    Ok(true)
}

pub fn install_custom_mcp_spec(
    spec: &super::custom_mcp::CustomMcpInstallSpec,
    client_ids: &[String],
) -> Vec<InstallOutcome> {
    let mut outcomes = Vec::new();
    for client_id in client_ids {
        let Some(def) = Target::parse(client_id) else {
            outcomes.push(InstallOutcome::failed(client_id, client_id, "未知客户端"));
            continue;
        };
        if def.mcp_path().is_none() {
            outcomes.push(InstallOutcome::failed(
                client_id,
                def.label(),
                "该客户端不支持 MCP 配置写入",
            ));
            continue;
        }
        let config = match super::custom_mcp::build_client_entry_from_spec(spec, def) {
            Ok(config) => config,
            Err(error) => {
                outcomes.push(InstallOutcome::failed(client_id, def.label(), error));
                continue;
            }
        };
        match write_mcp_entry(def, &spec.server_name, config) {
            Ok(path) => outcomes.push(InstallOutcome::ok(client_id, def.label(), path)),
            Err(error) => outcomes.push(InstallOutcome::failed(client_id, def.label(), error)),
        }
    }
    outcomes
}

pub fn install_mcp(
    services: &super::ToolServices,
    service: &str,
    mode: &str,
    base_url: &str,
    api_key: &str,
    client_ids: &[String],
    image_options: Option<&super::image_bridge::ImageBridgeOptions>,
) -> Vec<InstallOutcome> {
    if let Some(custom) = super::custom_mcp::find(services, service) {
        let spec = match super::custom_mcp::install_spec(&custom) {
            Ok(spec) => spec,
            Err(error) => {
                return client_ids
                    .iter()
                    .map(|client_id| {
                        let label = Target::parse(client_id)
                            .map(|def| def.label())
                            .unwrap_or(client_id.as_str());
                        InstallOutcome::failed(client_id, label, error.clone())
                    })
                    .collect();
            }
        };
        return install_custom_mcp_spec(&spec, client_ids);
    }
    let name = server_name(service);
    let url = format!(
        "{}{}",
        base_url.trim_end_matches('/'),
        super::endpoint(service, "mcp")
    );
    let timeout = if service == super::IMAGE_GENERATION_SERVICE_ID {
        120
    } else {
        super::timeout_seconds(services, service)
    };
    let image_bridge = if service == super::IMAGE_GENERATION_SERVICE_ID && mode == "bridge" {
        let options = image_options.ok_or_else(|| "请选择图片输出目录".to_string());
        match options.and_then(super::image_bridge::prepare) {
            Ok(prepared) => Some(prepared),
            Err(error) => {
                return client_ids
                    .iter()
                    .map(|id| {
                        let label = Target::parse(id)
                            .map(|def| def.label())
                            .unwrap_or(id.as_str());
                        InstallOutcome::failed(id, label, error.clone())
                    })
                    .collect();
            }
        }
    } else {
        None
    };
    let bridge = if service == super::VISION_SERVICE_ID && mode == "bridge" {
        match ensure_bridge_script() {
            Ok(path) => Some(path),
            Err(error) => {
                return client_ids
                    .iter()
                    .map(|client_id| {
                        let label = Target::parse(client_id)
                            .map(|def| def.label())
                            .unwrap_or(client_id.as_str());
                        InstallOutcome::failed(client_id, label, error.clone())
                    })
                    .collect();
            }
        }
    } else {
        None
    };

    let mut outcomes = Vec::new();
    for client_id in client_ids {
        let Some(def) = Target::parse(client_id) else {
            outcomes.push(InstallOutcome::failed(client_id, client_id, "未知客户端"));
            continue;
        };
        let config = if let Some(image_bridge) = &image_bridge {
            merge_entry(
                super::image_bridge::entry(def, &url, api_key, image_bridge),
                timeout_entry(def, timeout),
            )
        } else {
            mcp_entry(def, &url, api_key, bridge.as_deref(), timeout)
        };
        match write_mcp_entry(def, name, config) {
            Ok(path) => outcomes.push(InstallOutcome::ok(client_id, def.label(), path)),
            Err(error) => outcomes.push(InstallOutcome::failed(client_id, def.label(), error)),
        }
    }
    outcomes
}

pub fn uninstall_mcp_by_name(name: &str, client_ids: &[String]) -> Vec<InstallOutcome> {
    let mut outcomes = Vec::new();
    for client_id in client_ids {
        let Some(def) = Target::parse(client_id) else {
            outcomes.push(InstallOutcome::failed(client_id, client_id, "未知客户端"));
            continue;
        };
        match remove_mcp_entry(def, name) {
            Ok(true) => outcomes.push(InstallOutcome::ok(
                client_id,
                def.label(),
                def.mcp_path()
                    .map(|path| path.display().to_string())
                    .unwrap_or_default(),
            )),
            Ok(false) => outcomes.push(InstallOutcome::failed(client_id, def.label(), "未配置")),
            Err(error) => outcomes.push(InstallOutcome::failed(client_id, def.label(), error)),
        }
    }
    outcomes
}

/// 删除自定义 MCP / Skill 时用于一次性从所有已接入客户端移除。
pub fn installed_client_ids(targets: &[Value]) -> Vec<String> {
    targets
        .iter()
        .filter(|item| item.get("installed").and_then(Value::as_bool) == Some(true))
        .filter_map(|item| item.get("key").and_then(Value::as_str).map(str::to_string))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_config_missing_is_distinct_from_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            read_mcp_config(&dir.path().join("missing.json")).unwrap(),
            ""
        );
        assert!(read_mcp_config(dir.path()).is_err());
    }

    #[test]
    fn package_names_are_stable() {
        assert_eq!(super::super::package_name("web-search"), "web-search");
        assert_eq!(super::super::package_name("vision"), "vision");
    }

    #[test]
    fn mcp_root_keys_by_client() {
        assert_eq!(Target::Codex.mcp_container().to_vec(), vec!["mcp_servers"]);
        assert_eq!(
            Target::ClaudeDesktop.mcp_container().to_vec(),
            vec!["mcpServers"]
        );
        assert_eq!(
            Target::ClaudeCode.mcp_container().to_vec(),
            vec!["mcpServers"]
        );
        assert_eq!(Target::Dsh.mcp_container().to_vec(), vec!["mcpServers"]);
        assert_eq!(
            Target::Zcode.mcp_container().to_vec(),
            vec!["mcp", "servers"]
        );
        assert_eq!(
            Target::GeminiCli.mcp_container().to_vec(),
            vec!["mcpServers"]
        );
    }

    #[test]
    fn target_ids_and_skill_roots() {
        assert_eq!(Target::ALL.len(), 10);
        assert_eq!(Target::parse("gemini-cli"), Some(Target::GeminiCli));
        assert_eq!(Target::parse("opencode"), Some(Target::OpenCode));
        assert_eq!(Target::parse("cursor-cli"), Some(Target::CursorCli));
        assert_eq!(Target::parse("kimi-code"), Some(Target::KimiCode));
        assert!(Target::ClaudeDesktop.skill_roots().is_empty());
        assert_eq!(Target::Codex.skill_roots().len(), 2);
        assert_eq!(Target::KimiCode.skill_roots().len(), 2);
        assert!(Target::OpenCode.mcp_path().is_none());
    }

    #[test]
    fn mcp_entry_shapes_match_clients() {
        let gemini = mcp_entry(Target::GeminiCli, "http://x/mcp/vision", "sk", None, 60);
        assert_eq!(gemini["httpUrl"], "http://x/mcp/vision");
        assert_eq!(gemini["headers"]["Authorization"], "Bearer sk");
        let zcode = mcp_entry(Target::Zcode, "http://x/mcp/vision", "sk", None, 60);
        assert_eq!(zcode["type"], "http");
        assert_eq!(zcode["timeoutMs"], 60_000);
        let claude = mcp_entry(Target::ClaudeCode, "http://x/mcp/vision", "sk", None, 60);
        assert_eq!(claude["timeout"], 60_000);
    }

    #[test]
    fn nested_container_is_created() {
        let mut value = json!({});
        let servers = ensure_container(&mut value, &["mcp", "servers"]).unwrap();
        servers.insert("vision".into(), json!({"url": "u"}));
        assert_eq!(value["mcp"]["servers"]["vision"]["url"], "u");
    }

    #[test]
    fn bridge_uses_vision_endpoint_env() {
        let entry = mcp_entry(
            Target::ClaudeDesktop,
            "http://127.0.0.1:9527/mcp/vision",
            "sk-test",
            Some(Path::new("/tmp/vision-bridge.js")),
            60,
        );
        assert_eq!(entry["command"], "node");
        assert_eq!(
            entry["env"]["AGENT2API_VISION_ENDPOINT"],
            "http://127.0.0.1:9527/mcp/vision"
        );
        assert_eq!(entry["env"]["AGENT2API_VISION_TIMEOUT_MS"], 120_000);
    }

    #[test]
    fn http_entry_carries_authorization() {
        let entry = mcp_entry(
            Target::Codex,
            "http://127.0.0.1:9527/mcp/web-search",
            "sk-test",
            None,
            30,
        );
        assert_eq!(entry["http_headers"]["Authorization"], "Bearer sk-test");
        assert_eq!(entry["tool_timeout_sec"], 30);
    }
}
