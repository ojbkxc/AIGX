//! 渠道管理：PATCH / 连通性测试 / 余额查询 / 模型发现 / 健康 / 熔断重置。
//!
//! 自 `legacy.rs` move-only 迁入（函数体逐字不变，仅调整可见性与 use 路径）。

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

use crate::channel::{Channel, ChannelType};

use super::super::common::{admin_id_from_session, error_response, record_audit, verify_admin};
use super::super::dashboard::{resolve_window, DashboardQuery};
use super::{apply_api_keys, mask_channel};
use crate::api::openai::AppState;

/// 拉取渠道模型请求
#[derive(Debug, Deserialize)]
pub struct FetchModelsRequest {
    #[serde(default, alias = "channelType")]
    pub channel_type: String,
    #[serde(default, alias = "baseUrl")]
    pub base_url: String,
    #[serde(default, alias = "apiKey")]
    pub api_key: String,
    #[serde(default, alias = "channelId")]
    pub channel_id: String,
    /// 拉取成功后顺带清理失效映射（缺省 true；与账号池目录同步同口径，
    /// 前端 ModelManage「获取模型」按钮消费 removed_mappings）。
    /// 草稿态（无 channel_id）强制不清理。
    #[serde(default = "default_cleanup")]
    pub cleanup: bool,
    /// 可选内联上游特判（新建自定义 API 提供商、尚未落库时也可带上 headers / url_suffix / protocol）。
    #[serde(default)]
    pub quirks: Option<crate::channel::ChannelQuirks>,
    /// 免鉴权拉取（A2A noAuth）：true 时置空 api_key 且不回落存储渠道多 Key。
    #[serde(default, alias = "noAuth")]
    pub no_auth: Option<bool>,
    /// 草稿态协议提示（A2A `protocol`）：channel_type 缺省时映射到渠道类型。
    #[serde(default)]
    pub protocol: Option<String>,
    /// A2A `type` 字段：与 `protocol` 同作草稿态类型提示。
    #[serde(default, rename = "type")]
    pub type_hint: Option<String>,
    /// 草稿态额外请求头：并入 quirks.headers 发往上游。
    #[serde(default)]
    pub headers: Option<serde_json::Map<String, Value>>,
}

/// 草稿态未给 `channel_type` 时，按 `type` / `protocol` 映射渠道类型（返回空串表示无法推断）。
fn draft_channel_type_hint(
    channel_type: &str,
    kind: Option<&str>,
    protocol: Option<&str>,
) -> String {
    if !channel_type.trim().is_empty() {
        return channel_type.trim().to_string();
    }
    for raw in [kind, protocol].into_iter().flatten() {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai" | "openai_compatible" | "openai-compatible" | "openai_completions"
            | "chat_completions" | "responses" => return "openai_compatible".to_string(),
            "anthropic" | "messages" | "claude" => return "anthropic".to_string(),
            "gemini" | "google" => return "gemini".to_string(),
            _ => continue,
        }
    }
    String::new()
}

fn upstream_fetch_error(
    http_status_code: StatusCode,
    summary: String,
    body: &str,
    upstream_status: u16,
    content_type: &str,
    secrets: &[String],
) -> (StatusCode, Json<Value>) {
    error_response(
        &crate::api::admin::model_fetch_evidence::with_model_upstream_response(
            &summary,
            body,
            upstream_status,
            content_type,
            secrets,
            false,
            true,
        ),
        http_status_code,
    )
}

fn default_cleanup() -> bool {
    true
}

/// 模型拉取失败是否为「换一把 Key 可能恢复」的认证类失败（401/403 或错误文案
/// 含 invalid api key / unauthorized / authentication）。仅用于多 Key 渠道按
/// Key 顺序重试时的失败记账，不改变最终返回的错误。
fn is_fetch_auth_failure(e: &(StatusCode, Json<Value>)) -> bool {
    let (status, body) = e;
    if *status == StatusCode::UNAUTHORIZED || *status == StatusCode::FORBIDDEN {
        return true;
    }
    let text = body.0.to_string().to_ascii_lowercase();
    text.contains("401")
        || text.contains("403")
        || text.contains("invalid api key")
        || text.contains("unauthorized")
        || text.contains("authentication")
}

// ============================================================
// 通用渠道管理（功能 2 - 核心数据层）
// ============================================================

/// `balance_query_interval_secs` 的 PATCH **三态**语义：
/// - `None`（键不存在）= 保持原值不动；
/// - `Some(Value::Null)`（显式 `null`）= 关闭周期巡检；`0` 同样归一成关闭
///   （消费侧 `channel::balance_refresh` 的到期判定里 `None` = 不参与巡检，`0` 若原样入库
///   会被前端读成「每 0 秒查一次」）；
/// - `Some(数值)` = 定频秒数，上限 30 天（照账号侧 `usage_query_interval_secs` 同款口径，
///   防误填巨大值把「下次查询」推到永远）。
///
/// 入参用 `Option<&Value>` 而不是调用方先 `match`：三态必须**都在函数内**才谈得上都在函数内被测。
/// 这里不能"简化"成 `body.get(..).and_then(|v| v.as_u64())`——裸 `Value` 上「键不存在」与
/// 「显式 null」会塌成同一个 `None`，那样**关不掉**定频（账号侧同名三态走强类型
/// `Option<u64>` body，JSON `null` 反序列化即 `None` = 缺省保持，所以那边天然不需要这个分支）。
/// 形状照本文件 `api_key` 三态臂（已有先例，非新发明）。
///
/// 返回 `()` 而非 `Result`：非法类型（字符串/负数/对象）沿用 `api_key` 臂既有口径
/// 「忽略、不改动」，不新增 400 语义——那是行为变化，不在 #32 面。
fn apply_interval_patch(slot: &mut Option<u64>, patch: Option<&Value>) {
    match patch {
        None => {}
        Some(Value::Null) => *slot = None,
        Some(v) => {
            if let Some(secs) = v.as_u64() {
                *slot = if secs == 0 {
                    None
                } else {
                    Some(secs.min(30 * 86_400))
                };
            }
        }
    }
}

/// Append only an exact upstream-discovered ID to an existing explicit allowlist.
fn append_discovered_model(ch: &mut Channel, model: &str) -> Result<bool, &'static str> {
    if model.trim().is_empty() {
        return Err("Model ID is required");
    }
    if !ch.is_enabled() || matches!(ch.channel_type, ChannelType::Account | ChannelType::Plugin) {
        return Err("Model allowlisting requires an enabled API-key channel");
    }
    if ch.models.is_empty() {
        return Err("This channel uses all discovered models; its allowlist is not explicit");
    }
    if ch.models.iter().any(|m| m.eq_ignore_ascii_case(model)) {
        return Ok(false);
    }
    if !ch.discovered_models.iter().any(|m| m == model) {
        return Err("Model not found in the current discovery snapshot; refresh and retry");
    }
    ch.models.push(model.to_string());
    Ok(true)
}

#[derive(Clone, Copy, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum EmptyAllowlist {
    #[default]
    Refuse,
    DisableChannel,
    AllowAutomatic,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoveAllowlistModel {
    model: String,
    #[serde(default)]
    on_empty: EmptyAllowlist,
}

fn remove_allowlist_model(
    ch: &mut Channel,
    removal: &RemoveAllowlistModel,
) -> Result<bool, &'static str> {
    if !ch.channel_type.has_runtime_dispatch() {
        return Err("This channel does not support a model allowlist");
    }
    if removal.model.trim().is_empty() {
        return Err("Model ID is required");
    }
    let keep = |model: &String| !model.eq_ignore_ascii_case(&removal.model);
    let remaining = ch.models.iter().filter(|model| keep(model)).count();
    if remaining == ch.models.len() {
        return match removal.on_empty {
            EmptyAllowlist::Refuse => Ok(false),
            _ => Err("Model allowlist changed; refresh and retry"),
        };
    }
    match (remaining, removal.on_empty) {
        (0, EmptyAllowlist::Refuse) => {
            return Err("Removing the last model requires an explicit channel mode")
        }
        (0, EmptyAllowlist::DisableChannel) => ch.status = "disabled".into(),
        (0, EmptyAllowlist::AllowAutomatic) if !ch.is_enabled() => {
            return Err("Channel was disabled; refresh and retry")
        }
        (0, EmptyAllowlist::AllowAutomatic) | (_, EmptyAllowlist::Refuse) => {}
        (_, _) => return Err("Model allowlist changed; refresh and retry"),
    }
    ch.models.retain(keep);
    Ok(true)
}

/// Explicit modes retain the legacy routing representation (empty models =
/// automatic), so readers need neither a new lookup nor a compatibility branch.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ModelScopeMode {
    Automatic,
    Manual,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeModelScope {
    mode: ModelScopeMode,
    expected_models: Vec<String>,
    expected_discovered: Vec<String>,
    expected_backup: Vec<String>,
    expected_status: String,
    #[serde(default)]
    models: Vec<String>,
}

