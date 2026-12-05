//! 自定义提供商管理 API（对照 Agent2API 3.6.1 `api/custom_providers.rs`）。
//!
//! 路径与 A2A 完全一致（五条）：
//! - `GET  /api/custom-providers`            → `{providers: [...]}`（按 createdAt 升序）
//! - `POST /api/custom-providers`             → 新建提供商 +（带 apiKey 时）首个账号
//! - `POST /api/custom-providers/update`      → `{id, name?, protocol?, baseUrl?, enabled?}`
//! - `POST /api/custom-providers/remove`      → `{id}`，级联删账号 + 摘 Key 白名单
//! - `POST /api/custom-providers/models`      → `{providerId, models, mappings}` 整表保存
//! - `POST /api/custom-providers/fetch-models`→ `{providerId}` 服务端代理拉上游清单
//!
//! 与 A2A 的两处**有意差异**（形状/语义映射，不伪造）：
//! 1. **首个账号**：A2A 无条件建（空 key 也建）；AIGX 仅在 `apiKey` 非空时建 ——
//!    空 key 账号在 AIGX 数据面会发出空 `Authorization` 头（bridge 不拒绝），
//!    造出来就是一个永远 401 的僵尸账号。账号 base_url 留空 = 跟随提供商
//!    地址（A2A issue #455 的结论，AIGX `build_bridge` 同语义支持）。
//! 2. **Key 白名单**：A2A 之外 AIGX 的响应不带账号整表 `list`（A2A 前端就地
//!    重绘账号页用；AIGX 账号页走 `/api/account-sessions` 自己的视图，这里
//!    不复制那份脱敏逻辑）。
//!
//! 响应信封 `{success:true,data:...}` 与 AIGX 管理面一致（A2A `ok_json` 同形）。
//! 全部 `verify_admin`：写配置（`custom_provider:*` 键）+ 写账号库 + fetch-models
//! 真打上游，与 A2A「protected / 与 /api/models/manage 同级敏感」对齐。

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use axum::routing::{get, post};
use serde_json::{json, Map, Value};

use super::common::{error_response, verify_admin};
use crate::account_session::custom_providers::CustomProviders;
use crate::api::openai::AppState;
use crate::channel::{Channel, ChannelType};

/// 单个提供商记录在响应里允许的最大体积（防前端把超大 models 表写进来后
/// 列表接口被一条记录撑爆；A2A 无此护栏，AIGX 按管理面通用口径加一道）。
const MAX_RECORD_BYTES: usize = 256 * 1024;

/// 管理面路由（由 main.rs `.merge(...)` 接入）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route(
            "/api/custom-providers",
            get(handle_list_custom_providers).post(handle_create_custom_provider),
        )
        .route(
            "/api/custom-providers/update",
            post(handle_update_custom_provider),
        )
        .route(
            "/api/custom-providers/remove",
            post(handle_remove_custom_provider),
        )
        .route(
            "/api/custom-providers/models",
            post(handle_set_custom_models),
        )
        .route(
            "/api/custom-providers/fetch-models",
            post(handle_fetch_custom_models),
        )
}

