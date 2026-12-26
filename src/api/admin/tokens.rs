//! API Key 管理 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供 API Key 的创建、更新、删除、重置使用量等功能。
//!
//! 权限模型对齐 new-api 的 `/api/token` 路由：
//! 登录用户即可管理自己的令牌；管理员可见全部令牌（列表脱敏）。
//! 明文密钥不随列表下发，通过 `GET /api/tokens/:id/key` 按需取回，
//! 保证「查看 + 复制」随时可用且可审计。

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

use super::super::openai::AppState;
use super::common::{error_response, verify_user};

// 这里需要引用主 crate 的 ApiKey 相关类型
use crate::api::auth::{ApiKey, CreateApiKeyOptions};
use crate::channel::Channel;

/// 最后一把启用 Key 的保护提示（删除 / 停用共用同一口径）。
///
/// 对标 Agent2API 2.9.1：网关至少要保留一把可用 API Key，否则数据面
/// 会整体 fail-closed（所有 /v1 请求 401），等于把网关锁死。
const LAST_KEY_GUARD_MSG: &str =
    "这是最后一把启用的 API Key：请先新建并启用一把新 Key，再删除/停用当前这把";

/// API Key 创建请求
#[derive(Debug, Deserialize)]
pub struct KeyRequest {
    pub name: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    /// Provider 白名单（None/空 = 不限；07 D 章 allowedProviders）
    #[serde(default)]
    pub allowed_providers: Option<Vec<String>>,
    /// 账号白名单（None/空 = 不限；对齐 A2A v3.7.4 allowedAccounts）
    #[serde(default)]
    pub allowed_accounts: Option<Vec<String>>,
    /// 路由组白名单（None/空 = 不限；对齐 A2A v3.7.4 allowedRoutingGroups）
    #[serde(default)]
    pub allowed_routing_groups: Option<Vec<String>>,
    /// 各维度名单模式（对齐 A2A v3.7.4 ListMode）：allow=白名单 / deny=黑名单
    #[serde(default)]
    pub provider_list_mode: Option<String>,
    #[serde(default)]
    pub account_list_mode: Option<String>,
    #[serde(default)]
    pub routing_group_list_mode: Option<String>,
    #[serde(default)]
    pub model_list_mode: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub quota_limit: Option<i64>,
    #[serde(default)]
    pub ip_limit: Option<Vec<String>>,
    /// 每把 Key 的最大并发请求数（0/缺省 = 不限；上限见
    /// `crate::key_usage::MAX_KEY_CONCURRENT`）。
    #[serde(default)]
    pub max_concurrent: Option<u32>,
    /// 自定义密钥值（cf-ai-gw 同款语义）：非空则用该值，空则随机生成 sk-xxx
    #[serde(default)]
    pub custom_key: Option<String>,
}

/// API Key 更新请求（snake_case 原生，兼容 A2A camelCase alias；两写法不要同时给同一字段）。
#[derive(Debug, Deserialize)]
pub struct UpdateTokenRequest {
    pub name: Option<String>,
    pub group: Option<String>,
    #[serde(default, alias = "allowedModels")]
    pub allowed_models: Option<Vec<String>>,
    #[serde(default, alias = "allowedProviders")]
    pub allowed_providers: Option<Vec<String>>,
    /// 账号 / 路由组白名单（对齐 A2A v3.7.4；缺省 = 不动）
    #[serde(default, alias = "allowedAccounts")]
    pub allowed_accounts: Option<Vec<String>>,
    #[serde(default, alias = "allowedRoutingGroups")]
    pub allowed_routing_groups: Option<Vec<String>>,
    /// 各维度名单模式（对齐 A2A v3.7.4 ListMode；缺省 = 不动）
    #[serde(default, alias = "providerListMode")]
    pub provider_list_mode: Option<String>,
    #[serde(default, alias = "accountListMode")]
    pub account_list_mode: Option<String>,
    #[serde(default, alias = "routingGroupListMode")]
    pub routing_group_list_mode: Option<String>,
    #[serde(default, alias = "modelListMode")]
    pub model_list_mode: Option<String>,
    /// 过期时刻（unix 秒）。Omitted leaves expiry unchanged; null removes it.
    #[serde(default, deserialize_with = "deserialize_nullable_patch")]
    pub expires_at: Option<Option<i64>>,
    /// camelCase `expiresAt`（A2A 毫秒口径；独立字段接收避免与秒单位混用）。
    #[serde(
        default,
        rename = "expiresAt",
        deserialize_with = "deserialize_nullable_patch"
    )]
    pub raw_expires_at: Option<Option<Value>>,
    /// Omitted leaves the cap unchanged; null (or legacy 0) removes it.
    #[serde(
        default,
        deserialize_with = "deserialize_nullable_patch",
        alias = "quotaLimit"
    )]
    pub quota_limit: Option<Option<i64>>,
    #[serde(default, alias = "ipLimit")]
    pub ip_limit: Option<Vec<String>>,
    pub status: Option<String>,
    /// 最大并发（三态）：键缺失 = 不动；`null` 或 0 = 清除；正整数 = 设置。
    /// `Option<Option<u32>>` 表达「不改 / 清空 / 设置」。
    #[serde(
        default,
        deserialize_with = "deserialize_nullable_patch",
        alias = "maxConcurrent"
    )]
    pub max_concurrent: Option<Option<u32>>,
    /// 用量限额（三态，对齐 Agent2API v3.6.1）：键缺失 = 不动；`null`/全空 =
    /// 清空；对象 = 设置。`Option<Option<...>>` 表达「不改 / 清空 / 设置」。
    #[serde(
        default,
        deserialize_with = "deserialize_usage_limit",
        alias = "usageLimit"
    )]
    pub usage_limit: Option<Option<Value>>,
}