fn change_model_scope(ch: &mut Channel, input: &ChangeModelScope) -> Result<bool, &'static str> {
    if !ch.channel_type.has_runtime_dispatch() {
        return Err("This channel does not support a model scope");
    }
    if ch.models != input.expected_models
        || ch.discovered_models != input.expected_discovered
        || ch.saved_manual_models != input.expected_backup
        || ch.status != input.expected_status
    {
        return Err("Channel model scope changed; refresh and retry");
    }
    match input.mode {
        ModelScopeMode::Automatic => {
            if !input.models.is_empty() {
                return Err("Automatic mode cannot contain an active manual list");
            }
            if ch.models.is_empty() {
                return Ok(false);
            }
            if ch.discovered_models.is_empty() {
                return Err("Discover upstream models before switching to automatic mode");
            }
            ch.saved_manual_models = std::mem::take(&mut ch.models);
        }
        ModelScopeMode::Manual => {
            if input.models.is_empty() || input.models.len() > 8192 {
                return Err("Manual mode requires a nonempty, bounded list");
            }
            let available = ch
                .discovered_models
                .iter()
                .chain(&ch.models)
                .chain(&ch.saved_manual_models)
                .map(String::as_str)
                .collect::<HashSet<_>>();
            let mut unique = HashSet::new();
            if input.models.iter().any(|id| {
                !available.contains(id.as_str()) || !unique.insert(id.to_ascii_lowercase())
            }) {
                return Err("Manual mode contains unknown or duplicate model IDs");
            }
            if ch.models == input.models {
                return Ok(false);
            }
            ch.models.clone_from(&input.models);
            ch.saved_manual_models.clone_from(&input.models);
        }
    }
    Ok(true)
}

