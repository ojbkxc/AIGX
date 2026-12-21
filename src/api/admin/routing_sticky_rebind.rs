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
//! ⚠ 范围（未完成项）：本管理面只遍历 `channel_store` 渠道快照。合并 #239 后插件
//! 账号绑定写入的 `channel_id` 是合成 id（`plugin:<route_version>:<account_id>`），
//! 不在 `channel_store` 中 —— 候选列表不列、不能作为改绑目标、粘滞快照也不显示
//! 其渠道名。插件账号来源的候选/改绑列为合并后接入项（任务 #37），不得声称已完成。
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
use crate::channel::affinity::{StickyBinding, StickyRebindError};
use crate::channel::Channel;

/// 粘滞条目 id 的内部编码分隔符（与 `handle_get_route_sticky` 的
/// `ROUTE_STICKY_ID_SEP` 相同）：`session<U+001F>model`。
const STICKY_ID_SEP: char = '\u{1f}';

type ApiError = (StatusCode, Json<Value>);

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

    // ③ 账号（渠道）资格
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
    let (selectable, state_code, reason) = evaluate_channel(&state, &key, &binding.model, channel);
    if !selectable {
        let message = match state_code {
            "provider-not-allowed" => "目标渠道不在原请求网关 Key 的提供商白名单内".to_string(),
            _ => format!("目标渠道当前不可选择：{reason}"),
        };
        return Err(error_response(&message, StatusCode::BAD_REQUEST));
    }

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
    let provider = channel.channel_type.as_str();
    Ok(Json(json!({
        "success": true,
        "data": {
            "id": id,
            "model": model,
            "channelId": updated.channel_id,
            "channelName": channel.name,
            "provider": provider,
            "providerLabel": provider_label(provider),
            "version": updated.version,
            "same": updated.version == binding.version,
        }
    })))
}
