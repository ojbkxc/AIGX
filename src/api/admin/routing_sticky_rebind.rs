//! 会话粘滞「可改绑候选」与「强制改绑」（对照 Agent2API v3.7.4
//! `routing_workspace::{get_sticky_candidates, rebind_sticky}`）。
//!
//! AIGX 的粘滞是 `(session_id, model) → channel_id` 的内存亲和缓存
//! （`channel::affinity::AffinityCache`），本模块提供管理面：
//!
//! - `GET  /api/routing/sticky/candidates?id=<session␟model>`：列出可改绑的渠道候选
//!   （与原请求同一租户 / 同一模型 / 渠道资格判定），并给出当前绑定版本；
//! - `POST /api/routing/sticky/rebind`：把绑定改到 `candidateId`，**必须**通过四道校验：
//!   1. **原请求租户**：绑定写入时记录的网关 Key id（`binding.tenant`）必须仍然存在、
//!      启用且未过期；会话未记录租户（旧条目）一律拒绝；请求若带 `expectedTenant`
//!      还必须与之一致；
//!   2. **模型**：该 Key 当前必须仍有权访问绑定记录的模型（`allows_model`），
//!      目标渠道也必须支持该模型（`Channel::supports_model`）；
//!   3. **账号（渠道）资格**：目标渠道存在、未停用、在原 Key 的提供商白名单内、
//!      未处于冷却、断路器不是 `open`；
//!   4. **当前绑定版本**：`expectedVersion` 必须等于 `binding.version`（CAS），否则 409。
//!
//! 「不能拿全局渠道清单随便改」：候选列表只包含通过 1–3 的渠道；改绑只接受这些渠道。
//!
//! 插件账号来源（#37）：合并 #239 后，插件账号绑定的 `channel_id` 是合成 id
//! `plugin-route:<route_version>:<account_id>`（不在 `channel_store` 中）。
//! 候选列表在普通渠道之外追加插件账号候选（`eligible_bindings()` 已含审核/发布/
//! 账号/渠道/运行时资格，再叠加原 Key 的提供商白名单）；改绑到插件候选时用
//! `recheck_route_channel(account_id, route_version, public_model, model_id, plugin_id)`
//! 复核账号资格与 `route_version`（失效 409）。粘滞快照同时显示插件渠道名。
//!
//! 版本语义见 `AffinityCache::insert_with_tenant`（每次写入/改绑都换新版本）。

use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_admin};
use super::routing_workspace::provider_label;
use crate::api::auth::ApiKey;
#[cfg(feature = "sqlite-kv")]
use crate::bridge::plugin::PluginRouteBinding;
// 前缀是纯字符串常量，非 sqlite-kv 构建也要能读，所以从 bridge 顶层导入。
#[cfg(feature = "sqlite-kv")]
use crate::bridge::PLUGIN_ROUTE_CHANNEL_PREFIX;
use crate::channel::affinity::{StickyBinding, StickyRebindError};
use crate::channel::Channel;

/// 粘滞条目 id 的内部编码分隔符（与 `handle_get_route_sticky` 的
/// `ROUTE_STICKY_ID_SEP` 相同）：`session<U+001F>model`。
const STICKY_ID_SEP: char = '\u{1f}';

type ApiError = (StatusCode, Json<Value>);

#[cfg(feature = "sqlite-kv")]
fn plugin_registry(
    state: &AppState,
) -> Option<crate::plugin_package::account_registry::Registry<'_>> {
    if !state.plugin_account_registry_local {
        return None;
    }
    crate::plugin_package::account_registry::Registry::with_runtime(
        &state.alert_store,
        state.plugin_transport.ready(),
    )
    .ok()
}

/// 插件账号绑定对应的合成渠道 id（与 `resolve.rs::plugin_route_channel_id` 同格式）。
#[cfg(feature = "sqlite-kv")]
pub(crate) fn plugin_channel_id(binding: &PluginRouteBinding) -> String {
    format!(
        "{PLUGIN_ROUTE_CHANNEL_PREFIX}{}:{}",
        binding.route_version, binding.account_id
    )
}

/// 原请求 Key 的提供商白名单对插件候选的判定（`None` = 不限制）。
#[cfg(any(feature = "sqlite-kv", test))]
fn plugin_provider_allowed(filter: Option<&[String]>, plugin_id: &str) -> bool {
    match filter {
        None => true,
        Some(allowed) => allowed.iter().any(|p| p == plugin_id),
    }
}