fn allowlist_edit_error(
    id: &str,
    error: crate::channel::ModelAllowlistEditError,
    refusal: StatusCode,
) -> (StatusCode, Json<Value>) {
    use crate::channel::ModelAllowlistEditError;
    match error {
        ModelAllowlistEditError::NotFound => {
            error_response("Channel not found", StatusCode::NOT_FOUND)
        }
        ModelAllowlistEditError::Refused(reason) => error_response(reason, refusal),
        ModelAllowlistEditError::Storage(error) => {
            tracing::error!("Failed to persist model allowlist for channel {id}: {error}");
            error_response(
                "Failed to save model allowlist",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        }
    }
}

pub async fn handle_patch_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    if let Some(scope) = body.get("set_model_scope") {
        let scope: ChangeModelScope = serde_json::from_value(scope.clone())
            .ok()
            .filter(|_| body.as_object().is_some_and(|fields| fields.len() == 1))
            .ok_or_else(|| {
                error_response("Expected one model scope change", StatusCode::BAD_REQUEST)
            })?;
        let (ch, changed) = state
            .channel_store
            .edit_model_allowlist(&id, |ch| change_model_scope(ch, &scope))
            .map_err(|error| allowlist_edit_error(&id, error, StatusCode::CONFLICT))?;
        if changed {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "channel_model_scope_change",
                &id,
                None,
                Some(serde_json::json!({
                    "mode": if ch.models.is_empty() { "automatic" } else { "manual" },
                    "previous_models": scope.expected_models.len(),
                    "models": ch.models.len(),
                    "status": ch.status,
                })),
            );
        }
        return Ok(Json(
            serde_json::json!({ "success": true, "data": mask_channel(&ch, None) }),
        ));
    }
    // Single-field intents cannot overwrite other channel properties.
    if let Some(removal) = body.get("remove_allowlist_model") {
        let removal: RemoveAllowlistModel = serde_json::from_value(removal.clone())
            .ok()
            .filter(|_| body.as_object().is_some_and(|fields| fields.len() == 1))
            .ok_or_else(|| {
                error_response(
                    "Expected one model allowlist removal",
                    StatusCode::BAD_REQUEST,
                )
            })?;
        let (ch, changed) = state
            .channel_store
            .edit_model_allowlist(&id, |ch| remove_allowlist_model(ch, &removal))
            .map_err(|error| allowlist_edit_error(&id, error, StatusCode::CONFLICT))?;
        if changed {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "channel_model_allowlist_remove",
                &id,
                None,
                Some(
                    serde_json::json!({"model": removal.model, "status": ch.status, "remaining_models": ch.models.len()}),
                ),
            );
        }
        return Ok(Json(
            serde_json::json!({ "success": true, "data": mask_channel(&ch, None) }),
        ));
    }
    if let Some(model) = body.get("add_discovered_model") {
        let model = model
            .as_str()
            .filter(|_| body.as_object().is_some_and(|fields| fields.len() == 1))
            .ok_or_else(|| error_response("Expected a single model ID", StatusCode::BAD_REQUEST))?;
        let (ch, changed) = state
            .channel_store
            .edit_model_allowlist(&id, |ch| append_discovered_model(ch, model))
            .map_err(|error| allowlist_edit_error(&id, error, StatusCode::BAD_REQUEST))?;
        if changed {
            let admin_id = admin_id_from_session(&state, &headers).await;
            record_audit(
                &state,
                &admin_id,
                "channel_model_allowlist_add",
                &id,
                None,
                Some(serde_json::json!({ "model": model })),
            );
        }
        return Ok(Json(
            serde_json::json!({ "success": true, "data": mask_channel(&ch, None) }),
        ));
    }
    let mut ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    let previous_image_endpoint = (
        ch.base_url.clone(),
        ch.channel_type,
        ch.quirks.url_suffix.clone(),
    );
    // 多 Key 应用需要「已存渠道」作 prev（按 id 定位旧 Key、迁移 legacy）。
    let prev = ch.clone();

    // 逐字段部分更新：仅在 JSON 中出现该 key 时更新
    if let Some(name) = body.get("name").and_then(|v| v.as_str()) {
        ch.name = name.to_string();
    }
    if let Some(channel_type) = body.get("channel_type").and_then(|v| v.as_str()) {
        ch.channel_type = ChannelType::from_str_lossy(channel_type);
    }
    // 插件渠道接管的 provider（plugin_provider 分支缺失时 PATCH 传它会静默忽略）：
    // 出现即更新（空串 = 清空，渠道会被数据面跳过）
    if let Some(pp) = body.get("plugin_provider").and_then(|v| v.as_str()) {
        ch.plugin_provider = pp.to_string();
    }
    if let Some(base_url) = body.get("base_url").and_then(|v| v.as_str()) {
        // SSRF 防护：PATCH 只改 URL 的路径同样要校验（与 PUT/新增同口径）
        if !base_url.trim().is_empty() {
            if let Err(rej) = crate::net_guard::validate_outbound_url(
                base_url,
                config.usage.allow_internal_upstream,
            ) {
                return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
            }
        }
        ch.base_url = base_url.to_string();
    }
    // api_key 三态：缺省/空串 → 保留现有（避免脱敏值覆盖真实密钥）；
    // 显式 null → 清除密钥（无密钥渠道）；非空串 → 设置新密钥
    match body.get("api_key") {
        None => {}
        Some(Value::Null) => ch.api_key = String::new(),
        Some(v) => {
            if let Some(api_key) = v.as_str() {
                if !api_key.is_empty() {
                    ch.api_key = api_key.to_string();
                }
            }
        }
    }
    // 多 Key 三态：出现即按列表应用（形状非法则忽略，不新增 400 语义）；
    // 与 `api_key` 同时出现时以 `api_keys` 为准——应用后清空 legacy `api_key`。
    if let Some(v) = body.get("api_keys") {
        if let Ok(inputs) = serde_json::from_value::<Vec<super::ChannelKeyInput>>(v.clone()) {
            apply_api_keys(&mut ch, Some(&prev), &inputs);
            ch.api_key = String::new();
        }
    } else if let Some(v) = body.get("append_api_key") {
        let Ok(append) = serde_json::from_value::<super::ChannelKeyInput>(v.clone()) else {
            return Err(error_response(
                "invalid append_api_key",
                StatusCode::BAD_REQUEST,
            ));
        };
        let plain = append.key.as_deref().map(str::trim).unwrap_or("");
        if plain.is_empty() {
            return Err(error_response(
                "append_api_key.key is required",
                StatusCode::BAD_REQUEST,
            ));
        }
        let mut inputs: Vec<super::ChannelKeyInput> = Vec::new();
        if prev.api_keys.is_empty() && !prev.api_key.is_empty() {
            inputs.push(super::ChannelKeyInput {
                id: Some("__legacy__".to_string()),
                key: None,
                enabled: None,
                note: None,
                delete: false,
            });
        } else {
            for existing in &prev.api_keys {
                inputs.push(super::ChannelKeyInput {
                    id: Some(existing.id.clone()),
                    key: None,
                    enabled: None,
                    note: None,
                    delete: false,
                });
            }
        }
        inputs.push(super::ChannelKeyInput {
            id: None,
            key: Some(plain.to_string()),
            enabled: append.enabled.or(Some(true)),
            note: append.note,
            delete: false,
        });
        apply_api_keys(&mut ch, Some(&prev), &inputs);
        ch.api_key = String::new();
    }
    if let Some(priority) = body.get("priority").and_then(|v| v.as_i64()) {
        ch.priority = priority;
    }
    if let Some(weight) = body.get("weight").and_then(|v| v.as_u64()) {
        ch.weight = weight as u32;
    }
    if let Some(status) = body.get("status").and_then(|v| v.as_str()) {
        ch.status = status.to_string();
    }
    if let Some(models) = body.get("models").and_then(|v| v.as_array()) {
        ch.models = models
            .iter()
            .filter_map(|m| m.as_str().map(|s| s.to_string()))
            .collect();
    }
    if let Some(account_id) = body.get("account_id").and_then(|v| v.as_str()) {
        ch.account_id = account_id.to_string();
    }
    // 兼容布尔 enabled 字段：true → "enabled"，false → "disabled"
    if let Some(enabled) = body.get("enabled").and_then(|v| v.as_bool()) {
        ch.status = if enabled {
            "enabled".to_string()
        } else {
            "disabled".to_string()
        };
    }
    // 上游特判：提交了才覆盖（`{}` = 清空）；反序列化失败按「不涉及」跳过
    if let Some(quirks) = body.get("quirks") {
        if let Ok(mut parsed) =
            serde_json::from_value::<crate::channel::ChannelQuirks>(quirks.clone())
        {
            // 敏感头被脱敏成 `****` 后原样提交回来：保留原值
            for (name, value) in parsed.headers.iter_mut() {
                if value == "****" {
                    if let Some(original) = ch.quirks.headers.get(name) {
                        *value = original.clone();
                    }
                }
            }
            if parsed.image_generation_sizes.is_none() {
                parsed.image_generation_sizes = ch.quirks.image_generation_sizes.clone();
            }
            ch.quirks = parsed;
            super::validate_protocol_quirks(Some(&ch.quirks))
                .map_err(|msg| error_response(&msg, StatusCode::BAD_REQUEST))?;
        } else if quirks.get("image_generation_sizes").is_some() {
            return Err(error_response(
                "invalid image generation size declarations",
                StatusCode::BAD_REQUEST,
            ));
        }
    }
    // 余额方案：只认合法值，未知值按空（= 回落 OpenAI 计费端点）
    if let Some(scheme) = body.get("balance_scheme").and_then(|v| v.as_str()) {
        let trimmed = scheme.trim();
        ch.balance_scheme = if crate::channel::balance::SCHEMES.contains(&trimmed) {
            trimmed.to_string()
        } else {
            String::new()
        };
    }
    // #32 PR2：渠道型周期余额查询间隔。三态语义与「不能和式取值」的理由见 `apply_interval_patch`。
    // `balance_last_query_at` / `balance_last_error` 是巡检写回的**运行态**，刻意**不接受 PATCH 写入**
    // （写了等于造假：界面显示一次从未发生过的查询）。
    apply_interval_patch(
        &mut ch.balance_query_interval_secs,
        body.get("balance_query_interval_secs"),
    );

    if ch.base_url != previous_image_endpoint.0
        || ch.channel_type != previous_image_endpoint.1
        || ch.quirks.url_suffix != previous_image_endpoint.2
    {
        ch.quirks.image_generation_sizes = None;
    }
    super::validate_image_generation_sizes(&ch)
        .map_err(|msg| error_response(msg, StatusCode::BAD_REQUEST))?;
    match state.channel_store.update(&id, ch) {
        Ok(c) => Ok(Json(
            serde_json::json!({ "success": true, "data": mask_channel(&c, None) }),
        )),
        Err(e) => Err(error_response(
            &format!("Failed to patch channel: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

pub async fn handle_test_channel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    if matches!(
        ch.channel_type,
        crate::channel::ChannelType::Account | crate::channel::ChannelType::Plugin
    ) {
        return Err(error_response(
            "账号型/插件型渠道已下线，无法测试",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 单渠道测试端点允许写副作用（记认证失败的 Key 冷却）。
    let started_at = chrono::Utc::now().timestamp();
    let result = state.channel_store.test_recording(&ch).await;
    // 排序按开始时间，不让先开始、后完成的探测覆盖新结果。
    state
        .channel_store
        .save_test_result(&ch, started_at, result.latency_ms);
    if result.success {
        state.channel_store.mark_healthy(&id);
    } else {
        // 排障原文（未脱敏）留调用方日志；mark_unhealthy 落库前已 sanitize。
        tracing::warn!("channel test failed for {id}: {}", result.message);
        if ch.api_keys.is_empty() {
            // legacy / 无 Key 渠道：保持历史行为（失败即停用）。
            state
                .channel_store
                .mark_unhealthy(&id, result.message.clone());
        } else {
            // 多 Key 渠道：全部 Key 失败也**不自动停用**——否则一把坏 Key 会让
            // 整条渠道永久 disabled、prober 不再探活自愈。只记脱敏后的
            // last_error，渠道保持 enabled。
            state
                .channel_store
                .record_test_failure(&id, &result.message);
        }
    }
    Ok(Json(serde_json::json!({ "success": true, "data": result })))
}

/// POST /api/channels/:id/keys/:key_id/reveal — 查看某把 Key 的完整明文。
///
/// 仅管理员；`key_id` 为真实 Key id 或字面量 `legacy`（渠道 legacy `api_key`）。
/// 明文**只出现在本次响应体**：不写审计/日志、不进列表/详情响应；POST 不走缓存。
pub async fn handle_reveal_channel_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, key_id)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<Value>), (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    let key = if key_id == "legacy" {
        if ch.api_key.is_empty() {
            return Err(error_response("Key not found", StatusCode::NOT_FOUND));
        }
        ch.decode_api_key()
    } else {
        let k = ch
            .key_by_id(&key_id)
            .ok_or_else(|| error_response("Key not found", StatusCode::NOT_FOUND))?;
        ch.decode_key(k)
    };
    // 审计只记渠道/Key id，**绝不**把明文写进审计或日志。
    let admin_id = admin_id_from_session(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "reveal_channel_key",
        &format!("id={id} key_id={key_id}"),
        None,
        None,
    );
    Ok((
        {
            // 防御纵深：即使有人把 POST 塞进缓存层，也明确禁止缓存明文 Key。
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("no-store"),
            );
            resp_headers
        },
        Json(serde_json::json!({ "success": true, "data": { "id": key_id, "key": key } })),
    ))
}

/// 查询渠道上游真实余额（GET /api/channels/:id/balance）。
///
/// 按渠道记录的 `balance_scheme` 分派（见 `channel::balance`）：空方案回落
/// OpenAI 计费端点（历史行为）；预置供应商卡片写入方案后可查 DeepSeek /
/// NewAPI / 智谱 / 商汤 / OpenCode 等。查询成功后写回渠道记录，前端表格即显示。
pub async fn handle_get_channel_balance(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let ch = state
        .channel_store
        .get(&id)
        .ok_or_else(|| error_response("Channel not found", StatusCode::NOT_FOUND))?;
    // 账号型渠道（存量类型）没有渠道级凭证：账号池已删除，无从查询
    if matches!(
        ch.channel_type,
        crate::channel::ChannelType::Account | crate::channel::ChannelType::Plugin
    ) {
        return Err(error_response(
            "账号型/插件型渠道已下线，无渠道级凭证可查余额",
            StatusCode::BAD_REQUEST,
        ));
    }
    let started = chrono::Utc::now().timestamp();
    let outcome = state
        .channel_store
        .query_balance(&ch, &state.http_client)
        .await;
    state
        .channel_store
        .record_balance_observation(&ch, started, outcome.clone());
    match outcome {
        Ok(reading) => Ok(Json(serde_json::json!({
            "success": true,
            "data": {
                "balance": reading.available,
                "credit": null,
                "unit": reading.unit,
                "wallets": reading.wallets,
                "scheme": ch.balance_scheme,
            }
        }))),
        Err(message) => Err(error_response(&message, StatusCode::BAD_GATEWAY)),
    }
}

/// 「获取模型」的目标解析（**纯函数**，SPEC §6.4）。
///
/// body 显式值优先；空则回落存储渠道；两者都给不出 `channel_type` 时拒绝 ——
/// 不让空串流进 [`ChannelType::from_str_lossy`] 的 `_ => Cloudflare` 兜底（那正是
/// 线上「获取模型」400/68 字节事故的放大器）。`Err` 文案直接作为 400 的 message。
///
/// 抽成纯函数是为了能在单测里钉住根因回归（axum handler 不好测，见 SPEC §6.4）。
fn resolve_fetch_target(
    body_channel_type: &str,
    body_base_url: &str,
    stored: Option<&Channel>,
) -> Result<(ChannelType, String), &'static str> {
    let channel_type = if !body_channel_type.trim().is_empty() {
        ChannelType::from_str_lossy(body_channel_type)
    } else if let Some(channel) = stored {
        channel.channel_type
    } else {
        return Err("channel_type is required");
    };
    let base_url = if !body_base_url.trim().is_empty() {
        body_base_url.to_string()
    } else {
        stored
            .map(|channel| channel.base_url.clone())
            .unwrap_or_default()
    };
    Ok((channel_type, base_url))
}

/// `POST /api/custom-providers/fetch-models`（A2A v3.7.6 契约）：服务端代拉上游模型清单预览。
///
/// 与 `/api/channels/fetch_models` 的关键差别：**从不落库**（不写 `discovered_models`、
/// 不写模型启停 seed、不清理失效映射），与 A2A「拉回来并进编辑副本、用户确认后再保存」两步式一致。
/// body：`{providerId}`（AIGX 对应渠道 id，不存在 404）或纯草稿 `{baseUrl, apiKey, channelType|type, protocol, headers, noAuth, quirks}`。
/// 成功响应 `{success: true, data: {models, count}}`；上游失败错误文案携带脱敏后的原始响应证据。
pub async fn handle_fetch_custom_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let text_field = |name: &str| {
        body.get(name)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string()
    };
    let provider_id = text_field("providerId");
    let stored_channel = if !provider_id.is_empty() {
        Some(state.channel_store.get(&provider_id).ok_or_else(|| {
            error_response(
                &format!("自定义提供商不存在: {provider_id}"),
                StatusCode::NOT_FOUND,
            )
        })?)
    } else if !text_field("channelId").is_empty() || !text_field("channel_id").is_empty() {
        let cid = if text_field("channelId").is_empty() {
            text_field("channel_id")
        } else {
            text_field("channelId")
        };
        state.channel_store.get(&cid)
    } else {
        None
    };
    let no_auth = body.get("noAuth").and_then(Value::as_bool).unwrap_or(false)
        || body
            .get("no_auth")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let api_key = if no_auth {
        String::new()
    } else if !text_field("apiKey").is_empty() {
        text_field("apiKey")
    } else if !text_field("api_key").is_empty() {
        text_field("api_key")
    } else {
        stored_channel
            .as_ref()
            .map(crate::api::openai::first_usable_key)
            .unwrap_or_default()
    };
    let draft_type = draft_channel_type_hint(
        &text_field("channel_type"),
        Some(&text_field("channelType")),
        body.get("protocol").and_then(Value::as_str),
    );
    let draft_type = if draft_type.is_empty() {
        draft_channel_type_hint(
            "",
            Some(&text_field("type")),
            body.get("protocol").and_then(Value::as_str),
        )
    } else {
        draft_type
    };
    let base_body = text_field("baseUrl");
    let base_url = if base_body.is_empty() {
        text_field("base_url")
    } else {
        base_body
    };
    let (channel_type, base_url) =
        resolve_fetch_target(&draft_type, &base_url, stored_channel.as_ref())
            .map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;
    if !base_url.trim().is_empty() {
        if let Err(rej) =
            crate::net_guard::validate_outbound_url(&base_url, config.usage.allow_internal_upstream)
        {
            return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
        }
    }
    let mut quirks = body
        .get("quirks")
        .and_then(|q| serde_json::from_value::<crate::channel::ChannelQuirks>(q.clone()).ok())
        .or_else(|| stored_channel.as_ref().map(|ch| ch.quirks.clone()))
        .unwrap_or_default();
    if let Some(extra) = body.get("headers").and_then(Value::as_object) {
        for (name, value) in extra {
            let name = name.trim();
            if name.is_empty() || value.is_null() {
                continue;
            }
            if let Some(text) = value.as_str() {
                quirks.headers.insert(name.to_string(), text.to_string());
            }
        }
    }
    let (url, models) =
        fetch_upstream_models(&state, channel_type, &base_url, &api_key, &quirks).await?;
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "url": url, "models": models, "count": models.len() }
    })))
}