const MS_THRESHOLD: i64 = 100_000_000_000;

/// camelCase `expiresAt`（毫秒，或已是秒的较小值）→ unix 秒；非正数 / 非数字拒绝。
fn parse_expires_at_ms(value: &Value) -> Option<i64> {
    let raw = value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|v| i64::try_from(v).ok()))
        .or_else(|| {
            value
                .as_str()
                .and_then(|text| text.trim().parse::<i64>().ok())
        })?;
    if raw <= 0 {
        return None;
    }
    let secs = if raw >= MS_THRESHOLD { raw / 1000 } else { raw };
    (secs > 0).then_some(secs)
}

/// 合并 `expires_at`（秒，优先）与 `expiresAt`（毫秒）：`None` 不动 / `Some(None)` 清除 / `Some(Some(secs))` 设置。
fn resolve_expires_at_patch(body: &UpdateTokenRequest) -> Result<Option<Option<i64>>, String> {
    if body.expires_at.is_some() {
        return Ok(body.expires_at);
    }
    match body.raw_expires_at.as_ref() {
        None => Ok(None),
        Some(None) | Some(Some(Value::Null)) => Ok(Some(None)),
        Some(Some(value)) => parse_expires_at_ms(value)
            .map(|secs| Some(Some(secs)))
            .ok_or_else(|| "expiresAt 需为毫秒时间戳（或 null 表示永久）".to_string()),
    }
}

/// 三态反序列化：字段缺失 → `None`（不改）；显式 `null` → `Some(None)`（清空）；
/// 数字 → `Some(Some(n))`（设置）。
fn deserialize_nullable_patch<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    let value = Option::<T>::deserialize(deserializer)?;
    Ok(Some(value))
}

/// 校验最大并发值：`None`/0 = 不限（`Ok(None)`）；正整数须 ≤ 上限；其余 400。
fn validate_max_concurrent(value: Option<u32>) -> Result<Option<u32>, (StatusCode, Json<Value>)> {
    match value {
        None | Some(0) => Ok(None),
        Some(n) if n <= crate::key_usage::MAX_KEY_CONCURRENT => Ok(Some(n)),
        Some(_) => Err(error_response(
            &format!("最大并发不能超过 {}", crate::key_usage::MAX_KEY_CONCURRENT),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 三态反序列化：字段缺失 → `None`（不改）；显式 `null` → `Some(None)`（清空）；
/// 对象 → `Some(Some(obj))`（设置）。
fn deserialize_usage_limit<'de, D>(deserializer: D) -> Result<Option<Option<Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(Some(value))
}

/// 密钥字符串的**唯一**脱敏口径（首 4 + 末 4 + `...`；≤8 字符整体打码）。
///
/// `mask_token` 与工具输出边界（`agent::registry::w_plans` 的凭据出口）共用
/// 本函数——同一口径两处各写一版正是本仓复发过的漂移形态。按字符切片，
/// 非 ASCII key 不会 panic。
pub fn mask_key_str(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 8 {
        let head: String = chars[..4].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}{tail}...")
    } else {
        "****".to_string()
    }
}

/// 构造 API Key JSON 响应（脱敏）。口径见 [`mask_key_str`]。
pub fn mask_token(k: &ApiKey) -> Value {
    let masked_key = mask_key_str(&k.key);
    json!({
        "id": k.id,
        "key": masked_key,
        "name": k.name,
        "status": k.status,
        "is_active": k.is_active,
        "user_id": k.user_id,
        "group": k.group,
        "allowed_models": k.allowed_models,
        "allowed_providers": k.allowed_providers,
        "allowed_accounts": k.allowed_accounts,
        "allowed_routing_groups": k.allowed_routing_groups,
        "provider_list_mode": k.provider_list_mode,
        "account_list_mode": k.account_list_mode,
        "routing_group_list_mode": k.routing_group_list_mode,
        "model_list_mode": k.model_list_mode,
        "expires_at": k.expires_at,
        "quota_limit": k.quota_limit,
        "used_quota": k.used_quota,
        "ip_limit": k.ip_limit,
        "max_concurrent": k.max_concurrent,
        "created_at": k.created_at,
        "updated_at": k.updated_at,
        "last_used_at": k.last_used_at,
    })
}

/// 单条令牌响应：脱敏字段 + 用量限额配置（`usageLimit`）+ 当前用量（`usage`）。
///
/// - `usageLimit`：KV 旁路保存的用量限额对象；未配置为 `null`。
/// - `usage`：四个窗口（每日/每周/每月/累计）的已用 token / 请求数，以及是否
///   已超限。批量列表用 [`with_usage_batch`] 一次聚合，避免 N+1。
pub fn with_usage(
    mut value: Value,
    limit: Option<&crate::key_usage::KeyUsageLimit>,
    usage: Value,
) -> Value {
    if let Some(map) = value.as_object_mut() {
        map.insert(
            "usageLimit".to_string(),
            limit.map(|l| l.to_value()).unwrap_or(Value::Null),
        );
        map.insert("usage".to_string(), usage);
    }
    value
}

/// 批量：为每条令牌附加 `usageLimit` + `usage`（单次聚合，零 N+1）。
///
/// 同时附带 `in_flight`（当前在途并发请求数，管理页展示实时负载用）。
pub fn with_usage_batch(rows: &mut [Value]) {
    let (bounds, snapshots) = crate::key_usage::snapshots_all();
    let limits = crate::key_usage::list_limits();
    let in_flight = crate::key_usage::in_flight_all();
    for row in rows.iter_mut() {
        let Some(id) = row.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        let limit = limits.get(&id);
        let usage = snapshots
            .get(&id)
            .map(|snap| snap.to_json(limit))
            .unwrap_or_else(|| crate::key_usage::KeyUsageSnapshot::empty(bounds).to_json(limit));
        *row = with_usage(std::mem::take(row), limit, usage);
        if let Some(map) = row.as_object_mut() {
            map.insert(
                "in_flight".to_string(),
                json!(in_flight.get(&id).copied().unwrap_or(0)),
            );
        }
    }
}

/// 从请求体里读 `usageLimit`（三态：键缺失 → `Ok(None)` 不动；`null`/四项全空
/// → `Ok(Some(None))` 清空；有效对象 → `Ok(Some(Some(limit)))`）。
fn parse_usage_limit(
    object: &serde_json::Map<String, Value>,
) -> Result<Option<Option<crate::key_usage::KeyUsageLimit>>, (StatusCode, Json<Value>)> {
    let Some(value) = object.get("usageLimit") else {
        return Ok(None);
    };
    crate::key_usage::KeyUsageLimit::parse_strict(value)
        .map(Some)
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))
}

