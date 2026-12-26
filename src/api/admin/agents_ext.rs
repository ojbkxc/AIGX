//! `/api/agents*` 客户端接入扩展逻辑（A-02～A-13 对齐 A2A v3.7.4 agent 岛）。
//!
//! 与 `agents.rs` 的关系：本文件承载计算与计划构建（不写路由），HTTP handler
//! 与 `pub fn router()` 全部留在 `agents.rs`（路由闸门 `extract_routes.py` 扫描点）。
//!
//! 硬约束（与 `agents.rs` 一致）：
//!   · release `panic=abort`：本文件零 unwrap/expect/panic/裸索引（测试除外）；
//!   · 请求里的路径参数绝不直接参与写盘：配置路径只取服务端路径表 + 已校验的
//!     绝对路径覆盖表，提示词/Skill/MCP 路径只取 `Target` 路径表与服务端扫描结果；
//!   · 网关 Key 只在服务端按 `gatewayKeyId` 取明文，草稿库不存明文自定义 Key
//!     （经 `crypto::secret` 加密成 `apiKeyEnc`，下发前剥离）。

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use axum::Json;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::agents::{
    backup_dir, binary_on_path, block_reason, diff_values, effective_config_path, ensure_container,
    fingerprint, gateway_base, kv_store, list_backups, load_path_overrides, normalize_profiles,
    profile_key, read_text, remove_gateway_patch_impl, shape_patch, skill_snapshot, writable_of,
    CONFIG_APPLIED_KEY,
};
use super::common::error_response;
use crate::api::openai::AppState;
use crate::crypto::secret::{data_dir, seal_secret, unseal_secret};
use crate::tool_services::config_files::{self, ConfigFormat, Target};

const MAX_PROFILES_STORE: usize = 200;
const MAX_SKILL_MD_BYTES: usize = 1024 * 1024;
const MASK_PLACEHOLDER: &str = "••••";

fn bad_request(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    error_response(&msg.into(), StatusCode::BAD_REQUEST)
}

fn conflict(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    error_response(&msg.into(), StatusCode::CONFLICT)
}

fn not_found(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    error_response(&msg.into(), StatusCode::NOT_FOUND)
}

fn internal(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    error_response(&msg.into(), StatusCode::INTERNAL_SERVER_ERROR)
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub(super) fn content_revision(text: &str, existed: bool) -> String {
    if !existed {
        "absent".to_string()
    } else {
        sha256_hex(text)
    }
}

pub(super) fn profiles_revision(profiles: &[Value]) -> String {
    fingerprint(&[Value::Array(profiles.to_vec()).to_string().as_str()])
}

fn field_str<'a>(obj: &'a Map<String, Value>, key: &str) -> &'a str {
    obj.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