pub async fn handle_fetch_channel_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<FetchModelsRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;

    // 支持逗号分隔的多渠道 ID（批量拉取）；逐个 trim 后再查/写，
    // 否则 `"ch1, ch2"` 里带空格的 ID 会静默查不到。
    let ids: Vec<&str> = body
        .channel_id
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .collect();
    // 存储渠道兜底源（批量拉取取首个 id）：body 里空着的字段从这里补齐。
    let stored_channel = ids.first().and_then(|cid| state.channel_store.get(cid));

    let no_auth = body.no_auth.unwrap_or(false);
    // 密钥：body 明文优先，空则从存储渠道解码；no_auth=true 强制置空。
    let api_key = if no_auth {
        String::new()
    } else if !body.api_key.is_empty() {
        body.api_key.clone()
    } else {
        stored_channel
            .as_ref()
            .map(crate::api::openai::first_usable_key)
            .unwrap_or_default()
    };
    // 类型 / 地址：body 显式值优先，空则从存储渠道兜底；两者都给不出类型则 400
    // （`resolve_fetch_target` 的单测是本事故的根因回归护栏，见 SPEC §6.4）。
    let draft_type = draft_channel_type_hint(
        &body.channel_type,
        body.type_hint.as_deref(),
        body.protocol.as_deref(),
    );
    let (channel_type, base_url) =
        resolve_fetch_target(&draft_type, &body.base_url, stored_channel.as_ref())
            .map_err(|message| error_response(message, StatusCode::BAD_REQUEST))?;

    // SSRF 防护（#17-① 收口）：本端点接受 body 任意 base_url 且会真实发起
    // 上游请求——是六面里最后一个没盖住的入口（渠道 save 时校验过，但这里
    // 的 body.base_url 可绕过渠道存储直连任意内网地址）。与新增/更新渠道
    // 同口径：默认拒绝内网/环回/元数据，allow_internal_upstream 显式放行。
    // **兜底后的地址同样要过守卫**（不能因从存储渠道兜底就绕过 SSRF 防护）。
    if !base_url.trim().is_empty() {
        if let Err(rej) =
            crate::net_guard::validate_outbound_url(&base_url, config.usage.allow_internal_upstream)
        {
            return Err(error_response(&rej.message(), StatusCode::BAD_REQUEST));
        }
    }

    let quirks = if let Some(override_quirks) = &body.quirks {
        match &stored_channel {
            Some(ch) => {
                let mut merged = override_quirks.clone();
                for (name, value) in merged.headers.iter_mut() {
                    if value == "****" {
                        if let Some(original) = ch.quirks.headers.get(name) {
                            *value = original.clone();
                        }
                    }
                }
                if merged.image_generation_sizes.is_none() {
                    merged.image_generation_sizes = ch.quirks.image_generation_sizes.clone();
                }
                merged
            }
            None => override_quirks.clone(),
        }
    } else {
        stored_channel
            .as_ref()
            .map(|ch| ch.quirks.clone())
            .unwrap_or_default()
    };
    let mut quirks = quirks;
    if let Some(extra) = &body.headers {
        for (name, value) in extra {
            let name = name.trim();
            if name.is_empty() || value.is_null() {
                continue;
            }
            if let Some(text) = value.as_str() {
                quirks.headers.insert(name.to_string(), text.to_string());
            }
        }
    }
    let (url, models) = if !no_auth
        && body.api_key.is_empty()
        && stored_channel
            .as_ref()
            .is_some_and(|c| !c.api_keys.is_empty())
    {
        // 多 Key 渠道且请求未显式给 key：按候选顺序最多试 5 把（任一成功即停）。
        // 认证类失败对该 Key 记短冷却，避免后续继续撞坏 Key；全部失败返回最后一个错误。
        let cid = ids.first().copied().unwrap_or("");
        let candidates = stored_channel
            .as_ref()
            .map(|c| c.key_candidates())
            .unwrap_or_default();
        let mut ok = None;
        let mut last_err = None;
        for (key_id, plain) in candidates.iter().take(5) {
            match fetch_upstream_models(&state, channel_type, &base_url, plain, &quirks).await {
                Ok(v) => {
                    ok = Some(v);
                    break;
                }
                Err(e) => {
                    let attempted = stored_channel.as_ref().and_then(|ch| ch.key_by_id(key_id));
                    if let Some(attempted) =
                        attempted.filter(|_| !cid.is_empty() && is_fetch_auth_failure(&e))
                    {
                        let until = chrono::Utc::now().timestamp() + 60;
                        let msg = serde_json::to_string(&*e.1).unwrap_or_default();
                        state
                            .channel_store
                            .record_key_failure(cid, attempted, &msg, Some(until));
                    }
                    last_err = Some(e);
                }
            }
        }
        match (ok, last_err) {
            (Some(v), _) => v,
            (None, Some(e)) => return Err(e),
            (None, None) => {
                return Err(error_response(
                    "渠道没有可用的 API Key",
                    StatusCode::BAD_REQUEST,
                ))
            }
        }
    } else {
        fetch_upstream_models(&state, channel_type, &base_url, &api_key, &quirks).await?
    };

    // 草稿预览（未传有效 channel_id）只回上游清单，不落 discovered 快照、
    // 不写模型启停规则、不清全局失效映射。
    let has_channel_id = !ids.is_empty();
    if has_channel_id {
        for cid in &ids {
            if state.channel_store.get(cid).is_some() {
                if let Err(e) = state
                    .channel_store
                    .save_discovered_models(cid, models.clone())
                {
                    tracing::error!("Failed to persist discovered models for channel {cid}: {e}");
                }
            }
        }
    }
    // 新模型自动启用开关（v3.7.5）：关闭时把本次首次发现的模型登记进 disabled，
    // 已见过的模型保持原启停；开启时仅登记 seen，不改启停。
    if has_channel_id && !models.is_empty() {
        let seed_provider = if channel_type == crate::channel::ChannelType::Plugin {
            stored_channel
                .as_ref()
                .map(|c| c.plugin_provider.as_str())
                .filter(|p| !p.is_empty())
                .unwrap_or_else(|| channel_type.as_str())
        } else {
            channel_type.as_str()
        };
        if let Err(e) = state
            .model_rules
            .seed_new_catalog_models(seed_provider, &models)
        {
            tracing::warn!("Failed to seed new catalog models for {seed_provider}: {e}");
        }
    }

    // ── 失效映射自动清理（与账号池目录同步同一条链，三重闸门）────────
    // 1. 请求方显式允许（cleanup，缺省 true）且非草稿预览（有 channel_id）；
    // 2. 本轮**真实回源**拿到非空目录（fetch_upstream_models 失败在前面
    //    已经 Err 返回，能走到这里就是回源成功）；
    // 3. 存活集非空（冷启动态不清）。
    // 前端 ModelManage 已消费 removed_mappings 字段，此前后端缺省 0。
    let mut removed_mappings: Vec<(String, String)> = Vec::new();
    let cleanup_ran = has_channel_id && body.cleanup && !models.is_empty();
    if cleanup_ran {
        // 存活集（宁可漏删不可误删）：本轮目录 ∪ 启用渠道声明的模型 ∪ 渠道成本价
        // key ∪ 定价表 ∪ 自定义模型 ∪ 现有映射的 target（链式中间名被别的别名引用）。
        let mut alive: std::collections::HashSet<String> = models.iter().cloned().collect();
        for ch in state.channel_store.list() {
            if !ch.is_enabled() {
                continue;
            }
            for m in ch.effective_models() {
                alive.insert(m.clone());
            }
            for name in ch.cost_pricing.keys() {
                alive.insert(name.clone());
            }
        }
        for price in state.pricing_store.list_prices() {
            alive.insert(price.model_name);
        }
        for entry in state.model_mapper.custom_models() {
            alive.insert(entry.id);
        }
        for target in state.model_mapper.all_mappings().into_values() {
            alive.insert(target);
        }
        if !alive.is_empty() {
            match state.model_mapper.prune_stale_mappings(&alive) {
                Ok(removed) if !removed.is_empty() => {
                    tracing::info!(
                        "渠道模型拉取后自动清理失效映射：{} 条 → {:?}",
                        removed.len(),
                        removed
                            .iter()
                            .map(|(a, t)| format!("{a}→{t}"))
                            .collect::<Vec<_>>()
                    );
                    removed_mappings = removed;
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::error!("失效映射清理落盘失败：{e}");
                }
            }
        }
    }

    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "url": url,
            "models": models,
            "count": models.len(),
            // 自动清理结果（前端「获取模型」弹窗展示；cleanup_ran=false 表示闸门未通过）
            "removed_mappings": removed_mappings
                .iter()
                .map(|(alias, target)| serde_json::json!({ "alias": alias, "target": target }))
                .collect::<Vec<_>>(),
            "removed_mapping_count": removed_mappings.len(),
            "cleanup_ran": cleanup_ran,
        }
    })))
}