/// 管理员列表范围判定：显式 all=1/true，或带非空 user 筛选，均作用于全系统令牌。
/// 普通用户永不做全系统查询（`user` 筛选也只对管理员生效）。
fn token_list_view_all(is_admin: bool, all: Option<&str>, user: Option<&str>) -> bool {
    if !is_admin {
        return false;
    }
    let all_flag = all
        .map(str::trim)
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let has_user_filter = user.map(str::trim).is_some_and(|v| !v.is_empty());
    all_flag || has_user_filter
}

/// 列表查询参数（管理员可用 `all=1` 查看全系统令牌，对齐 new-api 筛选语义）
#[derive(Debug, Deserialize)]
pub struct ListTokensQuery {
    /// 管理员显式请求查看全部令牌（默认所有用户含管理员都只看自己的）
    #[serde(default)]
    pub all: Option<String>,
    /// 按用户邮箱/UUID 筛选（仅管理员生效；普通用户恒为本人）
    #[serde(default)]
    pub user: Option<String>,
}

/// 列出 API Key（双角色，对齐 new-api 权限模型）
///
/// - 所有人（含管理员）默认只返回自己的令牌，列表脱敏（mask）。
/// - 管理员传 `?all=1` 才返回全系统令牌；`?user=xxx` 可按用户筛选。
/// - 明文密钥不下发：两端都通过 `GET /api/tokens/:id/key` 按需取回，
///   避免一次性记忆负担，且每次取回都会写入审计日志。
/// - `user_email`：按 user_id 从 user_store 带出所属用户邮箱（管理员视角
///   可见令牌归属；普通用户视角恒为本人邮箱）。user_id 为 None 的
///   管理员级令牌带空串。
pub async fn handle_list_tokens(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListTokensQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let is_admin = user.is_admin();
    // 管理员显式请求查看全部（all=1）或按 user 筛选；否则与普通用户一致只看自己的
    let view_all = token_list_view_all(is_admin, q.all.as_deref(), q.user.as_deref());
    // 管理员的 user 筛选：邮箱自动解析为 user_id，UUID 原样
    let admin_user_filter = if view_all {
        super::common::resolve_admin_user_filter(q.user.as_deref(), |email| {
            state
                .user_store
                .get_by_email(email)
                .map(|matched| matched.id)
        })?
    } else {
        Some(user.id.clone())
    };
    let tokens: Vec<Value> = state
        .api_key_store
        .list()
        .iter()
        .filter(|k| {
            if view_all && admin_user_filter.is_none() {
                return true;
            }
            k.user_id.as_deref() == admin_user_filter.as_deref()
        })
        .map(|k| {
            let mut v = mask_token(k);
            let email = k
                .user_id
                .as_deref()
                .and_then(|uid| state.user_store.get_by_id(uid))
                .map(|u| u.email);
            v["user_email"] = json!(email.unwrap_or_default());
            v
        })
        .collect::<Vec<Value>>();
    let mut tokens = tokens;
    // 用量限额 + 当前用量：单次聚合（零 N+1）。
    with_usage_batch(&mut tokens);
    let (providers, models_by_provider) = provider_candidates(&state.channel_store.snapshot());
    // 候选表（对齐 A2A GET /api/keys 的 accounts / routingGroups）：账号候选来自
    // 带 account_id 的渠道快照，路由组候选来自当前路由策略快照。只在顶层下发
    // 一次，前端 MultiSelect 直接用，不烤死清单也不另发跨域请求。
    let mut accounts_seen = BTreeSet::new();
    let mut accounts_candidates: Vec<Value> = Vec::new();
    let channel_snapshot = state.channel_store.snapshot();
    for ch in channel_snapshot.iter() {
        let acc_id = ch.account_id.trim();
        if acc_id.is_empty() || !accounts_seen.insert(acc_id.to_string()) {
            continue;
        }
        accounts_candidates.push(json!({
            "id": acc_id,
            "name": ch.name,
            "provider": ch.channel_type.as_str(),
            "providerLabel": ch.channel_type.as_str(),
            "enabled": ch.is_enabled(),
        }));
    }
    let routing_groups: Vec<Value> = state
        .routing_policy
        .snapshot()
        .profiles
        .groups
        .iter()
        .map(|group| {
            json!({
                "id": group.id,
                "name": group.name,
                "model": group.model,
                "memberCount": group.members.len(),
            })
        })
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": tokens,
        // 候选表（07 D 章，对齐上游 keys_api.rs:60-80）：前端白名单选择器
        // 用，避免前端烤死 provider/模型清单
        "providers": providers,
        "modelsByProvider": models_by_provider,
        "accounts": accounts_candidates,
        "routingGroups": routing_groups,
    })))
}