fn string_at(value: &Value, pointer: &str) -> String {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 用户提示词文件（用户级全局规则）路径：只来自服务端固定路径表。
pub(super) fn prompt_path(target: Target) -> Option<PathBuf> {
    let parent = |path: PathBuf| path.parent().map(Path::to_path_buf);
    match target {
        Target::ClaudeCode => {
            parent(config_files::claude_settings_path()).map(|dir| dir.join("CLAUDE.md"))
        }
        Target::Codex => parent(config_files::codex_config_path()).map(|dir| dir.join("AGENTS.md")),
        Target::GeminiCli => {
            parent(config_files::gemini_settings_path()).map(|dir| dir.join("GEMINI.md"))
        }
        Target::OpenCode => {
            parent(config_files::opencode_config_path()).map(|dir| dir.join("AGENTS.md"))
        }
        Target::Zcode => {
            parent(config_files::zcode_provider_config_path()).map(|dir| dir.join("AGENTS.md"))
        }
        _ => None,
    }
}

pub(super) fn codex_context_info(value: &Value) -> Value {
    let context = value.get("model_context_window").and_then(Value::as_u64);
    let compact = value
        .get("model_auto_compact_token_limit")
        .and_then(Value::as_u64);
    json!({
        "profile": "",
        "modelContextWindow": context,
        "modelAutoCompactTokenLimit": compact,
        "hasContextWindow": context.is_some(),
        "hasAutoCompactTokenLimit": compact.is_some(),
        "hasOverride": context.is_some() || compact.is_some(),
    })
}

pub(super) fn gateway_keys_value(state: &AppState) -> Value {
    let keys: Vec<Value> = state
        .api_key_store
        .list()
        .into_iter()
        .filter(crate::tool_services::is_usable_key)
        .map(|entry| {
            json!({
                "id": entry.id,
                "name": entry.name,
                "masked": crate::tool_services::mask_key(&entry.key),
                "allowedModels": entry.allowed_models.unwrap_or_default(),
            })
        })
        .collect();
    Value::Array(keys)
}

pub(super) fn catalog_value(state: &AppState, gateway_key_id: &str) -> Value {
    let whitelist: Option<Vec<String>> = if gateway_key_id.trim().is_empty() {
        None
    } else {
        state
            .api_key_store
            .list()
            .into_iter()
            .find(|entry| entry.id == gateway_key_id.trim())
            .and_then(|entry| entry.allowed_models)
            .filter(|list| !list.is_empty())
    };
    let view = super::model_manage::current_view(state);
    let rows: Vec<Value> = view
        .models
        .iter()
        .filter(|model| model.enabled)
        .filter(|model| match &whitelist {
            Some(list) => list.iter().any(|w| w.trim().eq_ignore_ascii_case(&model.id)),
            None => true,
        })
        .map(|model| {
            let supports_images = model
                .capability_flags
                .get("supportsImages")
                .and_then(Value::as_bool)
                .or_else(|| Some(model.capabilities.iter().any(|c| c.eq_ignore_ascii_case("image"))));
            json!({
                "id": model.id,
                "name": model.id,
                "provider": model.provider,
                "providerLabel": model.provider_label,
                "contextWindow": model.context_length,
                "contextLength": model.context_length,
                "maxOutputTokens": model.max_output_tokens,
                "capabilities": model.capabilities,
                "supportsImages": supports_images,
                "supportsTools": model.capability_flags.get("supportsTools").and_then(Value::as_bool),
                "supportsReasoning": !model.reasoning_levels.is_empty(),
                "reasoningLevels": model.reasoning_levels,
            })
        })
        .collect();
    Value::Array(rows)
}

fn default_claude_models() -> Value {
    json!({ "opus": "", "sonnet": "", "haiku": "", "subagent": "" })
}

/// 下发给前端的方案对象：剥离密文信封与明文 apiKey，只回 hasApiKey / apiKeyHint。
pub(super) fn public_profile(input: &Value) -> Value {
    let mut out = input.as_object().cloned().unwrap_or_default();
    let has_key = out
        .get("apiKeyEnc")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
        || out
            .get("hasApiKey")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    out.remove("apiKey");
    out.remove("apiKeyEnc");
    out.insert("hasApiKey".into(), json!(has_key));
    Value::Object(out)
}

pub(super) fn public_profiles(list: &[Value]) -> Vec<Value> {
    list.iter().map(public_profile).collect()
}

/// 把草稿里的明文 `apiKey` 加密成 `apiKeyEnc` 后落库；未提供新 Key 时保留旧密文。
pub(super) fn sanitize_profile_for_storage(
    input: &Value,
    existing_list: &[Value],
) -> Result<Value, String> {
    let mut obj = input
        .as_object()
        .cloned()
        .ok_or_else(|| "方案必须是 JSON 对象".to_string())?;
    let id = field_str(&obj, "id").to_string();
    let plain_key = field_str(&obj, "apiKey").to_string();
    let clear_key = obj
        .get("clearApiKey")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if clear_key || obj.get("hasApiKey").and_then(Value::as_bool) == Some(false) {
        obj.remove("apiKeyEnc");
        obj.remove("apiKeyHint");
    } else if !plain_key.is_empty() {
        if plain_key.starts_with("enc1:") {
            return Err("apiKey 字段请传明文密钥或使用 gatewayKeyId 选择网关 Key".into());
        }
        let sealed = seal_secret(&plain_key, &data_dir())
            .map_err(|e| format!("加密自定义 Key 失败：{e}"))?;
        obj.insert("apiKeyEnc".into(), json!(sealed));
        obj.insert(
            "apiKeyHint".into(),
            json!(crate::tool_services::key_hint(&plain_key)),
        );
    } else {
        let previous = existing_list.iter().find(|item| {
            item.get("id").and_then(Value::as_str) == Some(id.as_str()) && !id.is_empty()
        });
        if let Some(prev) = previous {
            if let Some(enc) = prev.get("apiKeyEnc") {
                obj.insert("apiKeyEnc".into(), enc.clone());
            }
            if let Some(hint) = prev.get("apiKeyHint") {
                obj.insert("apiKeyHint".into(), hint.clone());
            }
        }
    }
    obj.remove("apiKey");
    obj.remove("clearApiKey");
    Ok(Value::Object(obj))
}

fn normalize_profile_defaults(profile: &Value, fallback_name: &str) -> Value {
    let mut obj = profile.as_object().cloned().unwrap_or_default();
    if field_str(&obj, "name").is_empty() {
        obj.insert("name".into(), json!(fallback_name));
    }
    if field_str(&obj, "kind").is_empty() {
        obj.insert("kind".into(), json!("gateway"));
    }
    obj.entry("protocol".to_string()).or_insert(json!(""));
    obj.entry("baseUrl".to_string()).or_insert(json!(""));
    obj.entry("model".to_string()).or_insert(json!(""));
    obj.entry("provider".to_string()).or_insert(json!(""));
    obj.entry("effort".to_string()).or_insert(json!(""));
    obj.entry("note".to_string()).or_insert(json!(""));
    obj.entry("models".to_string()).or_insert_with(|| json!([]));
    obj.entry("claudeModels".to_string())
        .or_insert_with(default_claude_models);
    obj.entry("authMode".to_string())
        .or_insert(json!("api_key"));
    obj.entry("gatewayKeyId".to_string()).or_insert(json!(""));
    obj.entry("enabled".to_string()).or_insert(json!(true));
    Value::Object(obj)
}

/// 从当前磁盘配置与草稿数组构造 `configurations`（含 live 当前生效项）。
pub(super) fn build_configurations(
    target: Target,
    protocols: &[&str],
    parsed_value: &Value,
    parse_ok: bool,
    existed: bool,
    saved: &[Value],
    gateway: &str,
) -> (Vec<Value>, Option<String>, bool) {
    let mut rows = Vec::new();
    let mut active_id: Option<String> = None;
    let model_from_root = if parse_ok {
        string_at(parsed_value, "/model")
    } else {
        String::new()
    };
    let model = if model_from_root.is_empty() && parse_ok {
        string_at(parsed_value, "/env/ANTHROPIC_MODEL")
    } else {
        model_from_root
    };
    let detected_base = if parse_ok {
        super::agents::detected_upstream(target, gateway, parsed_value, existed)
    } else {
        json!({})
    };
    let live_base = detected_base
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let via_gateway = detected_base
        .get("matchesGateway")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if parse_ok && (!live_base.is_empty() || !model.is_empty()) {
        rows.push(json!({
            "id": "live",
            "liveId": "live",
            "name": if via_gateway { "当前生效：本网关接入" } else { "当前生效配置" },
            "kind": if via_gateway { "gateway" } else { "custom" },
            "protocol": protocols.first().copied().unwrap_or(""),
            "baseUrl": live_base,
            "model": model,
            "provider": target.id(),
            "effort": "",
            "enabled": true,
            "default": true,
            "note": "",
            "models": [],
            "claudeModels": default_claude_models(),
            "authMode": "api_key",
            "apiKey": "",
            "gatewayKeyId": "",
            "hasApiKey": false,
            "editable": false,
            "deletable": false,
            "inFile": true,
            "status": "active",
        }));
    }

    let mut drafts = Vec::new();
    for raw in saved {
        let pub_prof = normalize_profile_defaults(&public_profile(raw), target.label());
        let enabled = pub_prof
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let base = pub_prof
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim_end_matches('/')
            .to_string();
        let p_model = pub_prof
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let matches_live = !base.is_empty()
            && !live_base.is_empty()
            && base == live_base.trim_end_matches('/')
            && (p_model.is_empty() || model.is_empty() || p_model == model);
        let status = if !enabled {
            "disabled"
        } else if matches_live {
            "active"
        } else {
            "enabled"
        };
        if matches_live && enabled && active_id.is_none() {
            if let Some(id) = pub_prof.get("id").and_then(Value::as_str) {
                active_id = Some(id.to_string());
            }
        }
        let mut item = pub_prof.as_object().cloned().unwrap_or_default();
        item.insert("status".into(), json!(status));
        item.insert("inFile".into(), json!(matches_live));
        item.insert(
            "liveId".into(),
            if matches_live {
                Value::String("live".into())
            } else {
                Value::Null
            },
        );
        drafts.push(Value::Object(item));
    }
    rows.extend(drafts);
    (rows, active_id, via_gateway)
}

/// 生成快照扩展字段（`client_snapshot` 在基础字段后合并）。
#[allow(clippy::too_many_arguments)]
pub(super) fn client_extra_fields(
    config: &crate::config::AppConfig,
    target: Target,
    protocols: &[&str],
    text: &str,
    existed: bool,
    parse_ok: bool,
    parsed_value: &Value,
    saved: &[Value],
    overrides: &Map<String, Value>,
    binaries: &[&str],
) -> Map<String, Value> {
    let mut map = Map::new();
    let gateway = gateway_base(config);
    let effective = effective_config_path(target, overrides);
    let (configurations, active_id, via_gateway) = build_configurations(
        target,
        protocols,
        parsed_value,
        parse_ok,
        existed,
        saved,
        &gateway,
    );
    let public_saved = public_profiles(saved);
    let write_shape = writable_of(target);
    let mut evidence = Vec::new();
    if existed {
        evidence.push("配置文件已存在".to_string());
    }
    if binaries.iter().any(|name| binary_on_path(name)) {
        evidence.push("客户端命令在 PATH 上".to_string());
    }
    if overrides
        .get(target.id())
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        evidence.push("已使用自定义配置路径覆盖".to_string());
    }
    if via_gateway {
        evidence.push("当前 baseUrl 指向本网关".to_string());
    }
    let prompt_ok = prompt_path(target).is_some();
    let skills_ok = !target.skill_roots().is_empty();
    let mcp_ok = target.mcp_path().is_some();
    let support_note = match write_shape {
        Some(shape) => format!("写入形状：{shape}；目标机器：网关所在服务器"),
        None => block_reason(target).to_string(),
    };
    let default_model = string_at(parsed_value, "/model");
    let default_model = if default_model.is_empty() {
        string_at(parsed_value, "/env/ANTHROPIC_MODEL")
    } else {
        default_model
    };
    let live_rows: Vec<Value> = configurations
        .iter()
        .filter(|c| {
            c.get("liveId").and_then(Value::as_str) == Some("live")
                && c.get("id").and_then(Value::as_str) == Some("live")
        })
        .cloned()
        .collect();
    map.insert("resolvedPath".into(), json!(effective.to_string_lossy()));
    map.insert(
        "pathOverride".into(),
        json!(overrides
            .get(target.id())
            .and_then(Value::as_str)
            .unwrap_or("")),
    );
    map.insert("configurations".into(), Value::Array(configurations));
    map.insert("profiles".into(), Value::Array(public_saved));
    map.insert("live".into(), Value::Array(live_rows));
    map.insert("activeId".into(), json!(active_id));
    map.insert("viaGateway".into(), json!(via_gateway));
    map.insert("evidence".into(), json!(evidence));
    map.insert("supportNote".into(), json!(support_note));
    map.insert("supportsGateway".into(), json!(write_shape.is_some()));
    map.insert("supportsModels".into(), json!(true));
    map.insert("supportsDefault".into(), json!(true));
    map.insert("supportsToggle".into(), json!(write_shape.is_some()));
    map.insert("supportsEffort".into(), json!(false));
    map.insert("supportsEnvKey".into(), json!(true));
    map.insert("needsRestart".into(), json!(true));
    map.insert("defaultModel".into(), json!(default_model));
    map.insert("version".into(), json!(""));
    map.insert("revision".into(), json!(profiles_revision(saved)));
    map.insert(
        "nativeRevision".into(),
        json!(content_revision(text, existed)),
    );
    map.insert(
        "resources".into(),
        json!({
            "prompt": prompt_ok,
            "skills": skills_ok,
            "mcp": mcp_ok,
            "note": "管理网关所在机器上的用户级提示词、Skill 与 MCP 配置；目标路径来自服务端路径表。",
        }),
    );
    map.insert(
        "readError".into(),
        if parse_ok {
            Value::Null
        } else {
            json!("配置文件解析失败")
        },
    );
    map.insert("storeError".into(), Value::Null);
    map.insert(
        "applied".into(),
        json!({
            "canUndo": !list_backups(target, config).is_empty(),
            "modifiedExternally": false,
        }),
    );
    map.insert(
        "codexContext".into(),
        if target == Target::Codex && parse_ok {
            codex_context_info(parsed_value)
        } else {
            Value::Null
        },
    );
    map
}