/// Gemini 模型发现的最大翻页数（每页 pageSize=1000 → 至多 2 万条；防死循环）。
pub(crate) const GEMINI_MODELS_MAX_PAGES: usize = 20;

/// 解析一页 Gemini `GET /models` 响应：返回 `(模型名列表, 下一页 token)`。
///
/// - 去掉 `models/` 前缀（与数据面上游写名一致）；
/// - `supportedGenerationMethods` 存在时只收 `generateContent`（embedding/
///   aqa 等不能用于 chat）；字段缺失保守收录（旧端点/聚合代理可能不返回）；
/// - `nextPageToken` 空串视为没有下一页（Google 分页协议）。
pub(crate) fn parse_gemini_models_page(json: &serde_json::Value) -> (Vec<String>, Option<String>) {
    let mut models = Vec::new();
    if let Some(items) = json.get("models").and_then(|m| m.as_array()) {
        for item in items {
            let Some(name) = item.get("name").and_then(|n| n.as_str()) else {
                continue;
            };
            if let Some(methods) = item
                .get("supportedGenerationMethods")
                .and_then(|m| m.as_array())
            {
                let supports_chat = methods
                    .iter()
                    .any(|m| m.as_str() == Some("generateContent"));
                if !supports_chat {
                    continue;
                }
            }
            models.push(name.strip_prefix("models/").unwrap_or(name).to_string());
        }
    }
    let next = json
        .get("nextPageToken")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    (models, next)
}

fn parse_openai_model_ids(json: &Value) -> Option<Vec<String>> {
    if json.get("error").is_some_and(|error| !error.is_null()) {
        return None;
    }
    let entries = json.get("data")?.as_array()?;
    let mut seen = std::collections::HashSet::new();
    let models: Vec<String> = entries
        .iter()
        .filter_map(|model| model.get("id")?.as_str())
        .filter(|id| !id.trim().is_empty() && seen.insert(id.to_ascii_lowercase()))
        .map(str::to_owned)
        .collect();
    (entries.is_empty() || !models.is_empty()).then_some(models)
}