/// 该租户 / 该模型下通过资格判定的插件账号候选（`eligible_bindings` 同源）。
#[cfg(feature = "sqlite-kv")]
fn plugin_candidates_for(state: &AppState, key: &ApiKey, model: &str) -> Vec<PluginRouteBinding> {
    let Some(registry) = plugin_registry(state) else {
        return Vec::new();
    };
    let Ok(bindings) = registry.eligible_bindings() else {
        return Vec::new();
    };
    let filter = key.provider_filter();
    let filter = filter.as_deref();
    let mut seen = std::collections::HashSet::new();
    bindings
        .into_iter()
        .filter(|pb| pb.public_model.eq_ignore_ascii_case(model))
        .filter(|pb| plugin_provider_allowed(filter, &pb.plugin_id))
        .filter(|pb| seen.insert(plugin_channel_id(pb)))
        .collect()
}

/// 粘滞快照用：插件合成渠道 id → 渠道名（`GET /api/routing/sticky` 显示用）。
/// 无 `sqlite-kv` 构建没有插件账号路由 → 空表（普通渠道名照旧）。
#[cfg(not(feature = "sqlite-kv"))]
pub(crate) fn plugin_channel_names(_state: &AppState) -> HashMap<String, String> {
    HashMap::new()
}

#[cfg(feature = "sqlite-kv")]
pub(crate) fn plugin_channel_names(state: &AppState) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(registry) = plugin_registry(state) {
        if let Ok(bindings) = registry.eligible_bindings() {
            for pb in bindings {
                map.insert(plugin_channel_id(&pb), pb.channel_name.clone());
            }
        }
    }
    map
}

#[cfg(feature = "sqlite-kv")]
fn plugin_candidate_json(pb: &PluginRouteBinding, current: bool) -> Value {
    let cid = plugin_channel_id(pb);
    json!({
        "candidateId": cid,
        "channelId": cid,
        "channelName": pb.channel_name,
        "provider": "plugin",
        "providerLabel": pb.plugin_id,
        "source": "plugin_account",
        "pluginId": pb.plugin_id,
        "accountId": pb.account_id,
        "modelId": pb.model_id,
        "routeVersion": pb.route_version,
        "current": current,
        "selectable": true,
        "state": "usable",
        "reason": "",
    })
}

/// 该 candidateId 是否属于插件账号合成渠道（无 `sqlite-kv` 构建恒 false）。
#[cfg(feature = "sqlite-kv")]
fn plugin_candidate_route(candidate_id: &str) -> bool {
    candidate_id.starts_with(PLUGIN_ROUTE_CHANNEL_PREFIX)
}

#[cfg(not(feature = "sqlite-kv"))]
fn plugin_candidate_route(_candidate_id: &str) -> bool {
    false
}

/// 解析并校验插件账号改绑目标：`eligible_bindings` 同源 + 原 Key 提供商白名单 +
/// `recheck_route_channel` 复核账号资格与 `route_version`。
#[cfg(feature = "sqlite-kv")]
fn resolve_plugin_rebind_target(
    state: &AppState,
    key: &ApiKey,
    model: &str,
    candidate_id: &str,
) -> Result<(String, String, String), ApiError> {
    let Some(registry) = plugin_registry(state) else {
        return Err(error_response(
            "插件账号路由当前不可用",
            StatusCode::CONFLICT,
        ));
    };
    let Ok(bindings) = registry.eligible_bindings() else {
        return Err(error_response(
            "插件账号路由当前不可用",
            StatusCode::CONFLICT,
        ));
    };
    let filter = key.provider_filter();
    let filter = filter.as_deref();
    let Some(pb) = bindings.into_iter().find(|pb| {
        plugin_channel_id(pb) == candidate_id && pb.public_model.eq_ignore_ascii_case(model)
    }) else {
        return Err(error_response(
            "目标插件账号候选不存在、不可用或路由版本已变化，请重新读取候选",
            StatusCode::BAD_REQUEST,
        ));
    };
    if !plugin_provider_allowed(filter, &pb.plugin_id) {
        return Err(error_response(
            "目标插件账号不在原请求网关 Key 的提供商白名单内",
            StatusCode::BAD_REQUEST,
        ));
    }
    match registry.recheck_route_channel(
        &pb.account_id,
        pb.route_version,
        model,
        &pb.model_id,
        &pb.plugin_id,
    ) {
        Ok(checked) => Ok((
            checked.channel_name,
            "plugin".to_string(),
            checked.plugin_id,
        )),
        Err(reason) => Err(error_response(
            &format!("目标插件账号路由已变化（{reason}），请重新读取候选"),
            StatusCode::CONFLICT,
        )),
    }
}