/* ─── 文本 diff 与密钥脱敏 ─────────────────────────────────── */

pub(super) fn collect_secret_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let lower = key.to_ascii_lowercase();
                let sensitive = lower.contains("token")
                    || lower.contains("apikey")
                    || lower.contains("api_key")
                    || lower.contains("authorization")
                    || lower.contains("password")
                    || lower.contains("secret");
                if sensitive {
                    if let Some(text) = child.as_str() {
                        let trimmed = text.trim();
                        if trimmed.len() >= 4 && !trimmed.starts_with("AIGX_") {
                            out.push(trimmed.to_string());
                        }
                    }
                }
                if matches!(lower.as_str(), "headers" | "http_headers" | "env") {
                    if let Some(kv) = child.as_object() {
                        for val in kv.values() {
                            if let Some(text) = val.as_str() {
                                if text.len() >= 4 {
                                    out.push(text.to_string());
                                }
                            }
                        }
                    }
                }
                collect_secret_strings(child, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_secret_strings(item, out);
            }
        }
        _ => {}
    }
}

pub(super) fn mask_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if secret.chars().count() >= 4 {
            out = out.replace(secret.as_str(), MASK_PLACEHOLDER);
        }
    }
    out
}

fn line_diff(before: &str, after: &str) -> Vec<Value> {
    let a: Vec<&str> = if before.is_empty() {
        Vec::new()
    } else {
        before.lines().collect()
    };
    let b: Vec<&str> = if after.is_empty() {
        Vec::new()
    } else {
        after.lines().collect()
    };
    let m = a.len();
    let n = b.len();
    let mut out = Vec::new();
    if m.saturating_mul(n) > 1_000_000 {
        for line in &a {
            out.push(json!({ "kind": "removed", "text": line }));
        }
        for line in &b {
            out.push(json!({ "kind": "added", "text": line }));
        }
        return out;
    }
    let width = n + 1;
    let mut dp = vec![0u32; (m + 1) * width];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i * width + j] = if a.get(i) == b.get(j) {
                dp[(i + 1) * width + (j + 1)] + 1
            } else {
                dp[(i + 1) * width + j].max(dp[i * width + (j + 1)])
            };
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < m || j < n {
        if i < m && j < n && a.get(i) == b.get(j) {
            out.push(json!({ "kind": "same", "text": a.get(i).copied().unwrap_or("") }));
            i += 1;
            j += 1;
        } else if i < m && (j >= n || dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
            out.push(json!({ "kind": "removed", "text": a.get(i).copied().unwrap_or("") }));
            i += 1;
        } else {
            out.push(json!({ "kind": "added", "text": b.get(j).copied().unwrap_or("") }));
            j += 1;
        }
    }
    out
}