/// 候选表聚合（07 D 章：providers + modelsByProvider，上游 `keys_api.rs:60-80`）。
///
/// - **providers**：具备运行时派发能力的渠道类型，供数据面 Key 白名单选择；
/// - **modelsByProvider**：取该类型全部渠道的
///   `models ∪ discovered_models`。
///
/// 返回 `(providers, modelsByProvider)`；都用 BTree 排序保证响应稳定。
fn provider_candidates(channels: &[Channel]) -> (Vec<String>, Value) {
    let mut models_by: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for ch in channels
        .iter()
        .filter(|ch| ch.channel_type.has_runtime_dispatch())
    {
        let entry = models_by
            .entry(ch.channel_type.as_str().to_owned())
            .or_default();
        for m in ch.models.iter().chain(ch.discovered_models.iter()) {
            entry.insert(m.clone());
        }
    }
    let providers: Vec<String> = models_by.keys().cloned().collect();
    let models_by_provider = models_by
        .into_iter()
        .map(|(k, v)| (k, Value::from(v.into_iter().collect::<Vec<_>>())))
        .collect::<BTreeMap<_, _>>();
    (providers, json!(models_by_provider))
}

/// 查看令牌明文密钥（对齐 new-api `POST /api/token/:id/key`）
///
/// - 普通用户：仅能取回自己的令牌。
/// - 管理员：可查看任意令牌。
/// - 每次取回记录审计事件（明文密钥属于高敏凭据，可追溯）。
pub async fn handle_get_token_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<Value>), (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let is_admin = user.is_admin();
    let token = state
        .api_key_store
        .list()
        .into_iter()
        .find(|k| k.id == id && (is_admin || k.user_id.as_deref() == Some(user.id.as_str())))
        .ok_or_else(|| error_response("Token not found", StatusCode::NOT_FOUND))?;
    super::common::record_audit(
        &state,
        &user.email,
        "token.view_key",
        &token.name,
        None,
        None,
    );
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok((
        response_headers,
        Json(json!({ "success": true, "data": { "id": token.id, "plain_key": token.key } })),
    ))
}

/// Explicit group assignment is administrative, just as on token updates.
/// Older member UIs always sent the default; that value is not an assignment.
fn resolve_token_create_group(
    is_admin: bool,
    requested: Option<String>,
) -> Result<String, (StatusCode, Json<Value>)> {
    let group = requested.unwrap_or_else(|| "default".to_string());
    if !is_admin && group != "default" {
        return Err(error_response(
            "普通用户不能修改分组",
            StatusCode::FORBIDDEN,
        ));
    }
    Ok(group)
}