/// 拉取上游模型列表（按渠道类型走对应协议）。
///
/// 抽自 `handle_fetch_channel_models` 供 `handle_available_models` 懒加载复用：
/// 当渠道 `models` 与 `discovered_models` 均为空时，聊天页 /api/models/available
/// 会调此函数主动发现上游模型，写回 `discovered_models` 缓存，避免"留空=全部"
/// 渠道在聊天页一个模型都拉不到。
///
/// 返回 `(url, models)` 或 `Err(error_response)`。
pub async fn fetch_upstream_models(
    state: &AppState,
    channel_type: ChannelType,
    base_url: &str,
    api_key: &str,
    quirks: &crate::channel::ChannelQuirks,
) -> Result<(String, Vec<String>), (StatusCode, Json<Value>)> {
    // 复用 AppState 共享 http_client，避免每次新建 Client（连接池复用 + 减少开销）
    let client = state.http_client.clone();
    let fetch_secrets = crate::api::admin::model_fetch_evidence::collect_model_fetch_secrets(
        api_key,
        &quirks.headers,
    );
    let (url, models) = match channel_type {
        crate::channel::ChannelType::OpenaiCompatible => {
            let raw_base = base_url.trim().trim_end_matches('/');
            if raw_base.is_empty() {
                return Err(error_response(
                    "base_url is required",
                    StatusCode::BAD_REQUEST,
                ));
            }
            // 与数据面（bridge::openai）同规则归一化：裸 host 自动补 /v1，
            // 否则 cf-ai-gw 这类 SPA 站点 /models 命中 fallback 返回 200 HTML，
            // 永远走不到 404 回退，模型拉取误报"non-JSON response"。
            let base = crate::bridge::openai::normalize_base_url(raw_base.to_string());
            let mut url = quirks.append_suffix(&format!("{base}/models"));
            let mut req = quirks.apply_headers(client.get(&url).bearer_auth(api_key));
            // 部分上游（如 OpenRouter /api 前缀）要求额外 /v1，若 /models 404 再试
            let resp = req.send().await;
            let resp = match resp {
                Ok(r) if r.status().as_u16() == 404 => {
                    url = quirks.append_suffix(&format!("{raw_base}/v1/models"));
                    req = quirks.apply_headers(client.get(&url).bearer_auth(api_key));
                    req.send().await.map_err(|e| {
                        error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                    })?
                }
                Ok(r) => r,
                Err(e) => {
                    return Err(error_response(
                        &format!("Request failed: {e}"),
                        StatusCode::BAD_GATEWAY,
                    ));
                }
            };
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let text = crate::net_guard::read_text_bounded(resp, 8 * 1024 * 1024)
                .await
                .unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(upstream_fetch_error(
                    StatusCode::BAD_REQUEST,
                    format!("Auth failed: HTTP {status} (invalid api key?)"),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(upstream_fetch_error(
                    StatusCode::BAD_GATEWAY,
                    format!("Upstream returned HTTP {status}"),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                upstream_fetch_error(
                    StatusCode::BAD_GATEWAY,
                    "Upstream returned non-JSON response".to_string(),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                )
            })?;
            let models = parse_openai_model_ids(&json).ok_or_else(|| {
                upstream_fetch_error(
                    StatusCode::BAD_GATEWAY,
                    "Invalid upstream model list: expected data[].id".to_string(),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                )
            })?;
            (url, models)
        }
        crate::channel::ChannelType::Anthropic => {
            let base = base_url.trim().trim_end_matches('/');
            if base.is_empty() {
                return Err(error_response(
                    "base_url is required",
                    StatusCode::BAD_REQUEST,
                ));
            }
            let url = quirks.append_suffix(&format!("{base}/v1/models"));
            let resp = quirks
                .apply_headers(
                    client
                        .get(&url)
                        .header("x-api-key", api_key)
                        .header("anthropic-version", "2023-06-01"),
                )
                .send()
                .await
                .map_err(|e| {
                    error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                })?;
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let text = crate::net_guard::read_text_bounded(resp, 8 * 1024 * 1024)
                .await
                .unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(upstream_fetch_error(
                    StatusCode::BAD_REQUEST,
                    format!("Auth failed: HTTP {status} (invalid api key?)"),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(upstream_fetch_error(
                    StatusCode::BAD_GATEWAY,
                    format!("Upstream returned HTTP {status}"),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                upstream_fetch_error(
                    StatusCode::BAD_GATEWAY,
                    "Upstream returned non-JSON response".to_string(),
                    &text,
                    status,
                    &content_type,
                    &fetch_secrets,
                )
            })?;
            let models: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Cloudflare => {
            // Cloudflare 渠道：走 cf-ai-gw Worker（Binding 架构）
            let worker_url = if !base_url.trim().is_empty() {
                base_url.trim().trim_end_matches('/').to_string()
            } else {
                state
                    .config_manager
                    .get()
                    .await
                    .cf_binding_url
                    .trim()
                    .trim_end_matches('/')
                    .to_string()
            };
            let url = format!("{worker_url}/v1/models");
            // P2-7：空凭证不发匿名网络请求（与 `CfApiClient` 的空 key 闸同一
            // 承诺）。默认部署下匿名 GET 只会得到误导性的 "Auth failed: 401"。
            if api_key.trim().is_empty()
                && !state.config_manager.get().await.cf_binding_allow_anonymous
            {
                return Err(error_response(
                    "Cloudflare Worker credential is empty: configure the channel API Key, \
                     or explicitly enable cf_binding_allow_anonymous",
                    StatusCode::BAD_REQUEST,
                ));
            }
            let mut req = client.get(&url);
            if !api_key.is_empty() {
                req = req.bearer_auth(api_key);
            }
            let resp = req.send().await.map_err(|e| {
                error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
            })?;
            let status = resp.status().as_u16();
            let text = crate::net_guard::read_text_bounded(resp, 8 * 1024 * 1024)
                .await
                .unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid api key?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("data")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Gemini => {
            // Google Gemini 模型发现：GET {base_url}/models，用 x-goog-api-key 鉴权
            // 响应格式：{models: [{name: "models/gemini-pro", ...}], nextPageToken?}
            //
            // 审计 P2-5：Google discovery 默认每页 50 条，不翻页会把
            // preview/别名模型误判成「不存在」。这里 pageSize=1000 + pageToken
            // 循环，页数有上限并记录截断（「未列出」≠「不存在」）。
            let base = base_url.trim().trim_end_matches('/');
            let base = if base.is_empty() {
                "https://generativelanguage.googleapis.com/v1beta"
            } else {
                base
            };
            let mut models: Vec<String> = Vec::new();
            let mut page_token: Option<String> = None;
            let mut page = 0usize;
            let mut last_url: String;
            loop {
                page += 1;
                last_url = format!("{base}/models?pageSize=1000");
                if let Some(token) = &page_token {
                    let encoded: String =
                        url::form_urlencoded::byte_serialize(token.as_bytes()).collect();
                    last_url.push_str("&pageToken=");
                    last_url.push_str(&encoded);
                }
                let resp = client
                    .get(&last_url)
                    .header("x-goog-api-key", api_key)
                    .send()
                    .await
                    .map_err(|e| {
                        error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                    })?;
                let status = resp.status().as_u16();
                let text = crate::net_guard::read_text_bounded(resp, 8 * 1024 * 1024)
                    .await
                    .unwrap_or_default();
                if status == 401 || status == 403 {
                    return Err(error_response(
                        &format!("Auth failed: HTTP {status} (invalid api key?)"),
                        StatusCode::BAD_REQUEST,
                    ));
                }
                if !(200..300).contains(&status) {
                    return Err(error_response(
                        &format!("Upstream returned HTTP {status}"),
                        StatusCode::BAD_GATEWAY,
                    ));
                }
                let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                    error_response(
                        "Upstream returned non-JSON response",
                        StatusCode::BAD_GATEWAY,
                    )
                })?;
                let (page_models, next) = parse_gemini_models_page(&json);
                models.extend(page_models);
                if page >= GEMINI_MODELS_MAX_PAGES {
                    if next.is_some() {
                        tracing::warn!(
                            "Gemini model discovery truncated after {page} pages \
                             (pageSize=1000); raise GEMINI_MODELS_MAX_PAGES if needed"
                        );
                    }
                    break;
                }
                match next {
                    Some(token) => page_token = Some(token),
                    None => break,
                }
            }
            (last_url, models)
        }
        crate::channel::ChannelType::Vertex => {
            // Vertex AI：服务账号 JSON → OAuth，再列 publisher models。
            // 端点：GET {api_base}/publishers/google/models?pageSize=100
            // 响应：{publisherModels: [{name: "publishers/google/models/gemini-2.5-flash", ...}]}
            let creds =
                crate::bridge::vertex_auth::parse_service_account(api_key).map_err(|e| {
                    error_response(&format!("Vertex 渠道：{e}"), StatusCode::BAD_REQUEST)
                })?;
            let project = if quirks.vertex_project.trim().is_empty() {
                creds.project_id.trim().to_string()
            } else {
                quirks.vertex_project.trim().to_string()
            };
            if project.is_empty() {
                return Err(error_response(
                    "Vertex 渠道需要 Project ID（表单或服务账号 JSON 的 project_id）",
                    StatusCode::BAD_REQUEST,
                ));
            }
            let token = crate::bridge::vertex_auth::access_token(&creds, &client)
                .await
                .map_err(|e| error_response(&e, StatusCode::BAD_GATEWAY))?;
            let base =
                crate::bridge::vertex_auth::api_base(base_url, &project, &quirks.vertex_location);
            let url = format!("{base}/publishers/google/models?pageSize=100");
            let resp = client
                .get(&url)
                .bearer_auth(&token)
                .header("x-goog-user-project", &project)
                .send()
                .await
                .map_err(|e| {
                    error_response(&format!("Request failed: {e}"), StatusCode::BAD_GATEWAY)
                })?;
            let status = resp.status().as_u16();
            let text = crate::net_guard::read_text_bounded(resp, 8 * 1024 * 1024)
                .await
                .unwrap_or_default();
            if status == 401 || status == 403 {
                return Err(error_response(
                    &format!("Auth failed: HTTP {status} (invalid service account / project?)"),
                    StatusCode::BAD_REQUEST,
                ));
            }
            if !(200..300).contains(&status) {
                return Err(error_response(
                    &format!("Upstream returned HTTP {status}"),
                    StatusCode::BAD_GATEWAY,
                ));
            }
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| {
                error_response(
                    "Upstream returned non-JSON response",
                    StatusCode::BAD_GATEWAY,
                )
            })?;
            let models: Vec<String> = json
                .get("publisherModels")
                .and_then(|d| d.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            m.get("name").and_then(|n| n.as_str()).map(|s| {
                                s.rsplit_once("/models/")
                                    .map(|(_, model)| model.to_string())
                                    .unwrap_or_else(|| s.to_string())
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            (url, models)
        }
        crate::channel::ChannelType::Zai => {
            // 智谱 AI（Z.AI）模型发现：智谱 AI 无公开 models 列表端点，
            // 返回常见 GLM 模型作为候选列表（管理员可手动调整）。
            let base = base_url.trim().trim_end_matches('/');
            let base = if base.is_empty() {
                "https://api.z.ai/api/v2"
            } else {
                base
            };
            let url = format!("{base}/models");
            // 智谱 AI 常见模型列表（无上游 API 可拉取，硬编码候选）
            let models: Vec<String> = vec![
                "glm-4-plus".to_string(),
                "glm-4-flash".to_string(),
                "glm-4-long".to_string(),
                "glm-4-air".to_string(),
                "glm-4-airx".to_string(),
                "glm-5".to_string(),
            ];
            (url, models)
        }
        crate::channel::ChannelType::Account | crate::channel::ChannelType::Plugin => {
            // 账号型/插件型渠道（存量类型）已下线：没有渠道级凭证可直拉，模型需手动声明
            return Err(error_response(
                "该渠道类型已下线，没有渠道级模型发现；请手动声明模型",
                StatusCode::BAD_REQUEST,
            ));
        }
    };
    Ok((url, models))
}

pub async fn handle_channel_health(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DashboardQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (from, to, from_ts) = resolve_window(q.days, q.start.as_deref(), q.end.as_deref());
    let to_ts_end = crate::api::admin::dashboard::date_start_ts(&to) + 86_400 - 1;
    let channels = state.channel_store.list();
    let mut by_channel: HashMap<String, (u64, u64, u64)> = HashMap::new();
    if state.log_store.daily.agg_available() {
        let rows = state.log_store.daily.load_range(&from, &to);
        for c in crate::log::daily_agg::merge_channels(&rows) {
            // channel_id=None 的流量归 __other__，无法 join 渠道表——跳过
            //（与现口径一致：现算路径本就只统计 Some(channel_id)）。
            if c.id == crate::log::daily_agg::OTHER {
                continue;
            }
            by_channel.insert(c.id, (c.count, c.successful, c.latency_sum));
        }
    } else {
        let logs = state.log_store.requests.list_all();
        for l in &logs {
            if l.created_at < from_ts || l.created_at > to_ts_end {
                continue;
            }
            if let Some(cid) = &l.channel_id {
                let entry = by_channel.entry(cid.clone()).or_insert((0, 0, 0));
                entry.0 += 1;
                if l.status_code < 400 {
                    entry.1 += 1;
                }
                entry.2 += l.latency_ms;
            }
        }
    }
    // 批次6：补充断路器状态与健康追踪快照（巡检同款信号源）
    let cb = state.channel_store.circuit_breaker();
    let data: Vec<Value> = channels
        .iter()
        .map(|ch| {
            let (total, success, total_latency) =
                by_channel.get(&ch.id).copied().unwrap_or((0, 0, 0));
            let success_rate = if total > 0 {
                (success as f64 / total as f64) * 100.0
            } else {
                0.0
            };
            let avg_latency = total_latency.checked_div(total).unwrap_or(0);
            let breaker = cb.get_state(&ch.id);
            let health = state
                .channel_store
                .health_tracker()
                .get_health(&ch.id)
                .map(|h| {
                    serde_json::json!({
                        "error_rate": h.overall_error_rate,
                        "avg_latency_ms": h.overall_avg_latency_ms,
                        "auth_ok": h.auth_ok,
                        "last_error": h.last_error,
                    })
                })
                .unwrap_or(serde_json::Value::Null);
            serde_json::json!({
                "id": ch.id,
                "name": ch.name,
                "status": ch.status,
                "last_error": ch.last_error,
                "total_requests": total,
                "success_rate": success_rate,
                "avg_latency_ms": avg_latency,
                "circuit_breaker": breaker,
                "health": health,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

/// POST /api/channels/:id/reset-circuit - 手动重置渠道断路器（管理面用）
pub async fn handle_reset_channel_circuit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if state.channel_store.get(&id).is_none() {
        return Err(error_response("Channel not found", StatusCode::NOT_FOUND));
    }
    state.channel_store.circuit_breaker().reset(&id);
    // 一并重置健康追踪状态，让渠道恢复后重新统计
    state.channel_store.health_tracker().reset(&id);
    // P0-1/P0-2 恢复阀：管理员 reset 同时清渠道冷却（余额长隔离存于冷却表）
    // 与模型级负缓存（404 隔离），否则坏状态只能等 TTL 自然过期。
    state.channel_store.clear_cooldown(&id);
    state.channel_store.clear_model_isolations(&id);
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "message": "Circuit breaker reset" }
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个最小可用的 `Channel`（只为 `resolve_fetch_target` 单测）。
    fn test_channel(channel_type: ChannelType, base_url: &str) -> Channel {
        Channel {
            id: "ch-test".to_string(),
            name: "测试渠道".to_string(),
            channel_type,
            base_url: base_url.to_string(),
            backup_base_urls: Vec::new(),
            api_key: String::new(),
            api_keys: Vec::new(),
            failure_policy: Default::default(),
            priority: 0,
            weight: 1,
            status: "enabled".to_string(),
            models: Vec::new(),
            model_mapping: HashMap::new(),
            cost_pricing: HashMap::new(),
            account_id: String::new(),
            plugin_provider: String::new(),
            response_time: None,
            test_time: None,
            balance: None,
            credit: None,
            quirks: Default::default(),
            balance_scheme: String::new(),
            balance_unit: String::new(),
            balance_query_interval_secs: None,
            balance_last_query_at: None,
            balance_order_observed_at: None,
            balance_last_error: None,
            last_error: None,
            last_used_at: None,
            saved_manual_models: Vec::new(),
            discovered_models: Vec::new(),
            created_at: 1,
            updated_at: 1,
        }
    }

    /// F5（审计 P2-5）：Gemini 发现分页解析——去 `models/` 前缀、
    /// 只收 `generateContent`、nextPageToken 透传；两页聚合结果 = 两页并集。
    #[test]
    fn parse_gemini_models_page_paginates_and_filters() {
        let page1 = serde_json::json!({
            "models": [
                {"name": "models/gemini-4-hydrogen",
                 "supportedGenerationMethods": ["generateContent", "countTokens"]},
                {"name": "models/text-embedding-004",
                 "supportedGenerationMethods": ["embedContent"]},
                {"name": "models/gemini-3.8-flash"}
            ],
            "nextPageToken": "page-2"
        });
        let (models, next) = super::parse_gemini_models_page(&page1);
        assert_eq!(models, vec!["gemini-4-hydrogen", "gemini-3.8-flash"]);
        assert_eq!(next.as_deref(), Some("page-2"));

        let page2 = serde_json::json!({
            "models": [{"name": "models/gemini-2.5-pro",
                        "supportedGenerationMethods": ["generateContent"]}]
        });
        let (models2, next2) = super::parse_gemini_models_page(&page2);
        assert_eq!(models2, vec!["gemini-2.5-pro"]);
        assert!(next2.is_none(), "无 nextPageToken = 最后一页");
        // 两页聚合（循环体在 fetch_upstream_models 里；这里钉住解析层）
        let mut all = models;
        all.extend(models2);
        assert_eq!(all.len(), 3);

        // 空串 token 视为没有下一页（Google 分页协议）；缺 models 字段容错为空
        let (empty, none) = super::parse_gemini_models_page(&serde_json::json!({
            "nextPageToken": "   "
        }));
        assert!(empty.is_empty());
        assert!(none.is_none());
    }

    /// SPEC §6.4 护栏①：body 的 type/base_url 都空 + stored 存在 → 取存储值。
    /// **这条就是「获取模型」400 事故的根因回归护栏。**
    #[test]
    fn append_discovery_preserves_explicit_allowlist_and_rejects_unknown_ids() {
        let mut ch = test_channel(ChannelType::OpenaiCompatible, "https://example.com");
        ch.status = "enabled".to_string();
        ch.models.clear();
        ch.discovered_models = vec!["gpt-example".to_string()];
        assert!(super::append_discovered_model(&mut ch, "gpt-example").is_err());
        ch.models.push("existing".to_string());
        assert!(super::append_discovered_model(&mut ch, "wrong").is_err());
        assert_eq!(
            super::append_discovered_model(&mut ch, "gpt-example"),
            Ok(true)
        );
        assert_eq!(
            super::append_discovered_model(&mut ch, "GPT-example"),
            Ok(false)
        );
        assert_eq!(
            ch.models,
            vec!["existing".to_string(), "gpt-example".to_string()]
        );
    }

    #[test]
    fn removing_models_preserves_discovery_and_requires_an_explicit_last_model_policy() {
        use super::{remove_allowlist_model, EmptyAllowlist, RemoveAllowlistModel};
        let mut ch = test_channel(ChannelType::OpenaiCompatible, "https://example.com");
        ch.status = "enabled".into();
        ch.models = vec!["first".into(), "LAST".into()];
        ch.discovered_models = vec!["first".into(), "LAST".into(), "not-whitelisted".into()];
        let remove = |model: &str, on_empty| RemoveAllowlistModel {
            model: model.into(),
            on_empty,
        };
        assert!(
            remove_allowlist_model(&mut ch, &remove("first", EmptyAllowlist::AllowAutomatic))
                .is_err()
        );
        assert_eq!(
            remove_allowlist_model(&mut ch, &remove("FIRST", EmptyAllowlist::Refuse)),
            Ok(true)
        );
        assert_eq!(
            remove_allowlist_model(&mut ch, &remove("first", EmptyAllowlist::Refuse)),
            Ok(false)
        );
        assert!(!ch.supports_model("first"));
        assert!(remove_allowlist_model(&mut ch, &remove("last", EmptyAllowlist::Refuse)).is_err());
        assert_eq!(ch.models, ["LAST"]);
        assert!(ch.is_enabled());
        let mut automatic = ch.clone();
        automatic.status = "disabled".into();
        assert!(remove_allowlist_model(
            &mut automatic,
            &remove("last", EmptyAllowlist::AllowAutomatic)
        )
        .is_err());
        assert_eq!(automatic.models, ["LAST"]);
        automatic.status = "enabled".into();
        assert_eq!(
            remove_allowlist_model(
                &mut automatic,
                &remove("last", EmptyAllowlist::AllowAutomatic)
            ),
            Ok(true)
        );
        assert!(automatic.is_enabled());
        assert_eq!(
            automatic.effective_models(),
            ["first", "LAST", "not-whitelisted"]
        );
        assert_eq!(
            remove_allowlist_model(&mut ch, &remove("last", EmptyAllowlist::DisableChannel)),
            Ok(true)
        );
        assert!(!ch.is_enabled());
        assert!(ch.models.is_empty());
        assert_eq!(ch.discovered_models, ["first", "LAST", "not-whitelisted"]);
    }

    fn scope_request(ch: &Channel, mode: ModelScopeMode, models: Vec<String>) -> ChangeModelScope {
        ChangeModelScope {
            mode,
            models,
            expected_models: ch.models.clone(),
            expected_discovered: ch.discovered_models.clone(),
            expected_backup: ch.saved_manual_models.clone(),
            expected_status: ch.status.clone(),
        }
    }

    #[test]
    fn model_scope_switches_once_and_preserves_live_candidates() {
        use std::sync::Arc;

        let directory = tempfile::tempdir().unwrap();
        let files =
            Arc::new(crate::storage::FileStore::open(directory.path().to_path_buf()).unwrap());
        let store = Arc::new(crate::channel::ChannelStore::new(files.clone()));
        let mut channel = test_channel(ChannelType::OpenaiCompatible, "https://example.com");
        channel.models = (0..7).map(|n| format!("model-{n}")).collect();
        channel.discovered_models = (0..53).map(|n| format!("model-{n}")).collect();
        channel
            .model_mapping
            .insert("alias".into(), "model-0".into());
        let channel = store.add(channel).unwrap();
        let id = &channel.id;
        let old = store.snapshot();
        let change = scope_request(&channel, ModelScopeMode::Automatic, Vec::new());

        let observer = {
            let store = store.clone();
            std::thread::spawn(move || {
                for _ in 0..256 {
                    let snapshot = store.snapshot();
                    let row = &snapshot[0];
                    assert!(row.models.len() == 7 || row.models.is_empty());
                    assert!(row.is_enabled());
                    assert_eq!(row.effective_models().first().unwrap(), "model-0");
                }
            })
        };
        let (automatic, changed) = store
            .edit_model_allowlist(id, |ch| change_model_scope(ch, &change))
            .unwrap();
        observer.join().unwrap();
        assert!(changed);
        assert_eq!(old[0].models, channel.models);
        assert!(automatic.models.is_empty());
        assert_eq!(automatic.saved_manual_models, channel.models);
        assert_eq!(automatic.model_mapping, channel.model_mapping);
        assert_eq!(automatic.discovered_models.len(), 53);
        assert!(automatic.is_enabled());
        assert!(store
            .edit_model_allowlist(id, |ch| change_model_scope(ch, &change))
            .is_err());

        let recovered = crate::channel::ChannelStore::new(files);
        let persisted = recovered.get(id).unwrap();
        assert_eq!(persisted.saved_manual_models, channel.models);
        let restore = scope_request(
            &persisted,
            ModelScopeMode::Manual,
            persisted.saved_manual_models.clone(),
        );
        let (manual, changed) = recovered
            .edit_model_allowlist(id, |ch| change_model_scope(ch, &restore))
            .unwrap();
        assert!(changed);
        assert_eq!(manual.models, channel.models);
    }

    #[test]
    fn model_scope_rejects_empty_discovery_stale_and_unknown_manual_selection() {
        let mut ch = test_channel(ChannelType::OpenaiCompatible, "https://example.com");
        ch.models = vec!["current".into()];
        let automatic = scope_request(&ch, ModelScopeMode::Automatic, Vec::new());
        assert!(change_model_scope(&mut ch, &automatic).is_err());
        ch.discovered_models = vec!["new".into()];
        assert!(change_model_scope(&mut ch, &automatic).is_err());
        let wrong = scope_request(&ch, ModelScopeMode::Manual, vec!["invented".into()]);
        assert!(change_model_scope(&mut ch, &wrong).is_err());
        assert_eq!(ch.models, ["current"]);
        assert!(ch.saved_manual_models.is_empty());
    }

    #[test]
    fn openai_model_ids_rejects_error_envelopes_and_deduplicates() {
        let parse = super::parse_openai_model_ids;
        assert!(parse(&serde_json::json!({"error":{"message":"quota"}})).is_none());
        assert!(parse(&serde_json::json!({"data":[{"name":"wrong-shape"}]})).is_none());
        assert_eq!(parse(&serde_json::json!({"data":[]})), Some(Vec::new()));
        assert_eq!(
            parse(
                &serde_json::json!({"data":[{"id":"gpt-example"},{"id":"GPT-example"},{"id":" "}]})
            ),
            Some(vec!["gpt-example".to_string()])
        );
    }

    #[test]
    fn resolve_fetch_target_falls_back_to_stored_channel() {
        let stored = test_channel(ChannelType::Anthropic, "https://stored.example.com");
        let (channel_type, base_url) =
            resolve_fetch_target("", "", Some(&stored)).expect("应从存储渠道兜底");
        assert_eq!(channel_type, ChannelType::Anthropic);
        assert_eq!(base_url, "https://stored.example.com");
    }

    /// SPEC §6.4 护栏②：都空 + stored 为 None → Err（边界闸，不再落 Cloudflare）。
    #[test]
    fn resolve_fetch_target_rejects_missing_channel_type() {
        assert_eq!(
            resolve_fetch_target("", "", None).err(),
            Some("channel_type is required")
        );
        // 空 body 类型、给了 base_url，但无 stored 类型来源 → 仍拒绝
        assert!(resolve_fetch_target("", "https://x.example.com", None).is_err());
    }

    /// SPEC §6.4 护栏③（**方向性**）：body 显式给值 → body 优先，不得被存储值
    /// 覆盖。body 与 stored 用**不同**的 type/url，写反了这两条断言就会失败。
    #[test]
    fn resolve_fetch_target_prefers_body_over_stored() {
        let stored = test_channel(ChannelType::Anthropic, "https://stored.example.com");
        let (channel_type, base_url) = resolve_fetch_target(
            "openai_compatible",
            "https://body.example.com",
            Some(&stored),
        )
        .expect("body 显式值应被采纳");
        // 若实现改成“存储优先”，这里会变成 Anthropic / stored.example.com
        assert_eq!(channel_type, ChannelType::OpenaiCompatible);
        assert_eq!(base_url, "https://body.example.com");
    }

    // ==== #32 PR2：渠道余额定频间隔的 PATCH 三态 ====

    /// 三态之「缺省」：请求体不带该键时，无论原值是设过还是关着，都不得改动。
    /// 钉的是 PATCH 的部分更新契约——改个渠道名不能顺手把定频关掉（也不能凭空打开）。
    #[test]
    fn interval_patch_absent_key_keeps_current_value() {
        let mut on = Some(600);
        apply_interval_patch(&mut on, None);
        assert_eq!(on, Some(600), "缺省键不得改动已设的间隔");

        let mut off = None;
        apply_interval_patch(&mut off, None);
        assert_eq!(off, None, "缺省键不得凭空打开定频");
    }

    /// 三态之「关闭」：显式 `null` 与 `0` 都要能把**已设的值**关掉。
    /// 这条就是 #32 的真实缺口：若写成 `body.get(..).and_then(as_u64)`，
    /// `null` 会被读成「缺省」⇒ 前端点「关闭」永远关不掉周期巡检。
    /// `0` 归一成关闭而非原样入库，否则界面把它读成「每 0 秒查一次」。
    #[test]
    fn interval_patch_null_and_zero_close_an_existing_interval() {
        for patch in [serde_json::Value::Null, serde_json::json!(0)] {
            let mut slot = Some(600);
            apply_interval_patch(&mut slot, Some(&patch));
            assert_eq!(slot, None, "关闭态必须落 None: {patch}");
        }
    }

    /// 三态之「设值」：正常值原样写入、超过 30 天夹到上限；
    /// 非法类型（字符串/负数/小数/对象/数组）一律忽略不改动——沿用本文件 `api_key`
    /// 三态臂的既有口径，不新增 400 语义（那属行为变化，不在 #32 面）。
    #[test]
    fn interval_patch_number_sets_and_ignores_bad_types() {
        let mut slot = None;
        apply_interval_patch(&mut slot, Some(&serde_json::json!(3600)));
        assert_eq!(slot, Some(3600));

        apply_interval_patch(&mut slot, Some(&serde_json::json!(30 * 86_400 + 999)));
        assert_eq!(slot, Some(30 * 86_400), "必须夹到 30 天上限");

        apply_interval_patch(&mut slot, Some(&serde_json::json!(u64::MAX)));
        assert_eq!(slot, Some(30 * 86_400), "极大值不得把下次查询推到永远");

        for bad in [
            serde_json::json!("3600"),
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!({ "secs": 60 }),
            serde_json::json!([60]),
        ] {
            apply_interval_patch(&mut slot, Some(&bad));
            assert_eq!(slot, Some(30 * 86_400), "非法类型不得改动原值: {bad}");
        }
    }

    /// 三态里最易塌缩的一对差异，钉成单点断言：同一份原值 `Some(600)`，
    /// 「不带键」与「显式 null」必须得出**不同**结果。
    /// 谁将来把三态"简化"成和式取值，这条先红（`interval_patch` 的函数文档写了为什么）。
    #[test]
    fn interval_patch_distinguishes_absent_from_explicit_null() {
        let mut kept = Some(600);
        apply_interval_patch(&mut kept, None);
        let mut closed = Some(600);
        apply_interval_patch(&mut closed, Some(&serde_json::Value::Null));
        assert_eq!(kept, Some(600), "不带键 ⇒ 保持");
        assert_eq!(closed, None, "显式 null ⇒ 关闭");
        assert_ne!(kept, closed, "两个状态塌成同一个就没法关定频了");
    }

    #[test]
    fn fetch_models_request_accepts_camel_case_and_no_auth() {
        let req: FetchModelsRequest = serde_json::from_value(serde_json::json!({
            "channelType": "openai_compatible",
            "baseUrl": "https://api.example.com/v1",
            "apiKey": "fixture-key",
            "channelId": "ch-1",
            "noAuth": true
        }))
        .unwrap();
        assert_eq!(req.channel_type, "openai_compatible");
        assert_eq!(req.base_url, "https://api.example.com/v1");
        assert_eq!(req.api_key, "fixture-key");
        assert_eq!(req.channel_id, "ch-1");
        assert_eq!(req.no_auth, Some(true));
        assert!(req.cleanup, "cleanup 缺省仍为 true");

        let snake: FetchModelsRequest = serde_json::from_value(serde_json::json!({
            "channel_type": "anthropic",
            "base_url": "https://api.anthropic.com",
            "cleanup": false
        }))
        .unwrap();
        assert_eq!(snake.channel_type, "anthropic");
        assert_eq!(snake.base_url, "https://api.anthropic.com");
        assert!(!snake.cleanup);
        assert_eq!(snake.no_auth, None);
    }

    #[test]
    fn draft_protocol_or_type_supplies_missing_channel_type() {
        assert_eq!(
            draft_channel_type_hint("", None, Some("openai")),
            "openai_compatible"
        );
        assert_eq!(
            draft_channel_type_hint("", Some("anthropic"), None),
            "anthropic"
        );
        assert_eq!(
            draft_channel_type_hint("gemini", Some("anthropic"), Some("openai")),
            "gemini"
        );
        assert_eq!(draft_channel_type_hint("", None, Some("bogus")), "");
        let parsed: FetchModelsRequest = serde_json::from_value(serde_json::json!({
            "protocol": "anthropic",
            "baseUrl": "https://api.anthropic.com",
            "apiKey": "k",
            "noAuth": false,
            "headers": { "x-custom": "1", "Authorization": "Bearer draft-secret" }
        }))
        .unwrap();
        assert_eq!(parsed.type_hint, None);
        assert_eq!(parsed.protocol.as_deref(), Some("anthropic"));
        assert_eq!(
            parsed
                .headers
                .as_ref()
                .and_then(|m| m.get("x-custom"))
                .and_then(Value::as_str),
            Some("1")
        );
        assert_eq!(
            draft_channel_type_hint(
                &parsed.channel_type,
                parsed.type_hint.as_deref(),
                parsed.protocol.as_deref()
            ),
            "anthropic"
        );
    }
}