/* ─── 统一计划（配置文件 + 原始文本资源） ──────────────────── */

pub(super) struct ExtPlan {
    pub target: Target,
    pub path: PathBuf,
    pub format: Option<ConfigFormat>,
    pub before_text: String,
    pub existed: bool,
    pub after_text: String,
    pub delete_file: bool,
    pub secret_values: Vec<String>,
    pub save_profile: Option<Value>,
    pub disable_profile_id: Option<String>,
    pub notices: Vec<String>,
    pub is_resource: bool,
    pub resource_kind: String,
}

impl ExtPlan {
    pub fn has_changes(&self) -> bool {
        if self.delete_file {
            self.existed
        } else {
            !self.existed || self.before_text != self.after_text
        }
    }
}

pub(super) fn ext_token(plan: &ExtPlan) -> String {
    fingerprint(&[
        plan.target.id(),
        &plan.path.to_string_lossy(),
        plan.before_text.as_str(),
        plan.after_text.as_str(),
        if plan.delete_file { "delete" } else { "write" },
    ])
}

fn check_token(plan: &ExtPlan, token: &str) -> Result<(), (StatusCode, Json<Value>)> {
    if token.trim().is_empty() || token.trim() != ext_token(plan) {
        return Err(conflict(
            "配置在预览之后被改动过或令牌无效，请重新预览再应用",
        ));
    }
    Ok(())
}

fn write_backup_file(
    dir: &Path,
    target: Target,
    tag: &str,
    content: &str,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("创建备份目录失败：{e}"))?;
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f");
    let suffix = if tag.is_empty() {
        String::new()
    } else {
        format!(".{tag}")
    };
    let path = dir.join(format!("{}.{}{}.bak", target.id(), stamp, suffix));
    std::fs::write(&path, content).map_err(|e| format!("写备份失败：{e}"))?;
    Ok(path)
}

fn resolve_gateway_key(state: &AppState, key_id: &str) -> Result<String, String> {
    state
        .api_key_store
        .list()
        .into_iter()
        .find(|entry| entry.id == key_id && crate::tool_services::is_usable_key(entry))
        .map(|entry| entry.key)
        .ok_or_else(|| "所选网关 Key 不存在、已停用或不可用".to_string())
}

fn find_draft(saved: &[Value], id: &str) -> Option<Value> {
    if id.trim().is_empty() {
        return None;
    }
    saved
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id.trim()))
        .cloned()
}

fn check_cas_revisions(
    store: &crate::storage::FileStore,
    target: Target,
    before_text: &str,
    existed: bool,
    body: &Map<String, Value>,
) -> Result<(), (StatusCode, Json<Value>)> {
    let native_rev = body
        .get("nativeRevision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !native_rev.is_empty() && native_rev != content_revision(before_text, existed) {
        return Err(conflict("客户端配置文件在预览后被外部修改，请刷新重试"));
    }
    let rev = body
        .get("revision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !rev.is_empty() {
        let saved = store
            .get::<Vec<Value>>(&profile_key(target.id()))
            .ok()
            .flatten()
            .unwrap_or_default();
        if profiles_revision(&saved) != rev {
            return Err(conflict("方案库已被其他操作修改，请刷新后重试"));
        }
    }
    Ok(())
}