/// 创建新 API Key
///
/// 请求体用动态 `Value`：除 `KeyRequest` 的既有字段外，还需按三态读取
/// `usageLimit`（缺失/`null`/对象），用结构体 + 自定义反序列化会与
/// `deny_unknown_fields` 之外的历史客户端形状打架，故直接按对象读。
pub async fn handle_add_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let object = body
        .as_object()
        .ok_or_else(|| error_response("请求体必须是 JSON 对象", StatusCode::BAD_REQUEST))?;
    let req: KeyRequest = serde_json::from_value(body.clone())
        .map_err(|e| error_response(&format!("请求体解析失败: {e}"), StatusCode::BAD_REQUEST))?;
    // 普通用户创建的令牌强制归属本人（对齐 new-api：用户只能创建自己的令牌）
    let user_id = if user.is_admin() {
        req.user_id
    } else {
        Some(user.id.clone())
    };
    let group = resolve_token_create_group(user.is_admin(), req.group)?;
    // 最大并发（创建时可选）：非法值（超上限）直接 400，不落库。
    let max_concurrent = validate_max_concurrent(req.max_concurrent)?;
    let opts = CreateApiKeyOptions {
        name: req.name,
        user_id,
        group,
        allowed_models: req.allowed_models,
        allowed_providers: req.allowed_providers,
        allowed_accounts: req.allowed_accounts,
        allowed_routing_groups: req.allowed_routing_groups,
        expires_at: req.expires_at,
        quota_limit: req.quota_limit.filter(|&quota| quota != 0),
        ip_limit: req.ip_limit,
        max_concurrent,
        provider_list_mode: req.provider_list_mode.unwrap_or_default(),
        account_list_mode: req.account_list_mode.unwrap_or_default(),
        routing_group_list_mode: req.routing_group_list_mode.unwrap_or_default(),
        model_list_mode: req.model_list_mode.unwrap_or_default(),
        custom_key: req.custom_key,
    };
    // 用量限额（创建时可选）：先严格校验，非法直接 400，不落库。
    // 键缺失 / `null` / 全空对象均归一为「不限制」（创建记录本无旧值可保护）。
    let usage_limit = parse_usage_limit(object)?.flatten();
    match state.api_key_store.generate_with_options(opts) {
        Ok(k) => {
            // 限额是旁路 KV（不改 ApiKey 结构体），创建成功后写；失败仅告警
            //（Key 已建成，限额丢失不影响可用性，但要让运维看得见）。
            if let Some(limit) = &usage_limit {
                if let Err(message) = crate::key_usage::save_limit(&k.id, Some(limit)) {
                    tracing::warn!("保存 API Key「{}」用量限额失败：{message}", k.name);
                }
            }
            super::common::record_audit(
                &state,
                &user.email,
                "token.create",
                &k.name,
                None,
                Some(json!({ "id": k.id, "user_id": k.user_id })),
            );
            // F01（契约1）：创建响应一次性返回完整明文密钥
            let mut data = mask_token(&k);
            data["plain_key"] = json!(k.key.clone());
            data = with_usage(
                data,
                usage_limit.as_ref(),
                crate::key_usage::KeyUsageSnapshot::empty(crate::key_usage::PeriodBounds::for_now(
                    crate::key_usage::now_ms(),
                ))
                .to_json(usage_limit.as_ref()),
            );
            Ok(Json(json!({ "success": true, "data": data })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to create token: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 更新 API Key
pub async fn handle_update_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<UpdateTokenRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let is_admin = user.is_admin();
    // 非管理员只能修改自己的令牌
    if !is_admin {
        let owns = state
            .api_key_store
            .list()
            .iter()
            .any(|k| k.id == id && k.user_id.as_deref() == Some(user.id.as_str()));
        if !owns {
            return Err(error_response("Token not found", StatusCode::NOT_FOUND));
        }
        // 普通用户不可修改令牌分组（对齐 new-api：分组由管理员分配）
        if body.group.is_some() {
            return Err(error_response(
                "普通用户不能修改分组",
                StatusCode::FORBIDDEN,
            ));
        }
    }
    // 状态白名单：任意字符串会破坏 validate_request 的 is_enabled 判定语义
    if let Some(s) = &body.status {
        let valid = matches!(
            s.as_str(),
            "active" | "disabled" | "expired" | "enable" | "enabled" | "disable" | "banned"
        );
        if !valid {
            return Err(error_response("无效的令牌状态", StatusCode::BAD_REQUEST));
        }
    }
    // 最后一把 Key 保护（对标 Agent2API 2.9.1）：把唯一可用的 Key 停用/置为
    // 过期前拒绝，提示先新建。删除路径同款保护见 handle_delete_token。
    // 目标 Key 本身不可用（已停用/已过期）时 would_drop_last_enabled 返回
    // false，重复停用不会误拦。
    if let Some(s) = &body.status {
        let will_enable = matches!(s.as_str(), "active" | "enable" | "enabled");
        if !will_enable && state.api_key_store.would_drop_last_enabled(&id) {
            return Err(error_response(LAST_KEY_GUARD_MSG, StatusCode::CONFLICT));
        }
    }
    // 用量限额（三态）：先严格校验，非法直接 400。
    let usage_limit: Option<Option<crate::key_usage::KeyUsageLimit>> =
        match body.usage_limit.as_ref() {
            None => None,             // 键缺失：不动
            Some(None) => Some(None), // 显式 null：清空
            Some(Some(value)) => match crate::key_usage::KeyUsageLimit::parse_strict(value) {
                Ok(limit) => Some(limit),
                Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
            },
        };
    // 最大并发（三态）：先校验上限，非法直接 400。None=不动；Some(None)=清空；
    // Some(Some(n))=设置。
    let max_concurrent: Option<Option<u32>> = match body.max_concurrent {
        None => None,
        Some(value) => Some(validate_max_concurrent(value)?),
    };
    let expires_at_patch = match resolve_expires_at_patch(&body) {
        Ok(patch) => patch,
        Err(message) => return Err(error_response(&message, StatusCode::BAD_REQUEST)),
    };
    match state.api_key_store.update(&id, |k| {
        if let Some(n) = &body.name {
            k.name = n.clone();
        }
        if is_admin {
            if let Some(g) = &body.group {
                k.group = g.clone();
            }
        }
        if let Some(m) = &body.allowed_models {
            k.allowed_models = Some(m.clone());
        }
        // 白名单更新：显式传数组才覆盖；空数组与 None 同义（不限）——
        // handler 与 store.update 双侧都做归一化，防写入双语义
        if let Some(p) = &body.allowed_providers {
            k.allowed_providers = if p.is_empty() { None } else { Some(p.clone()) };
        }
        if let Some(a) = &body.allowed_accounts {
            k.allowed_accounts = if a.is_empty() { None } else { Some(a.clone()) };
        }
        if let Some(g) = &body.allowed_routing_groups {
            k.allowed_routing_groups = if g.is_empty() { None } else { Some(g.clone()) };
        }
        // 名单模式（对齐 A2A v3.7.4 ListMode）：显式传才覆盖，空串归 allow
        if let Some(m) = &body.provider_list_mode {
            k.provider_list_mode = m.clone();
        }
        if let Some(m) = &body.account_list_mode {
            k.account_list_mode = m.clone();
        }
        if let Some(m) = &body.routing_group_list_mode {
            k.routing_group_list_mode = m.clone();
        }
        if let Some(m) = &body.model_list_mode {
            k.model_list_mode = m.clone();
        }
        apply_token_limits(&body, k);
        if let Some(expiry) = expires_at_patch {
            k.expires_at = expiry;
        }
        if let Some(ip) = &body.ip_limit {
            k.ip_limit = Some(ip.clone());
        }
        if let Some(mc) = max_concurrent {
            k.max_concurrent = mc;
        }
        if let Some(s) = &body.status {
            k.status = match s.as_str() {
                "active" | "enable" | "enabled" => "active",
                "disabled" | "disable" | "banned" => "disabled",
                _ => "expired",
            }
            .to_string();
        }
    }) {
        Ok(k) => {
            // 限额是旁路 KV：三态语义在这里落地（None=不动 / Some(None)=清空 /
            // Some(Some)=设置）。失败仅告警（Key 本身已更新成功）。
            if let Some(target) = &usage_limit {
                if let Err(message) = crate::key_usage::save_limit(&k.id, target.as_ref()) {
                    tracing::warn!("保存 API Key「{}」用量限额失败：{message}", k.name);
                }
            }
            let limit = crate::key_usage::load_limit(&k.id);
            let usage = crate::key_usage::snapshot_for(&k.id).to_json(limit.as_ref());
            let in_flight = crate::key_usage::in_flight_all()
                .get(&k.id)
                .copied()
                .unwrap_or(0);
            let mut data = with_usage(mask_token(&k), limit.as_ref(), usage);
            if let Some(map) = data.as_object_mut() {
                map.insert("in_flight".to_string(), json!(in_flight));
            }
            Ok(Json(json!({
                "success": true,
                "data": data,
            })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to update token: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// An explicit clear affects only the cap/deadline, not lifetime usage, existing
/// reservations, or the key status. Older clients used zero for clearing quota.
fn apply_token_limits(body: &UpdateTokenRequest, key: &mut ApiKey) {
    if let Some(expiry) = body.expires_at {
        key.expires_at = expiry;
    }
    if let Some(limit) = body.quota_limit {
        key.quota_limit = limit.filter(|&quota| quota != 0);
    }
}

/// 删除 API Key
pub async fn handle_delete_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    if !user.is_admin() {
        let owns = state
            .api_key_store
            .list()
            .iter()
            .any(|k| k.id == id && k.user_id.as_deref() == Some(user.id.as_str()));
        if !owns {
            return Err(error_response("Token not found", StatusCode::NOT_FOUND));
        }
    }
    // 最后一把 Key 保护（对标 Agent2API 2.9.1）：删除后若系统不再有可用
    // Key，拒绝并提示先新建。放在所有权校验之后：越权请求仍按 404 处理，
    // 不向普通用户泄露「这是系统最后一把 Key」的信息。
    if state.api_key_store.would_drop_last_enabled(&id) {
        return Err(error_response(LAST_KEY_GUARD_MSG, StatusCode::CONFLICT));
    }
    match state.api_key_store.delete(&id) {
        Ok(_) => {
            // 删 Key 顺带清理用量限额与独立台账（与 Agent2API `keys_api` 同口径）
            crate::key_usage::forget_key(&id);
            super::common::record_audit(&state, &user.email, "token.delete", &id, None, None);
            Ok(Json(json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete token: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// 克隆 API Key（对齐 A2A v3.7.4 `POST /api/keys/{id}/clone`）。
///
/// 继承全部配置（分组、四维名单与名单模式、过期、额度、IP、最大并发、
/// 用量限额），生成新 id 与新随机密钥；已用额度与用量台账不继承。
/// 响应只回脱敏新 Key（明文不下发，避免复制动作扩大凭据可见面）。
pub async fn handle_clone_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let is_admin = user.is_admin();
    let source = state
        .api_key_store
        .list()
        .into_iter()
        .find(|k| k.id == id && (is_admin || k.user_id.as_deref() == Some(user.id.as_str())))
        .ok_or_else(|| error_response("Token not found", StatusCode::NOT_FOUND))?;
    let created = state.api_key_store.clone_key(&source.id).map_err(|e| {
        error_response(
            &format!("Failed to clone token: {e}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    super::common::record_audit(
        &state,
        &user.email,
        "token.clone",
        &created.name,
        None,
        Some(json!({ "id": created.id, "source": source.id })),
    );
    Ok(Json(
        json!({ "success": true, "data": mask_token(&created) }),
    ))
}

/// 重置 API Key 使用量
pub async fn handle_reset_token_used(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    if !user.is_admin() {
        let owns = state
            .api_key_store
            .list()
            .iter()
            .any(|k| k.id == id && k.user_id.as_deref() == Some(user.id.as_str()));
        if !owns {
            return Err(error_response("Token not found", StatusCode::NOT_FOUND));
        }
    }
    if state.api_key_store.reset_used_quota(&id) {
        Ok(Json(json!({ "success": true, "data": null })))
    } else {
        Err(error_response("Token not found", StatusCode::NOT_FOUND))
    }
}

/// 重置 API Key 的用量限额台账（对齐 Agent2API v3.6.1
/// `POST /api/keys/{id}/reset-usage`）。
///
/// 只清独立台账 `api_key_usage_events`，不动 `used_quota`（那是额度计费，
/// 由 [`handle_reset_token_used`] 负责）。返回最新用量快照，供前端就地刷新。
pub async fn handle_reset_token_usage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user = verify_user(&state, &headers).await?;
    let is_admin = user.is_admin();
    let target = state
        .api_key_store
        .list()
        .into_iter()
        .find(|k| k.id == id && (is_admin || k.user_id.as_deref() == Some(user.id.as_str())))
        .ok_or_else(|| error_response("Token not found", StatusCode::NOT_FOUND))?;
    if let Err(message) = crate::key_usage::clear_key(&id) {
        return Err(error_response(&message, StatusCode::INTERNAL_SERVER_ERROR));
    }
    super::common::record_audit(
        &state,
        &user.email,
        "token.reset_usage",
        &target.name,
        None,
        None,
    );
    let limit = crate::key_usage::load_limit(&id);
    let usage = crate::key_usage::snapshot_for(&id).to_json(limit.as_ref());
    let in_flight = crate::key_usage::in_flight_all()
        .get(&id)
        .copied()
        .unwrap_or(0);
    let mut data = with_usage(mask_token(&target), limit.as_ref(), usage);
    if let Some(map) = data.as_object_mut() {
        map.insert("in_flight".to_string(), json!(in_flight));
    }
    Ok(Json(json!({
        "success": true,
        "data": data,
    })))
}

#[cfg(test)]
mod tests {
    use super::{
        parse_expires_at_ms, provider_candidates, resolve_expires_at_patch, Channel,
        UpdateTokenRequest,
    };
    use axum::http::StatusCode;

    fn channel(value: serde_json::Value) -> Channel {
        serde_json::from_value(value).expect("Channel 反序列化")
    }

    #[test]
    fn token_update_distinguishes_omitted_limits_from_explicit_clear() {
        use super::{apply_token_limits, ApiKey, UpdateTokenRequest};
        use serde_json::json;

        let mut key: ApiKey = serde_json::from_value(json!({
            "id": "fixture", "key": "sk-fixture", "name": "test",
            "created_at": 0, "last_used_at": null,
            "expires_at": 1, "quota_limit": 100, "used_quota": 100,
            "overdraft_quota": 7,
            "reservations": [{ "token": 1, "amount": 2, "at": 1 }]
        }))
        .unwrap();
        assert!(key.is_expired());
        assert!(key.is_quota_exhausted());

        let rename: UpdateTokenRequest =
            serde_json::from_value(json!({ "name": "changed" })).unwrap();
        assert!(rename.group.is_none());
        assert!(rename.expires_at.is_none());
        assert!(rename.quota_limit.is_none());
        apply_token_limits(&rename, &mut key);
        assert_eq!(key.expires_at, Some(1));
        assert_eq!(key.quota_limit, Some(100));

        let clear: UpdateTokenRequest =
            serde_json::from_value(json!({ "expires_at": null, "quota_limit": null })).unwrap();
        assert_eq!(clear.expires_at, Some(None));
        assert_eq!(clear.quota_limit, Some(None));
        apply_token_limits(&clear, &mut key);
        assert!(!key.is_expired());
        assert!(!key.is_quota_exhausted());
        assert_eq!(key.used_quota, 100);
        assert_eq!(key.overdraft_quota, 7);
        assert_eq!(key.reserved_total(), 2);

        let set: UpdateTokenRequest =
            serde_json::from_value(json!({ "expires_at": 42, "quota_limit": 30 })).unwrap();
        apply_token_limits(&set, &mut key);
        assert_eq!(key.expires_at, Some(42));
        assert_eq!(key.quota_limit, Some(30));
        assert!(key.is_quota_exhausted());

        let legacy_clear: UpdateTokenRequest =
            serde_json::from_value(json!({ "quota_limit": 0 })).unwrap();
        apply_token_limits(&legacy_clear, &mut key);
        assert_eq!(key.quota_limit, None);
        assert_eq!(key.expires_at, Some(42));
        assert_eq!(key.used_quota, 100);
    }

    #[test]
    fn provider_candidates_ignore_legacy_channels_even_with_a_native_provider_name() {
        use serde_json::json;

        let channels = [
            channel(json!({
                "id": "legacy-shared", "name": "legacy", "channel_type": "plugin",
                "plugin_provider": "anthropic", "priority": 100,
                "models": ["shared", "legacy-only"], "discovered_models": ["legacy-found"]
            })),
            channel(json!({
                "id": "legacy-unique", "name": "legacy", "channel_type": "plugin",
                "plugin_provider": "kiro", "models": ["shared"]
            })),
            channel(json!({
                "id": "account", "name": "legacy", "channel_type": "account",
                "models": ["shared"]
            })),
            channel(json!({
                "id": "native", "name": "native", "channel_type": "anthropic",
                "models": ["shared"], "discovered_models": ["native-found"]
            })),
        ];
        let (providers, models) = provider_candidates(&channels);
        assert_eq!(providers, ["anthropic"]);
        assert_eq!(models, json!({"anthropic": ["native-found", "shared"]}));

        let (providers, models) = provider_candidates(&channels[..3]);
        assert!(providers.is_empty());
        assert_eq!(models, json!({}));
    }

    /// 最大并发校验：0/None = 不限；≤ 上限通过；超上限 400。
    #[test]
    fn max_concurrent_validation_bounds() {
        use super::validate_max_concurrent;
        assert_eq!(validate_max_concurrent(None).unwrap(), None);
        assert_eq!(validate_max_concurrent(Some(0)).unwrap(), None);
        assert_eq!(validate_max_concurrent(Some(2)).unwrap(), Some(2));
        assert_eq!(
            validate_max_concurrent(Some(crate::key_usage::MAX_KEY_CONCURRENT)).unwrap(),
            Some(crate::key_usage::MAX_KEY_CONCURRENT)
        );
        let err = validate_max_concurrent(Some(crate::key_usage::MAX_KEY_CONCURRENT + 1))
            .expect_err("超上限应 400");
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn token_creation_reserves_non_default_group_assignment_for_admins() {
        use super::resolve_token_create_group;

        for supplied_default in [None, Some("default".into())] {
            assert_eq!(
                resolve_token_create_group(false, supplied_default).unwrap(),
                "default"
            );
        }
        let denied = resolve_token_create_group(false, Some("fixture-group".into())).unwrap_err();
        assert_eq!(denied.0, StatusCode::FORBIDDEN);
        assert_eq!(
            resolve_token_create_group(true, Some("fixture-group".into())).unwrap(),
            "fixture-group"
        );
        assert_eq!(resolve_token_create_group(true, None).unwrap(), "default");
    }

    #[test]
    fn admin_user_filter_lists_system_tokens_without_requiring_all_flag() {
        use super::token_list_view_all;

        assert!(!token_list_view_all(
            false,
            Some("1"),
            Some("owner@example.test")
        ));
        assert!(!token_list_view_all(
            false,
            None,
            Some("owner@example.test")
        ));
        assert!(token_list_view_all(true, Some("1"), None));
        assert!(token_list_view_all(true, Some(" true "), None));
        assert!(!token_list_view_all(true, Some("0"), None));
        assert!(!token_list_view_all(true, None, Some("   ")));
        // 管理员仅带 user 筛选时也必须进入全系统解析，否则筛选被静默忽略。
        assert!(token_list_view_all(true, None, Some("owner@example.test")));
        assert!(token_list_view_all(true, Some("1"), Some("owner-id")));
    }

    #[test]
    fn update_request_accepts_camel_case_aliases() {
        let camel: UpdateTokenRequest = serde_json::from_value(serde_json::json!({
            "allowedModels": ["m1"],
            "allowedProviders": ["openai_compatible"],
            "allowedAccounts": ["a1"],
            "allowedRoutingGroups": ["g1"],
            "providerListMode": "deny",
            "accountListMode": "deny",
            "routingGroupListMode": "deny",
            "modelListMode": "deny",
            "maxConcurrent": 3,
            "quotaLimit": 100,
            "usageLimit": null,
            "ipLimit": ["10.0.0.1"],
            "expiresAt": 1_900_000_000_123_i64
        }))
        .unwrap();
        assert_eq!(
            camel.allowed_models.as_deref(),
            Some(&["m1".to_string()][..])
        );
        assert_eq!(camel.max_concurrent, Some(Some(3)));
        assert_eq!(camel.quota_limit, Some(Some(100)));
        assert_eq!(camel.usage_limit, Some(None));
        assert_eq!(
            resolve_expires_at_patch(&camel).unwrap(),
            Some(Some(1_900_000_000))
        );
    }

    #[test]
    fn expires_at_patch_precedence_and_validation() {
        use serde_json::json;
        let secs_only: UpdateTokenRequest =
            serde_json::from_value(json!({ "expires_at": 1_700_000_000 })).unwrap();
        assert_eq!(
            resolve_expires_at_patch(&secs_only).unwrap(),
            Some(Some(1_700_000_000))
        );
        let both: UpdateTokenRequest = serde_json::from_value(
            json!({ "expires_at": 1_700_000_000, "expiresAt": 1_900_000_000_000_i64 }),
        )
        .unwrap();
        assert_eq!(
            resolve_expires_at_patch(&both).unwrap(),
            Some(Some(1_700_000_000))
        );
        let cleared: UpdateTokenRequest =
            serde_json::from_value(json!({ "expiresAt": null })).unwrap();
        assert_eq!(resolve_expires_at_patch(&cleared).unwrap(), Some(None));
        let omitted: UpdateTokenRequest = serde_json::from_value(json!({ "name": "x" })).unwrap();
        assert_eq!(resolve_expires_at_patch(&omitted).unwrap(), None);
        assert_eq!(
            parse_expires_at_ms(&json!("1900000000123")),
            Some(1_900_000_000)
        );
        for bad in [json!(0), json!(-5), json!("soon")] {
            assert!(
                parse_expires_at_ms(&bad).is_none(),
                "{bad} should be rejected"
            );
        }
    }
}