#[cfg(not(feature = "sqlite-kv"))]
fn resolve_plugin_rebind_target(
    _state: &AppState,
    _key: &ApiKey,
    _model: &str,
    _candidate_id: &str,
) -> Result<(String, String, String), ApiError> {
    Err(error_response(
        "当前构建不支持插件账号路由",
        StatusCode::BAD_REQUEST,
    ))
}

fn parse_sticky_id(id: &str) -> Option<(String, String)> {
    let mut parts = id.split(STICKY_ID_SEP);
    let session = parts.next().unwrap_or("");
    let model = parts.next().unwrap_or("");
    if session.is_empty() || model.is_empty() || parts.next().is_some() {
        return None;
    }
    Some((session.to_string(), model.to_string()))
}

/// 原请求租户（绑定记录的网关 Key）的解析结果。
enum TenantLookup {
    // Box：ApiKey 较大（362B），避免枚举每处搬运；管理面低频路径零成本顾虑。
    Active(Box<ApiKey>),
    /// 绑定未记录租户（旧条目 / `insert` 旧接口写入）—— 无法校验，拒绝改绑
    Unrecorded,
    /// Key 已删除
    Missing,
    /// Key 已停用或过期
    Disabled,
}

fn resolve_tenant(state: &AppState, binding: &StickyBinding) -> TenantLookup {
    if binding.tenant.is_empty() {
        return TenantLookup::Unrecorded;
    }
    match state
        .api_key_store
        .list()
        .into_iter()
        .find(|key| key.id == binding.tenant)
    {
        None => TenantLookup::Missing,
        Some(key) if !key.is_enabled() || key.is_expired() => TenantLookup::Disabled,
        Some(key) => TenantLookup::Active(Box::new(key)),
    }
}

/// 单条渠道候选的资格判定（只判「能否被该租户/该模型选用」，不改任何状态）。
///
/// 返回 `(selectable, state, reason)`；`state` 是稳定的机器码，`reason` 是中文说明。
fn evaluate_channel(
    state: &AppState,
    key: &ApiKey,
    model: &str,
    channel: &Channel,
) -> (bool, &'static str, String) {
    if !channel.is_enabled() {
        return (false, "disabled", "渠道已停用".to_string());
    }
    if !channel.supports_model(model) {
        return (false, "model-unavailable", "该渠道不支持此模型".to_string());
    }
    let provider = channel.channel_type.as_str();
    if let Some(filter) = key.provider_filter() {
        if !filter.iter().any(|allowed| allowed == provider) {
            return (
                false,
                "provider-not-allowed",
                "不在原请求网关 Key 的提供商白名单内".to_string(),
            );
        }
    }
    if state.channel_store.is_in_cooldown(&channel.id) {
        return (false, "cooldown", "渠道冷却中".to_string());
    }
    if state.channel_store.circuit_breaker().get_state(&channel.id) == "open" {
        return (false, "breaker-open", "渠道断路器已打开".to_string());
    }
    (true, "usable", String::new())
}

fn candidate_json(
    channel: &Channel,
    current: bool,
    selectable: bool,
    state: &str,
    reason: &str,
) -> Value {
    let provider = channel.channel_type.as_str();
    json!({
        "candidateId": channel.id,
        "channelId": channel.id,
        "channelName": channel.name,
        "provider": provider,
        "providerLabel": provider_label(provider),
        "current": current,
        "selectable": selectable,
        "state": state,
        "reason": reason,
    })
}