pub(super) fn build_config_plan(
    state: &AppState,
    config: &crate::config::AppConfig,
    target: Target,
    body: &Map<String, Value>,
) -> Result<ExtPlan, (StatusCode, Json<Value>)> {
    let store = kv_store(state);
    let overrides = load_path_overrides(&store);
    let path = effective_config_path(target, &overrides);
    let format = target.format();
    let (before_text, existed) = read_text(&path);
    check_cas_revisions(&store, target, &before_text, existed, body)?;

    let operation_raw = body
        .get("operation")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let operation = if operation_raw.is_empty() {
        "apply"
    } else {
        operation_raw
    };

    if operation == "codex-context" {
        if target != Target::Codex {
            return Err(bad_request("仅 Codex 支持全局上下文与自动压缩覆盖"));
        }
        let mut desired = config_files::parse(format, &before_text).map_err(bad_request)?;
        let context = body
            .get("modelContextWindow")
            .and_then(Value::as_u64)
            .filter(|v| *v > 0);
        let compact = body
            .get("modelAutoCompactTokenLimit")
            .and_then(Value::as_u64)
            .filter(|v| *v > 0);
        if let (Some(c), Some(k)) = (context, compact) {
            if k >= c {
                return Err(bad_request("自动压缩阈值必须小于上下文窗口大小"));
            }
        }
        let root = desired
            .as_object_mut()
            .ok_or_else(|| bad_request("Codex 配置根不是对象"))?;
        match context {
            Some(v) => {
                root.insert("model_context_window".into(), json!(v));
            }
            None => {
                root.remove("model_context_window");
            }
        }
        match compact {
            Some(v) => {
                root.insert("model_auto_compact_token_limit".into(), json!(v));
            }
            None => {
                root.remove("model_auto_compact_token_limit");
            }
        }
        let after_text =
            config_files::render(format, &before_text, &desired).map_err(bad_request)?;
        let mut secrets = Vec::new();
        collect_secret_strings(&desired, &mut secrets);
        return Ok(ExtPlan {
            target,
            path,
            format: Some(format),
            before_text,
            existed,
            after_text,
            delete_file: false,
            secret_values: secrets,
            save_profile: None,
            disable_profile_id: None,
            notices: vec!["重启 Codex 后新的上下文设置生效".into()],
            is_resource: false,
            resource_kind: String::new(),
        });
    }

    if operation == "restore" {
        let backups = list_backups(target, config);
        let wanted = body
            .get("backupFile")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let chosen = if wanted.is_empty() {
            backups.into_iter().next()
        } else {
            backups
                .into_iter()
                .find(|p| p.file_name().and_then(|n| n.to_str()) == Some(wanted))
        };
        let Some(backup) = chosen else {
            return Err(not_found("没有找到该客户端的备份文件"));
        };
        let (after_text, _) = read_text(&backup);
        if !after_text.trim().is_empty() {
            config_files::parse(format, &after_text)
                .map_err(|e| bad_request(format!("备份文件不可解析：{e}")))?;
        }
        return Ok(ExtPlan {
            target,
            path,
            format: Some(format),
            before_text,
            existed,
            after_text,
            delete_file: false,
            secret_values: Vec::new(),
            save_profile: None,
            disable_profile_id: None,
            notices: vec!["已从备份恢复配置".into()],
            is_resource: false,
            resource_kind: String::new(),
        });
    }

    if matches!(
        operation,
        "config-delete" | "disconnect" | "native-delete" | "config-disable"
    ) {
        if writable_of(target).is_none() {
            return Err(bad_request(block_reason(target)));
        }
        let mut desired = config_files::parse(format, &before_text).map_err(bad_request)?;
        remove_gateway_patch_impl(target, &mut desired).map_err(bad_request)?;
        let after_text =
            config_files::render(format, &before_text, &desired).map_err(bad_request)?;
        let mut secrets = Vec::new();
        collect_secret_strings(&desired, &mut secrets);
        let disable_profile_id = body
            .get("profileId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.trim().is_empty());
        let notice = if operation == "config-disable" {
            "已停用该配置并断开网关接入"
        } else {
            "已移除网关接入键，备份已保留"
        };
        return Ok(ExtPlan {
            target,
            path,
            format: Some(format),
            before_text,
            existed,
            after_text,
            delete_file: false,
            secret_values: secrets,
            save_profile: None,
            disable_profile_id,
            notices: vec![notice.into()],
            is_resource: false,
            resource_kind: String::new(),
        });
    }

    if !matches!(
        operation,
        "apply" | "default" | "config-use" | "config-save-use" | "config-edit" | "native-edit"
    ) {
        return Err(bad_request(format!("未知操作：{operation}")));
    }
    if writable_of(target).is_none() {
        return Err(bad_request(block_reason(target)));
    }

    let saved = store
        .get::<Vec<Value>>(&profile_key(target.id()))
        .ok()
        .flatten()
        .unwrap_or_default();
    let profile_id_param = body
        .get("profileId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let profile_obj: Option<Map<String, Value>> =
        match body.get("profile").and_then(Value::as_object) {
            Some(obj) => Some(obj.clone()),
            None => find_draft(&saved, &profile_id_param).and_then(|v| v.as_object().cloned()),
        };
    let source_text = body
        .get("sourceText")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            body.get("sourceOverrides")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|f| f.get("text").and_then(Value::as_str))
                .map(str::to_string)
        });
    if operation.starts_with("config-") && profile_obj.is_none() && source_text.is_none() {
        return Err(bad_request("未找到指定方案，请先保存方案或传 profile"));
    }

    let mut secrets = Vec::new();
    let mut notices = Vec::new();
    let after_text = if let Some(source) = source_text {
        config_files::parse(format, &source)
            .map_err(|e| bad_request(format!("源文件语法校验失败：{e}")))?;
        if let Ok(parsed) = config_files::parse(format, &source) {
            collect_secret_strings(&parsed, &mut secrets);
        }
        source
    } else {
        let mut desired = config_files::parse(format, &before_text).map_err(bad_request)?;
        let base = profile_obj
            .as_ref()
            .map(|p| field_str(p, "baseUrl"))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                body.get("baseUrl")
                    .or_else(|| body.get("base_url"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| gateway_base(config));
        if !(base.starts_with("http://") || base.starts_with("https://"))
            || base.chars().any(char::is_control)
        {
            return Err(bad_request(
                "服务地址必须是以 http:// 或 https:// 开头的有效 URL",
            ));
        }
        let model = profile_obj
            .as_ref()
            .map(|p| field_str(p, "model"))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                body.get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_default();

        let gateway_key_id = profile_obj
            .as_ref()
            .map(|p| field_str(p, "gatewayKeyId"))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                body.get("gatewayKeyId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
        let auth_mode = profile_obj
            .as_ref()
            .map(|p| field_str(p, "authMode"))
            .unwrap_or("");
        let api_key = if let Some(kid) = gateway_key_id {
            resolve_gateway_key(state, &kid).map_err(bad_request)?
        } else if auth_mode == "none" {
            String::new()
        } else {
            let from_profile = profile_obj
                .as_ref()
                .map(|p| field_str(p, "apiKey"))
                .unwrap_or("")
                .to_string();
            let from_body = body
                .get("apiKey")
                .or_else(|| body.get("api_key"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !from_profile.is_empty() {
                from_profile
            } else if !from_body.is_empty() {
                from_body
            } else if let Some(enc) = profile_obj
                .as_ref()
                .and_then(|p| p.get("apiKeyEnc"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                unseal_secret(enc, &data_dir())
                    .map_err(|e| bad_request(format!("方案密钥解密失败：{e}")))?
            } else {
                String::new()
            }
        };
        if api_key.chars().count() >= 4 {
            secrets.push(api_key.clone());
        }
        shape_patch(target, &mut desired, &base, &api_key, &model).map_err(bad_request)?;
        collect_secret_strings(&desired, &mut secrets);
        if base.starts_with("http://") {
            notices.push("当前使用 HTTP 明文地址，公网环境建议改用 HTTPS".into());
        }
        config_files::render(format, &before_text, &desired).map_err(bad_request)?
    };
    if let Ok(bv) = config_files::parse(format, &before_text) {
        collect_secret_strings(&bv, &mut secrets);
    }

    let save_profile = if matches!(operation, "config-save-use" | "config-edit") {
        let raw_obj = profile_obj.unwrap_or_default();
        let mut id = field_str(&raw_obj, "id").to_string();
        if !profile_id_param.is_empty() {
            id = profile_id_param.clone();
        }
        if id.is_empty() {
            id = format!("p-{}", chrono::Utc::now().timestamp_millis());
        }
        let mut obj = raw_obj;
        obj.insert("id".into(), json!(id));
        obj.insert("enabled".into(), json!(true));
        let sanitized =
            sanitize_profile_for_storage(&Value::Object(obj), &saved).map_err(bad_request)?;
        let mut next = saved.clone();
        next.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
        next.push(sanitized.clone());
        if normalize_profiles(&next).is_err() || next.len() > MAX_PROFILES_STORE {
            return Err(bad_request("方案数量已达上限或 ID 不合法"));
        }
        Some(sanitized)
    } else {
        None
    };

    Ok(ExtPlan {
        target,
        path,
        format: Some(format),
        before_text,
        existed,
        after_text,
        delete_file: false,
        secret_values: secrets,
        save_profile,
        disable_profile_id: None,
        notices,
        is_resource: false,
        resource_kind: String::new(),
    })
}

pub(super) fn preview_data(plan: &ExtPlan) -> Value {
    let has_changes = plan.has_changes();
    let masked_before = mask_secrets(&plan.before_text, &plan.secret_values);
    let masked_after = mask_secrets(&plan.after_text, &plan.secret_values);
    let mut changes = Vec::new();
    if let Some(format) = plan.format {
        if plan.before_text != plan.after_text {
            if let (Ok(bv), Ok(av)) = (
                config_files::parse(format, &plan.before_text),
                config_files::parse(format, &plan.after_text),
            ) {
                diff_values(&bv, &av, "", &mut changes);
            }
        }
    }
    let mut changes_value = Value::Array(changes);
    if let Ok(s) = serde_json::to_string(&changes_value) {
        let masked = mask_secrets(&s, &plan.secret_values);
        if let Ok(parsed) = serde_json::from_str::<Value>(&masked) {
            changes_value = parsed;
        }
    }
    let diff_lines = line_diff(&masked_before, &masked_after);
    json!({
        "token": ext_token(plan),
        "hasChanges": has_changes,
        "noop": !has_changes,
        "profileId": "",
        "clientId": plan.target.id(),
        "kind": plan.resource_kind,
        "path": plan.path.to_string_lossy(),
        "exists": plan.existed,
        "changes": changes_value,
        "after": masked_after,
        "warnings": [],
        "confirmWarnings": if has_changes && !plan.before_text.is_empty() && !plan.delete_file { json!(["将覆盖客户端配置文件中同名配置键，其余键保留；写入前自动备份原文件。"]) } else { json!([]) },
        "notices": plan.notices,
        "files": [{
            "path": plan.path.to_string_lossy(),
            "before": masked_before,
            "text": masked_after,
            "changed": has_changes,
            "created": !plan.existed,
            "deleted": plan.delete_file,
            "diff": diff_lines,
        }],
    })
}

pub(super) fn apply_plan(
    state: &AppState,
    config: &crate::config::AppConfig,
    plan: &ExtPlan,
    body: &Map<String, Value>,
) -> Result<Value, (StatusCode, Json<Value>)> {
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    check_token(plan, token)?;
    let store = kv_store(state);

    let mut backup_path: Option<PathBuf> = None;
    if plan.existed {
        let dir = if plan.is_resource {
            backup_dir(config).join("resources")
        } else {
            backup_dir(config)
        };
        backup_path =
            Some(write_backup_file(&dir, plan.target, "", &plan.before_text).map_err(internal)?);
    }

    if plan.delete_file {
        if plan.existed {
            std::fs::remove_file(&plan.path).map_err(|e| internal(format!("删除文件失败：{e}")))?;
        }
    } else if plan.has_changes() || !plan.existed {
        super::agents::write_atomic(&plan.path, &plan.after_text).map_err(internal)?;
    }

    let verified = if plan.delete_file {
        !plan.path.exists()
    } else {
        let (written, exists_now) = read_text(&plan.path);
        if !exists_now || written != plan.after_text {
            false
        } else if let Some(format) = plan.format {
            config_files::parse(format, &written).is_ok()
        } else {
            true
        }
    };
    if !verified {
        return Err(internal("写入后回读校验未通过，请检查文件权限或从备份恢复"));
    }

    let mut notices = plan.notices.clone();
    if let Some(draft) = &plan.save_profile {
        let mut saved = store
            .get::<Vec<Value>>(&profile_key(plan.target.id()))
            .ok()
            .flatten()
            .unwrap_or_default();
        let id = draft
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        saved.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
        saved.push(draft.clone());
        if let Ok(normalized) = normalize_profiles(&saved) {
            store
                .put(&profile_key(plan.target.id()), &normalized)
                .map_err(|e| internal(format!("保存方案草稿失败：{e}")))?;
        }
    }
    if let Some(disable_id) = plan.disable_profile_id.as_deref().filter(|s| !s.is_empty()) {
        let mut saved = store
            .get::<Vec<Value>>(&profile_key(plan.target.id()))
            .ok()
            .flatten()
            .unwrap_or_default();
        for item in &mut saved {
            if item.get("id").and_then(Value::as_str) == Some(disable_id) {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("enabled".into(), json!(false));
                }
            }
        }
        if let Ok(normalized) = normalize_profiles(&saved) {
            let _ = store.put(&profile_key(plan.target.id()), &normalized);
        }
    }

    if !plan.is_resource {
        let mut all = super::agents::load_applied(&store);
        let mut records: Vec<Value> = all
            .get(plan.target.id())
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let profile_id = body
            .get("profileId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        records.retain(|item| {
            item.get("profileId").and_then(Value::as_str) != Some(profile_id.as_str())
        });
        records.push(json!({
            "profileId": profile_id,
            "path": plan.path.to_string_lossy(),
            "appliedAt": chrono::Utc::now().timestamp_millis(),
            "backup": backup_path.as_ref().map(|p| p.to_string_lossy().to_string()),
        }));
        all.insert(plan.target.id().into(), Value::Array(records));
        let _ = store.put(CONFIG_APPLIED_KEY, &Value::Object(all));
    }
    if notices.is_empty() {
        notices.push("配置已写入客户端并校验一致".into());
    }

    let changed = plan.has_changes();
    let applied_receipt = json!({
        "changed": changed,
        "verified": verified,
        "needsRestart": true,
        "notices": notices,
    });
    Ok(json!({
        "applied": applied_receipt,
        "appliedOk": true,
        "changed": changed,
        "verified": verified,
        "clientId": plan.target.id(),
        "kind": plan.resource_kind,
        "path": plan.path.to_string_lossy(),
        "backup": backup_path.map(|p| p.to_string_lossy().to_string()),
        "needsRestart": true,
    }))
}

/* ─── 资源（prompt / skills / skill / mcp） ────────────────── */

fn mask_mcp_entry(entry: &Value) -> Value {
    let mut obj = entry.as_object().cloned().unwrap_or_default();
    for map_key in ["headers", "http_headers", "env"] {
        if let Some(kv) = obj.get_mut(map_key).and_then(Value::as_object_mut) {
            for val in kv.values_mut() {
                if val.is_string() {
                    *val = Value::String("***".to_string());
                }
            }
        }
    }
    for (key, val) in &mut obj {
        let lower = key.to_ascii_lowercase();
        if (lower.contains("token") || lower.contains("apikey") || lower.contains("api_key"))
            && val.is_string()
            && !val.as_str().unwrap_or("").is_empty()
        {
            *val = Value::String("***".to_string());
        }
    }
    Value::Object(obj)
}

fn restore_masked_fields(incoming: &mut Map<String, Value>, existing: Option<&Value>) {
    let Some(existing) = existing else { return };
    for map_key in ["headers", "http_headers", "env"] {
        let old_map = existing.get(map_key).and_then(Value::as_object);
        if let Some(new_map) = incoming.get_mut(map_key).and_then(Value::as_object_mut) {
            for (k, v) in new_map.iter_mut() {
                if v.as_str() == Some("***") {
                    if let Some(old_v) = old_map.and_then(|m| m.get(k)) {
                        *v = old_v.clone();
                    }
                }
            }
        }
    }
    let keys: Vec<String> = incoming.keys().cloned().collect();
    for key in keys {
        let lower = key.to_ascii_lowercase();
        if lower.contains("token") || lower.contains("apikey") || lower.contains("api_key") {
            if incoming.get(&key).and_then(Value::as_str) == Some("***") {
                if let Some(old_v) = existing.get(&key) {
                    incoming.insert(key, old_v.clone());
                }
            }
        }
    }
}

fn valid_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 128
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

fn valid_skill_dir_name(name: &str) -> bool {
    name.chars().count() >= 1
        && name.chars().count() <= 64
        && name != ".."
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

pub(super) fn resource_payload(
    target: Target,
    kind: &str,
    item_id: &str,
) -> Result<Value, (StatusCode, Json<Value>)> {
    match kind {
        "prompt" => {
            let path = prompt_path(target)
                .ok_or_else(|| bad_request("该客户端未开放用户级提示词文件管理"))?;
            let (content, exists) = read_text(&path);
            let revision = content_revision(&content, exists);
            Ok(json!({
                "kind": "prompt",
                "path": path.to_string_lossy(),
                "exists": exists,
                "content": content,
                "revision": revision,
            }))
        }
        "skills" => {
            let snap = skill_snapshot(target);
            let roots = snap.get("roots").cloned().unwrap_or_else(|| json!([]));
            let raw_items = snap
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let items: Vec<Value> = raw_items
                .iter()
                .map(|item| {
                    let p = item.get("path").and_then(Value::as_str).unwrap_or("");
                    let (content, exists) = read_text(Path::new(p));
                    let mut obj = item.as_object().cloned().unwrap_or_default();
                    obj.insert("revision".into(), json!(content_revision(&content, exists)));
                    Value::Object(obj)
                })
                .collect();
            Ok(json!({
                "kind": "skills",
                "roots": roots,
                "items": items,
                "writable": true,
            }))
        }
        "skill" => {
            let snap = skill_snapshot(target);
            let items = snap
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let Some(item) = items
                .into_iter()
                .find(|it| it.get("id").and_then(Value::as_str) == Some(item_id))
            else {
                return Err(not_found("未找到该 Skill"));
            };
            let path_str = item
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let (content, exists) = read_text(Path::new(&path_str));
            Ok(json!({
                "kind": "skill",
                "path": path_str,
                "exists": exists,
                "content": content,
                "revision": content_revision(&content, exists),
                "linked": item.get("linked").and_then(Value::as_bool).unwrap_or(false),
                "name": item.get("name").cloned().unwrap_or(Value::Null),
            }))
        }
        "mcp" => {
            let Some(path) = target.mcp_path() else {
                return Ok(json!({
                    "kind": "mcp",
                    "supported": false,
                    "path": Value::Null,
                    "revision": "absent",
                    "servers": [],
                    "note": "该客户端 MCP 为 JSONC 或私有格式，当前无损渲染器不支持安全写入",
                }));
            };
            let (text, existed) = read_text(&path);
            let revision = content_revision(&text, existed);
            let value = config_files::parse(target.format(), &text).unwrap_or(Value::Null);
            let mut node = &value;
            for key in target.mcp_container() {
                node = node.get(*key).unwrap_or(&Value::Null);
            }
            let servers: Vec<Value> = node
                .as_object()
                .map(|map| {
                    map.iter()
                        .map(|(name, entry)| {
                            let endpoint = entry
                                .get("url")
                                .or_else(|| entry.get("httpUrl"))
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let endpoint = if endpoint.is_empty() {
                                entry
                                    .get("command")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string()
                            } else {
                                endpoint
                            };
                            json!({
                                "name": name,
                                "endpoint": endpoint,
                                "config": mask_mcp_entry(entry),
                                "editable": true,
                                "deletable": true,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "kind": "mcp",
                "supported": true,
                "path": path.to_string_lossy(),
                "revision": revision,
                "servers": servers,
            }))
        }
        _ => Err(bad_request(format!("未知资源类型：{kind}"))),
    }
}

pub(super) fn build_resource_plan_ext(
    target: Target,
    body: &Map<String, Value>,
) -> Result<ExtPlan, (StatusCode, Json<Value>)> {
    let kind = body
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let revision_req = body
        .get("revision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let delete = body.get("delete").and_then(Value::as_bool).unwrap_or(false);

    match kind {
        "prompt" => {
            let path = prompt_path(target)
                .ok_or_else(|| bad_request("该客户端未开放用户级提示词文件管理"))?;
            let (before_text, existed) = read_text(&path);
            let current_rev = content_revision(&before_text, existed);
            if !revision_req.is_empty() && revision_req != current_rev {
                return Err(conflict("提示词文件已被外部修改，请刷新后重试"));
            }
            let content = body
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if content.len() > MAX_SKILL_MD_BYTES {
                return Err(bad_request("提示词内容不能超过 1 MB"));
            }
            Ok(ExtPlan {
                target,
                path,
                format: None,
                before_text,
                existed,
                after_text: content,
                delete_file: false,
                secret_values: Vec::new(),
                save_profile: None,
                disable_profile_id: None,
                notices: Vec::new(),
                is_resource: true,
                resource_kind: "prompt".into(),
            })
        }
        "skills" => {
            let roots = target.skill_roots();
            if roots.is_empty() {
                return Err(bad_request("该客户端不支持 Skill 目录"));
            }
            let snap = skill_snapshot(target);
            let items = snap
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let id_str = body
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let Some((root_part, name_part)) = id_str.split_once(':') else {
                return Err(bad_request("Skill id 格式无效"));
            };
            let root_index: usize = root_part
                .parse()
                .map_err(|_| bad_request("Skill 根目录序号无效"))?;
            let Some(root) = roots.get(root_index) else {
                return Err(bad_request("Skill 根目录超出范围"));
            };
            let existing_item = items
                .iter()
                .find(|it| it.get("id").and_then(Value::as_str) == Some(id_str.as_str()))
                .cloned();
            if existing_item
                .as_ref()
                .and_then(|it| it.get("linked").and_then(Value::as_bool))
                .unwrap_or(false)
            {
                return Err(bad_request("链接型 Skill 为只读，拒绝修改或删除"));
            }
            if !valid_skill_dir_name(name_part) {
                return Err(bad_request(
                    "Skill 目录名无效（不能含路径分隔符、前导点或 ..）",
                ));
            }
            let dir_path = root.join(name_part);
            let doc_path = match &existing_item {
                Some(item) => {
                    let p = item.get("path").and_then(Value::as_str).unwrap_or("");
                    let candidate = PathBuf::from(p);
                    if !candidate.starts_with(root) {
                        return Err(bad_request("Skill 路径不在该客户端根目录内"));
                    }
                    candidate
                }
                None => dir_path.join("SKILL.md"),
            };
            if !doc_path.starts_with(root) {
                return Err(bad_request("Skill 目标路径越界"));
            }
            let (before_text, existed) = read_text(&doc_path);
            let current_rev = content_revision(&before_text, existed);
            if !revision_req.is_empty() && revision_req != current_rev {
                return Err(conflict("Skill 内容已被外部修改，请刷新后重试"));
            }
            if delete {
                if !existed {
                    return Err(not_found("未找到该 Skill 的 SKILL.md"));
                }
                return Ok(ExtPlan {
                    target,
                    path: doc_path,
                    format: None,
                    before_text,
                    existed,
                    after_text: String::new(),
                    delete_file: true,
                    secret_values: Vec::new(),
                    save_profile: None,
                    disable_profile_id: None,
                    notices: vec!["仅删除 SKILL.md，辅助文件保留在原目录".into()],
                    is_resource: true,
                    resource_kind: "skills".into(),
                });
            }
            let content = body.get("content").and_then(Value::as_str).unwrap_or("");
            if content.trim().is_empty() {
                return Err(bad_request("SKILL.md 内容不能为空"));
            }
            if content.len() > MAX_SKILL_MD_BYTES {
                return Err(bad_request("SKILL.md 不能超过 1 MB"));
            }
            Ok(ExtPlan {
                target,
                path: doc_path,
                format: None,
                before_text,
                existed,
                after_text: content.to_string(),
                delete_file: false,
                secret_values: Vec::new(),
                save_profile: None,
                disable_profile_id: None,
                notices: Vec::new(),
                is_resource: true,
                resource_kind: "skills".into(),
            })
        }
        "mcp" => {
            let path = target.mcp_path().ok_or_else(|| {
                bad_request("该客户端不支持 MCP 配置安全写入（JSONC 格式未覆盖）")
            })?;
            let format = target.format();
            let (before_text, existed) = read_text(&path);
            let current_rev = content_revision(&before_text, existed);
            if !revision_req.is_empty() && revision_req != current_rev {
                return Err(conflict("MCP 配置文件已被外部修改，请刷新后重试"));
            }
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if !valid_entry_name(&name) {
                return Err(bad_request("MCP 条目名称无效"));
            }
            let mut desired = config_files::parse(format, &before_text).map_err(bad_request)?;
            let mut secrets = Vec::new();
            if let Ok(bv) = config_files::parse(format, &before_text) {
                collect_secret_strings(&bv, &mut secrets);
            }
            if !delete {
                let raw_cfg = match body.get("config") {
                    Some(Value::String(s)) => serde_json::from_str::<Value>(s)
                        .map_err(|e| bad_request(format!("MCP 配置 JSON 解析失败：{e}")))?,
                    Some(v @ Value::Object(_)) => v.clone(),
                    _ => return Err(bad_request("MCP config 必须是 JSON 对象")),
                };
                let mut cfg_obj = raw_cfg
                    .as_object()
                    .cloned()
                    .ok_or_else(|| bad_request("MCP config 必须是 JSON 对象"))?;
                let servers =
                    ensure_container(&mut desired, target.mcp_container()).map_err(bad_request)?;
                let existing_entry = servers.get(&name).cloned();
                restore_masked_fields(&mut cfg_obj, existing_entry.as_ref());
                collect_secret_strings(&Value::Object(cfg_obj.clone()), &mut secrets);
                servers.insert(name.clone(), Value::Object(cfg_obj));
            } else {
                let servers =
                    ensure_container(&mut desired, target.mcp_container()).map_err(bad_request)?;
                servers.remove(&name);
            }
            let after_text =
                config_files::render(format, &before_text, &desired).map_err(bad_request)?;
            Ok(ExtPlan {
                target,
                path,
                format: Some(format),
                before_text,
                existed,
                after_text,
                delete_file: false,
                secret_values: secrets,
                save_profile: None,
                disable_profile_id: None,
                notices: Vec::new(),
                is_resource: true,
                resource_kind: "mcp".into(),
            })
        }
        _ => Err(bad_request(format!("未知资源类型：{kind}"))),
    }
}

/* ─── 供 agents.rs 复用的导入/备份辅助 ─────────────────────── */

pub(super) fn make_imported_profile(detected: &Value, target: Target, index: usize) -> Value {
    let base = detected
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let model = detected.get("model").and_then(Value::as_str).unwrap_or("");
    json!({
        "id": format!("import-{}-{index}", chrono::Utc::now().timestamp_millis()),
        "name": format!("导入配置（{}）", target.label()),
        "kind": "custom",
        "protocol": "",
        "baseUrl": base,
        "model": model,
        "provider": "",
        "effort": "",
        "enabled": true,
        "default": false,
        "note": "从客户端现有配置文件反向导入（Key 不复制明文，可在编辑时选择网关 Key）",
        "models": [],
        "claudeModels": default_claude_models(),
        "authMode": "api_key",
        "apiKey": "",
        "gatewayKeyId": "",
        "createdAt": chrono::Utc::now().timestamp_millis(),
    })
}

pub(super) fn pre_restore_backup(
    config: &crate::config::AppConfig,
    target: Target,
    current_text: &str,
) -> Result<PathBuf, String> {
    write_backup_file(&backup_dir(config), target, "pre-restore", current_text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_diff_and_mask_secrets_hide_tokens() {
        let diff = line_diff("a\nb\nc", "a\nB\nc\nd");
        let added: Vec<&Value> = diff.iter().filter(|l| l["kind"] == "added").collect();
        assert_eq!(added.len(), 2);
        let masked = mask_secrets(
            "Authorization: Bearer sk-secret-123456",
            &["sk-secret-123456".into()],
        );
        assert!(!masked.contains("sk-secret-123456"));
        assert!(masked.contains(MASK_PLACEHOLDER));
    }

    #[test]
    fn public_profile_strips_ciphertext() {
        let p = json!({ "id": "a", "apiKeyEnc": "enc1:cipher", "apiKeyHint": "sk...12" });
        let out = public_profile(&p).to_string();
        assert!(!out.contains("cipher"));
        assert!(out.contains("\"hasApiKey\":true"));
    }

    #[test]
    fn codex_context_and_revisions_are_deterministic() {
        let info = codex_context_info(
            &json!({ "model_context_window": 200000, "model_auto_compact_token_limit": 160000 }),
        );
        assert_eq!(info["hasOverride"], true);
        assert_eq!(content_revision("", false), "absent");
        assert_ne!(content_revision("x", true), content_revision("y", true));
        assert_ne!(content_revision("", true), "absent");
        assert_eq!(content_revision("", false), "absent");
        assert_eq!(
            profiles_revision(&[json!({"id":"a"})]),
            profiles_revision(&[json!({"id":"a"})])
        );
    }
}