/// 解析请求体为 JSON 对象（空 body = `{}`，与 A2A `parse_body` 同语义）。
fn body_object(body: &Bytes) -> Result<Map<String, Value>, (StatusCode, Json<Value>)> {
    if body.is_empty() {
        return Ok(Map::new());
    }
    if body.len() > MAX_RECORD_BYTES {
        return Err(error_response("请求体过大", StatusCode::PAYLOAD_TOO_LARGE));
    }
    let parsed: Value = serde_json::from_slice(body).map_err(|error| {
        error_response(
            &format!("请求不是有效 JSON：{error}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    match parsed {
        Value::Object(object) => Ok(object),
        _ => Err(error_response(
            "请求体必须是 JSON 对象",
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 对象里的字符串字段（非字符串 / 缺省 → None）。
fn str_field<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str).map(str::trim)
}

/// baseUrl 的 SSRF 校验（与 `/api/account-sessions` 同口径）：网关会主动请求
/// 这个地址（fetch-models / 转发探活），不能放行内网 / 环回 / 云元数据端点。
/// 未开 allow_internal_upstream 时由 net_guard 拒绝。
fn guard_base_url(
    config: &crate::config::AppConfig,
    raw: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    if raw.is_empty() {
        return Ok(());
    }
    crate::net_guard::validate_outbound_url(raw, config.usage.allow_internal_upstream)
        .map_err(|rej| error_response(&rej.message(), StatusCode::BAD_REQUEST))
}

/// 单例未安装 → 503（管理端点先于 install 接线时会走到这里；功能不静默半开）。
fn require_store() -> Result<&'static std::sync::Arc<CustomProviders>, (StatusCode, Json<Value>)> {
    crate::account_session::custom_providers::current()
        .ok_or_else(|| error_response("自定义提供商存储尚未安装", StatusCode::SERVICE_UNAVAILABLE))
}

/// GET /api/custom-providers —— 全部自定义提供商（createdAt 升序，存储层保证）。
///
/// A2A 会给每个模型补 effectiveCapabilities / 计价等元信息；AIGX 的自定义家
/// 没有 models.dev 补值层，原样返回用户自己维护的清单，不伪造。
pub async fn handle_list_custom_providers(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let providers = crate::account_session::custom_providers::list();
    Ok(Json(json!({
        "success": true,
        "data": { "providers": providers },
    })))
}

/// 找/建该提供商的账号型承载渠道（同名幂等复用，与 auto_channel 同口径）。
/// 第二个返回值 = 是否**本次新建**（回滚时只删自己建的，复用的存量渠道不动）。
fn ensure_account_channel(state: &AppState, name: &str) -> Result<(Channel, bool), String> {
    let display = if name.trim().is_empty() {
        "自定义供应商"
    } else {
        name.trim()
    };
    let channel_name = format!("{display} 账号池");
    let existing = state
        .channel_store
        .list()
        .into_iter()
        .find(|ch| ch.channel_type == ChannelType::Account && ch.name == channel_name);
    if let Some(channel) = existing {
        return Ok((channel, false));
    }
    let channel = Channel {
        id: String::new(),
        name: channel_name,
        channel_type: ChannelType::Account,
        // 账号型渠道的地址由账号携带（这里账号留空 = 跟随提供商 baseUrl）
        base_url: String::new(),
        backup_base_urls: Vec::new(),
        api_key: String::new(),
        api_keys: Vec::new(),
        priority: 0,
        weight: 1,
        status: "enabled".to_string(),
        models: Vec::new(),
        account_id: String::new(),
        plugin_provider: String::new(),
        model_mapping: std::collections::HashMap::new(),
        cost_pricing: std::collections::HashMap::new(),
        last_error: None,
        last_used_at: None,
        discovered_models: Vec::new(),
        response_time: None,
        test_time: None,
        balance: None,
        credit: None,
        quirks: Default::default(),
        balance_scheme: String::new(),
        balance_unit: String::new(),
        balance_query_interval_secs: None,
        balance_last_query_at: None,
        balance_last_error: None,
        created_at: 0,
        updated_at: 0,
    };
    state
        .channel_store
        .add(channel)
        .map(|channel| (channel, true))
        .map_err(|e| format!("创建承载渠道失败：{e}"))
}

/// 账号的最小管理视图（不含凭据 —— 凭据密文不该出现在任何响应里）。
fn account_view(session: &crate::account_session::model::AccountSession) -> Value {
    json!({
        "id": session.id,
        "name": session.name,
        "provider": session.provider,
        "channelId": session.channel_id,
        "status": session.status,
        "enabled": session.is_enabled(),
    })
}

/// 建首个账号（apiKey 非空时）：账号 base_url 留空 = 跟随提供商地址
/// （A2A issue #455：地址抄进账号会挡住「以后改提供商地址」）。
fn create_first_account(
    state: &AppState,
    provider_id: &str,
    provider_name: &str,
    api_key: &str,
) -> Result<Value, (String, bool)> {
    // Err(信息, 是否本次新建了渠道) —— 新建的渠道在账号失败时要一并回滚
    let (channel, channel_created) =
        ensure_account_channel(state, provider_name).map_err(|message| (message, false))?;
    let mut session = crate::account_session::model::AccountSession::new(
        channel.id.clone(),
        provider_name.to_string(),
    );
    session.provider = provider_id.to_string();
    // base_url 留空：数据面 build_bridge 回落到提供商记录的 baseUrl
    session.credential.secret = api_key.to_string();
    let saved = state
        .account_sessions
        .upsert(session)
        .map_err(|e| (format!("保存账号失败：{e}"), channel_created))?;
    Ok(account_view(&saved))
}

/// POST /api/custom-providers —— 新建提供商（+ apiKey 非空时首个账号）。
///
/// 两步写入带回滚：账号失败时删掉刚建的提供商记录与本次新建的渠道，
/// 不留「看不见但存在」的半成品（A2A create_custom_provider 同款纪律）。
pub async fn handle_create_custom_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let object = body_object(&body)?;
    let payload = Value::Object(object.clone());
    // SSRF 预检在 core 校验之前：形状合法但打内网的地址直接拒
    if let Some(base) = str_field(&object, "baseUrl") {
        guard_base_url(&config, base)?;
    }
    let providers = require_store()?;
    let provider = providers
        .create(&payload)
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    let provider_id = provider
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let provider_name = provider
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&provider_id)
        .to_string();
    // 首个账号只在 apiKey 非空时建（模块头差异 1 的理由）
    let api_key = str_field(&object, "apiKey")
        .or_else(|| str_field(&object, "api_key"))
        .unwrap_or_default();
    let account = if api_key.is_empty() {
        None
    } else {
        match create_first_account(&state, &provider_id, &provider_name, api_key) {
            Ok(view) => Some(view),
            Err((message, channel_created)) => {
                // 回滚：先撤本次新建的渠道（账号没建成，渠道必然是空的），
                // 再撤提供商记录。回滚失败只记日志，不叠加报错盖住第一因。
                if channel_created {
                    if let Some(channel) = state.channel_store.list().into_iter().find(|ch| {
                        ch.channel_type == ChannelType::Account
                            && ch.name == format!("{provider_name} 账号池")
                    }) {
                        let _ = state.channel_store.remove(&channel.id);
                    }
                }
                if let Err(rollback) = providers.remove(&provider_id) {
                    tracing::warn!(
                        "[CustomProvider] 回滚新建的提供商 {provider_id} 失败: {rollback}"
                    );
                }
                return Err(error_response(&message, StatusCode::BAD_REQUEST));
            }
        }
    };
    tracing::info!("[CustomProvider] 新建自定义提供商「{provider_name}」（{provider_id}）");
    Ok(Json(json!({
        "success": true,
        "data": {
            "provider": provider,
            "account": account,
            "created": account.is_some(),
        },
    })))
}

/// POST /api/custom-providers/update —— patch 更新（缺省字段不动）。
///
/// 改了 baseUrl 且值真的变化时，清掉名下**等于旧地址**的账号覆盖项，
/// 让它们回到「跟随提供商」（A2A issue #455 的同款处理；逐字相等才清，
/// 有意指向另一地址的覆盖项保留）。
pub async fn handle_update_custom_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    let object = body_object(&body)?;
    let id = str_field(&object, "id").unwrap_or_default().to_string();
    if id.is_empty() {
        return Err(error_response("缺少提供商 id", StatusCode::BAD_REQUEST));
    }
    if let Some(base) = str_field(&object, "baseUrl") {
        guard_base_url(&config, base)?;
    }
    let providers = require_store()?;
    // 先取旧值：404 分流 + 地址变化的清理都要它
    let before = crate::account_session::custom_providers::get(&id);
    let updated = providers
        .update(&id, &Value::Object(object))
        .map_err(|message| {
            // 「不存在」给 404，校验失败给 400（A2A 同款分流）
            let status = if before.is_none() {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            error_response(&message, status)
        })?;
    // 地址变化 → 清旧地址覆盖项（失败不回滚提供商，只记日志：残留项还能
    // 从账号设置里手动「改回跟随提供商」）
    let before_base = before
        .as_ref()
        .and_then(|item| item.get("baseUrl"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_string();
    let after_base = updated
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_end_matches('/')
        .to_string();
    if !before_base.is_empty() && before_base != after_base {
        let cleared: Vec<String> = state
            .account_sessions
            .all()
            .into_iter()
            .filter(|session| {
                session.provider == id
                    && !session.base_url.trim_end_matches('/').is_empty()
                    && session.base_url.trim_end_matches('/') == before_base
            })
            .map(|mut session| {
                session.base_url = String::new();
                let name = session.name.clone();
                if let Err(error) = state.account_sessions.upsert(session) {
                    tracing::warn!("[CustomProvider] 清理账号 {name} 旧地址覆盖项失败：{error}");
                }
                name
            })
            .collect();
        if !cleared.is_empty() {
            tracing::info!(
                "[CustomProvider] 已把 {} 个账号的旧地址覆盖项改回「跟随提供商」",
                cleared.len()
            );
        }
    }
    Ok(Json(
        json!({ "success": true, "data": { "provider": updated } }),
    ))
}

/// POST /api/custom-providers/remove —— 删提供商 + 级联删名下账号 + 从各
/// API Key 的「可用提供商」白名单里摘掉这家。
///
/// 白名单清理语义与 A2A `strip_provider_from_allowlists` 一致：摘完已无任何
/// 可用提供商的 Key 恢复成「不限制」——那是权限从「谁都进不来」变回
/// 「哪家都能进」，必须在响应里报出来（`keysUnrestricted`），不能静默。
pub async fn handle_remove_custom_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let object = body_object(&body)?;
    let id = str_field(&object, "id").unwrap_or_default().to_string();
    if id.is_empty() {
        return Err(error_response("缺少提供商 id", StatusCode::BAD_REQUEST));
    }
    let providers = require_store()?;
    // 404 判定不解析 core 错误文案（那是字符串，靠它分流太脆）
    if crate::account_session::custom_providers::get(&id).is_none() {
        return Err(error_response(
            &format!("自定义提供商不存在: {id}"),
            StatusCode::NOT_FOUND,
        ));
    }
    let accounts_removed = providers
        .remove_with_accounts(&id, &state.account_sessions)
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    // 白名单在删家**之后**（A2A 同序）：反过来的话第二步失败会留下
    // 「限制已松开、家却还在」的静默放宽权限状态。
    let mut keys_updated = 0usize;
    let mut keys_unrestricted = 0usize;
    for key in state.api_key_store.list() {
        let Some(allow) = key.allowed_providers.clone() else {
            continue;
        };
        if !allow.iter().any(|provider| provider == &id) {
            continue;
        }
        // 摘前是 1 家 → 摘完变空 → `normalize_model_list` 会把它归一成 None
        //（不限制）。计数口径：按「这次更新让它变不限制」算。
        let becomes_unrestricted = allow.len() == 1;
        if state
            .api_key_store
            .update(&key.id, |api_key| {
                if let Some(list) = api_key.allowed_providers.as_mut() {
                    list.retain(|provider| provider != &id);
                }
            })
            .is_ok()
        {
            keys_updated += 1;
            if becomes_unrestricted {
                keys_unrestricted += 1;
            }
        }
    }
    tracing::info!(
        "[CustomProvider] 删除自定义提供商 {id}，级联清除 {accounts_removed} 个账号，{} 把 Key 的白名单被更新",
        keys_updated
    );
    Ok(Json(json!({
        "success": true,
        "data": {
            "removed": 1,
            "accountsRemoved": accounts_removed,
            "keysUpdated": keys_updated,
            "keysUnrestricted": keys_unrestricted,
        },
    })))
}

/// POST /api/custom-providers/models —— 整表保存模型清单与映射。
pub async fn handle_set_custom_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let object = body_object(&body)?;
    let provider_id = str_field(&object, "providerId")
        .unwrap_or_default()
        .to_string();
    if provider_id.is_empty() {
        return Err(error_response("缺少提供商 id", StatusCode::BAD_REQUEST));
    }
    let providers = require_store()?;
    let models = object.get("models").cloned().unwrap_or(Value::Null);
    let mappings = object.get("mappings").cloned().unwrap_or(Value::Null);
    let updated = providers
        .set_models(&provider_id, &models, &mappings)
        .map_err(|message| {
            let status = if crate::account_session::custom_providers::get(&provider_id).is_none() {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            error_response(&message, status)
        })?;
    Ok(Json(
        json!({ "success": true, "data": { "provider": updated } }),
    ))
}

/// POST /api/custom-providers/fetch-models —— 服务端代理拉取上游模型清单。
///
/// - 管理员鉴权（真打上游一次 GET，与 A2A protected 同级敏感）；
/// - 超时 15s 在 core 层内建（`fetch_upstream_models` 的 client timeout），
///   不会挂死 handler；
/// - **不落盘**：返回给前端确认后再走 /models 整表保存（两步式）。
pub async fn handle_fetch_custom_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let object = body_object(&body)?;
    let provider_id = str_field(&object, "providerId")
        .unwrap_or_default()
        .to_string();
    if provider_id.is_empty() {
        return Err(error_response("缺少提供商 id", StatusCode::BAD_REQUEST));
    }
    if crate::account_session::custom_providers::get(&provider_id).is_none() {
        return Err(error_response(
            &format!("自定义提供商不存在: {provider_id}"),
            StatusCode::NOT_FOUND,
        ));
    }
    let models = crate::account_session::custom_providers::fetch_upstream_models(
        &provider_id,
        &state.account_sessions,
    )
    .await
    .map_err(|message| {
        // 上游/网络失败 502（重试或换线路），不是用户改设置能解决的
        error_response(&message, StatusCode::BAD_GATEWAY)
    })?;
    Ok(Json(
        json!({ "success": true, "data": { "models": models } }),
    ))
}

#[cfg(test)]
mod tests {
    /// 账号旧地址覆盖项的匹配口径：尾斜杠归一后逐字相等才清。
    /// （A2A issue #455 的「值逐字相等才清」判据，防止把有意指向另一地址的
    /// 覆盖项误清。）
    #[test]
    fn trailing_slash_normalized_when_matching_old_base() {
        let old = "https://a.com/v1/";
        let account_base = "https://a.com/v1";
        assert_eq!(
            account_base.trim_end_matches('/'),
            old.trim_end_matches('/')
        );
        // 有意的另一地址不受影响
        assert_ne!(
            "https://b.com".trim_end_matches('/'),
            old.trim_end_matches('/')
        );
    }
}