fn tenant_json(binding: &StickyBinding, lookup: &TenantLookup) -> Value {
    match lookup {
        TenantLookup::Active(key) => json!({
            "apiKeyId": key.id,
            "apiKeyName": key.name,
            "status": "active",
        }),
        TenantLookup::Unrecorded => json!({
            "apiKeyId": Value::Null,
            "apiKeyName": Value::Null,
            "status": "unverified",
        }),
        TenantLookup::Missing => json!({
            "apiKeyId": binding.tenant,
            "apiKeyName": Value::Null,
            "status": "missing",
        }),
        TenantLookup::Disabled => json!({
            "apiKeyId": binding.tenant,
            "apiKeyName": Value::Null,
            "status": "disabled",
        }),
    }
}

/// 候选列表本体（只读；单测直接调用）。
fn build_candidates(state: &AppState, binding: &StickyBinding) -> Value {
    let lookup = resolve_tenant(state, binding);
    let key = match &lookup {
        TenantLookup::Active(key) => key,
        other => {
            let notice = match other {
                TenantLookup::Unrecorded => "该会话未记录原请求租户，无法校验改绑资格。",
                TenantLookup::Missing => "原请求使用的网关 Key 已删除，无法改绑。",
                TenantLookup::Disabled => "原请求使用的网关 Key 已停用或过期，无法改绑。",
                TenantLookup::Active(_) => unreachable!(),
            };
            return json!({
                "id": format!("{}{STICKY_ID_SEP}{}", binding.session_id, binding.model),
                "model": binding.model,
                "currentCandidateId": binding.channel_id,
                "version": binding.version,
                "stickyRemainingSecs": binding.sticky_remaining_secs,
                "hardRemainingSecs": binding.hard_remaining_secs,
                "tenant": tenant_json(binding, &lookup),
                "notice": notice,
                "candidates": [],
            });
        }
    };
    if !key.allows_model(&binding.model) {
        return json!({
            "id": format!("{}{STICKY_ID_SEP}{}", binding.session_id, binding.model),
            "model": binding.model,
            "currentCandidateId": binding.channel_id,
            "version": binding.version,
            "stickyRemainingSecs": binding.sticky_remaining_secs,
            "hardRemainingSecs": binding.hard_remaining_secs,
            "tenant": tenant_json(binding, &lookup),
            "notice": "原请求的网关 Key 当前无权访问该模型。",
            "candidates": [],
        });
    }
    let mut candidates: Vec<Value> = Vec::new();
    for channel in state.channel_store.snapshot().iter() {
        // 模型不支持的渠道连候选都不列（与 A2A `route_for_forward` 的候选集同口径）；
        // 其余「不支持」原因（停用/冷却/熔断/白名单）列出来但标 selectable=false。
        if !channel.supports_model(&binding.model) {
            continue;
        }
        let (selectable, state_code, reason) =
            evaluate_channel(state, key, &binding.model, channel);
        if state_code == "model-unavailable" || state_code == "provider-not-allowed" {
            continue;
        }
        candidates.push(candidate_json(
            channel,
            channel.id == binding.channel_id,
            selectable,
            state_code,
            &reason,
        ));
    }
    #[cfg(feature = "sqlite-kv")]
    for pb in plugin_candidates_for(state, key, &binding.model) {
        let current = plugin_channel_id(&pb) == binding.channel_id;
        candidates.push(plugin_candidate_json(&pb, current));
    }
    json!({
        "id": format!("{}{STICKY_ID_SEP}{}", binding.session_id, binding.model),
        "model": binding.model,
        "currentCandidateId": binding.channel_id,
        "version": binding.version,
        "stickyRemainingSecs": binding.sticky_remaining_secs,
        "hardRemainingSecs": binding.hard_remaining_secs,
        "tenant": tenant_json(binding, &lookup),
        "notice": Value::Null,
        "candidates": candidates,
    })
}

/// GET /api/routing/sticky/candidates?id=<session␟model>
pub async fn handle_get_route_sticky_candidates(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    verify_admin(&state, &headers).await?;
    let Some(id) = params.get("id").map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Err(error_response(
            "缺少 id（取会话粘滞列表返回的 id，原样回传）",
            StatusCode::BAD_REQUEST,
        ));
    };
    let Some((session, model)) = parse_sticky_id(id) else {
        return Err(error_response(
            "id 必须是会话列表返回的完整标识（session␟model）",
            StatusCode::BAD_REQUEST,
        ));
    };
    let Some(binding) = state
        .channel_store
        .affinity_cache()
        .lookup_binding(&session, &model)
    else {
        return Err(error_response(
            "该会话粘滞已过期或已解除",
            StatusCode::NOT_FOUND,
        ));
    };
    Ok(Json(json!({
        "success": true,
        "data": build_candidates(&state, &binding),
    })))
}

#[derive(Debug, Deserialize)]
pub struct RouteStickyRebindRequest {
    pub id: Option<String>,
    #[serde(rename = "candidateId", alias = "channelId")]
    pub candidate_id: Option<String>,
    #[serde(rename = "expectedVersion", alias = "version")]
    pub expected_version: Option<u64>,
    #[serde(rename = "expectedTenant")]
    pub expected_tenant: Option<String>,
}

/// POST /api/routing/sticky/rebind —— body `{id, candidateId, expectedVersion, expectedTenant?}`。
///
/// 所有校验在同一个同步临界段里完成（`affinity_cache.rebind` 内部 CAS）。
pub async fn handle_rebind_route_sticky(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RouteStickyRebindRequest>,
) -> Result<Json<Value>, ApiError> {
    verify_admin(&state, &headers).await?;
    let Some(id) = body.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(error_response("缺少 id", StatusCode::BAD_REQUEST));
    };
    let Some((session, model)) = parse_sticky_id(id) else {
        return Err(error_response(
            "id 必须是会话列表返回的完整标识（session␟model）",
            StatusCode::BAD_REQUEST,
        ));
    };
    let Some(candidate_id) = body
        .candidate_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(error_response(
            "candidateId 不能为空",
            StatusCode::BAD_REQUEST,
        ));
    };
    let Some(expected_version) = body.expected_version else {
        return Err(error_response(
            "缺少 expectedVersion（取候选列表返回的 version）",
            StatusCode::BAD_REQUEST,
        ));
    };
    let cache = state.channel_store.affinity_cache();
    let Some(binding) = cache.lookup_binding(&session, &model) else {
        return Err(error_response(
            "该会话粘滞已过期或已解除",
            StatusCode::NOT_FOUND,
        ));
    };

    // ① 原请求租户
    if binding.tenant.is_empty() {
        return Err(error_response(
            "该会话未记录原请求租户，拒绝强制改绑",
            StatusCode::CONFLICT,
        ));
    }
    if let Some(expected_tenant) = body.expected_tenant.as_deref().map(str::trim) {
        if !expected_tenant.is_empty() && expected_tenant != binding.tenant {
            return Err(error_response(
                "与原请求租户不一致，拒绝改绑",
                StatusCode::CONFLICT,
            ));
        }
    }
    let key = match resolve_tenant(&state, &binding) {
        TenantLookup::Active(key) => key,
        TenantLookup::Missing => {
            return Err(error_response(
                "原请求使用的网关 Key 已删除，无法改绑",
                StatusCode::CONFLICT,
            ))
        }
        TenantLookup::Disabled => {
            return Err(error_response(
                "原请求使用的网关 Key 已停用或过期，无法改绑",
                StatusCode::CONFLICT,
            ))
        }
        TenantLookup::Unrecorded => {
            return Err(error_response(
                "该会话未记录原请求租户，拒绝强制改绑",
                StatusCode::CONFLICT,
            ))
        }
    };

    // ② 模型
    if !key.allows_model(&binding.model) {
        return Err(error_response(
            "原请求的网关 Key 当前无权访问该模型，拒绝改绑",
            StatusCode::CONFLICT,
        ));
    }

    // ③ 账号（渠道）资格：普通渠道（channel_store 快照）或插件账号合成渠道
    //    （`plugin-route:<route_version>:<account_id>`；`eligible_bindings` 已含
    //    审核/发布/账号/渠道/运行时资格，再叠加原 Key 提供商白名单，并用
    //    `recheck_route_channel` 复核 route_version）。
    let (target_name, target_provider, target_label) = if plugin_candidate_route(candidate_id) {
        resolve_plugin_rebind_target(&state, &key, &binding.model, candidate_id)?
    } else {
        let channels = state.channel_store.snapshot();
        let Some(channel) = channels.iter().find(|ch| ch.id == candidate_id) else {
            return Err(error_response("目标渠道不存在", StatusCode::BAD_REQUEST));
        };
        if !channel.supports_model(&binding.model) {
            return Err(error_response(
                "目标渠道不支持该会话绑定的模型",
                StatusCode::BAD_REQUEST,
            ));
        }
        let (selectable, state_code, reason) =
            evaluate_channel(&state, &key, &binding.model, channel);
        if !selectable {
            let message = match state_code {
                "provider-not-allowed" => "目标渠道不在原请求网关 Key 的提供商白名单内".to_string(),
                _ => format!("目标渠道当前不可选择：{reason}"),
            };
            return Err(error_response(&message, StatusCode::BAD_REQUEST));
        }
        let provider = channel.channel_type.as_str();
        (
            channel.name.clone(),
            provider.to_string(),
            provider_label(provider),
        )
    };

    // ④ 当前绑定版本 CAS（rebind 内部再验一次租户与版本，防止并发窗口）
    let updated = match cache.rebind(
        &session,
        &model,
        &binding.tenant,
        expected_version,
        candidate_id,
    ) {
        Ok(updated) => updated,
        Err(StickyRebindError::NotFound) => {
            return Err(error_response(
                "该会话粘滞已过期或已解除",
                StatusCode::NOT_FOUND,
            ))
        }
        Err(StickyRebindError::TenantMismatch) => {
            return Err(error_response(
                "与原请求租户不一致，拒绝改绑",
                StatusCode::CONFLICT,
            ))
        }
        Err(StickyRebindError::VersionConflict { current_version }) => {
            return Err(error_response(
                &format!("粘滞绑定版本已变化（当前版本 {current_version}），请重新读取后再改绑"),
                StatusCode::CONFLICT,
            ))
        }
        Err(StickyRebindError::InvalidTarget) => {
            return Err(error_response(
                "candidateId 不能为空",
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    Ok(Json(json!({
        "success": true,
        "data": {
            "id": id,
            "model": model,
            "channelId": updated.channel_id,
            "channelName": target_name,
            "provider": target_provider,
            "providerLabel": target_label,
            "version": updated.version,
            "same": updated.version == binding.version,
        }
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "sqlite-kv")]
    fn pb(route_version: u64, account: &str, public_model: &str) -> PluginRouteBinding {
        PluginRouteBinding {
            public_model: public_model.to_string(),
            model_id: "up-1".to_string(),
            account_id: account.to_string(),
            plugin_id: "plugin-a".to_string(),
            plugin_version: "1.0.0".to_string(),
            target: "wasm32-unknown-unknown".to_string(),
            catalog_revision: 1,
            route_version,
            channel_id: String::new(),
            channel_name: "Acc A".to_string(),
            mode: crate::bridge::plugin::PluginRouteMode::Ordinary,
            role: crate::bridge::plugin::PluginRouteRole::Primary,
            priority: 0,
            weight: 1,
        }
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn plugin_channel_id_encodes_route_version_and_account() {
        let b = pb(7, "acc-1", "alias-x");
        assert_eq!(
            plugin_channel_id(&b),
            format!("{PLUGIN_ROUTE_CHANNEL_PREFIX}7:acc-1")
        );
        // 不会与普通渠道 id 混淆
        assert!(!plugin_channel_id(&b).starts_with("ch-"));
    }

    #[test]
    fn provider_filter_governs_plugin_candidates() {
        assert!(plugin_provider_allowed(None, "plugin-a"));
        let allow = vec!["plugin-a".to_string()];
        let deny = vec!["openai".to_string()];
        assert!(plugin_provider_allowed(Some(&allow), "plugin-a"));
        assert!(!plugin_provider_allowed(Some(&deny), "plugin-a"));
    }

    #[cfg(feature = "sqlite-kv")]
    #[test]
    fn plugin_candidate_json_marks_source_and_current() {
        let b = pb(3, "acc-9", "alias-x");
        let v = plugin_candidate_json(&b, true);
        assert_eq!(v["source"], "plugin_account");
        assert_eq!(v["pluginId"], "plugin-a");
        assert_eq!(v["accountId"], "acc-9");
        assert_eq!(v["modelId"], "up-1");
        assert_eq!(v["routeVersion"], 3);
        assert_eq!(v["current"], true);
        assert_eq!(v["selectable"], true);
        assert_eq!(v["channelId"], plugin_channel_id(&b));
    }
}
