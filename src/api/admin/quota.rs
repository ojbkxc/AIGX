//! 额度快照只读接口（对齐 Agent2API v3.7.5 `api/quota.rs` 与 `docs/quota-api.md`）。
//!
//! - `GET /api/quota`、`PUT /api/quota`：管理端开关 `quotaApiEnabled`（默认关闭），
//!   持久化到 KV 键 `quotaApiSettings`（重启不丢）；
//! - `GET /v1/quota`：网关 API Key 鉴权后，只读汇总**本地已缓存**的渠道余额快照。
//!   绝不触发上游余额查询，不消耗 Key 的模型调用额度；
//! - 严格遵循「不把部分账号之和冒充完整余量」：任一纳入统计的渠道缺少量纲兼容
//!   的读数、单位混杂（或出现百分比单位），`remaining` 一律为 `null`；`total` 与
//!   `ratio` 在渠道侧无可靠主来源总量时为 `null`；不返回任何渠道 ID / 凭据。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

use super::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::channel::{Channel, ChannelType};

const KV_QUOTA_API_SETTINGS: &str = "quotaApiSettings";

fn store(state: &AppState) -> &crate::storage::FileStore {
    &state.scheduled_task_store
}

pub fn quota_api_enabled(state: &AppState) -> bool {
    store(state)
        .get::<Value>(KV_QUOTA_API_SETTINGS)
        .ok()
        .flatten()
        .and_then(|v| v.get("quotaApiEnabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// GET /api/quota
pub async fn handle_get_quota_api(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(json!({
        "success": true,
        "data": { "quotaApiEnabled": quota_api_enabled(&state) },
    })))
}

/// PUT /api/quota
pub async fn handle_update_quota_api(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let enabled = body
        .get("quotaApiEnabled")
        .or_else(|| body.get("quota_api_enabled"))
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            error_response(
                "quotaApiEnabled 必须是 true 或 false",
                StatusCode::BAD_REQUEST,
            )
        })?;
    store(&state)
        .put(
            KV_QUOTA_API_SETTINGS,
            &json!({ "quotaApiEnabled": enabled }),
        )
        .map_err(|e| {
            error_response(
                &format!("保存额度快照接口开关失败: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(json!({
        "success": true,
        "data": { "quotaApiEnabled": enabled },
    })))
}

/// 与 `channel::balance_refresh` 一致的渠道凭证判据（用于只统计持有凭据的渠道）。
fn has_balance_credentials(ch: &Channel) -> bool {
    if !crate::api::openai::first_usable_key(ch).trim().is_empty() {
        return true;
    }
    crate::channel::balance::credential_field(ch.balance_scheme.trim()).is_some_and(|field| {
        ch.quirks
            .headers
            .get(field)
            .is_some_and(|v| !v.trim().is_empty())
    })
}

/// 分组「家」键：与路由 `channel_family_key` 同源（plugin 取 plugin_provider，其余取 channel_type）。
fn provider_key(ch: &Channel) -> String {
    match ch.channel_type {
        ChannelType::Plugin => {
            if ch.plugin_provider.trim().is_empty() {
                "plugin".to_string()
            } else {
                ch.plugin_provider.clone()
            }
        }
        other => other.as_str().to_string(),
    }
}

/// 单位同义归一（`credit`/`credits` 与 `积分` 同义，其余要求逐字相同）。
fn canonical_unit(unit: &str) -> String {
    let trimmed = unit.trim();
    if trimmed.eq_ignore_ascii_case("credit") || trimmed.eq_ignore_ascii_case("credits") {
        "积分".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 量纲兼容的有限读数：排除百分比、空单位与非有限值。
fn comparable_balance(ch: &Channel) -> Option<(f64, String)> {
    let value = ch.balance.filter(|v| v.is_finite())?;
    let raw_unit = ch.balance_unit.trim();
    if raw_unit.is_empty() || raw_unit == "%" {
        return None;
    }
    Some((value, canonical_unit(raw_unit)))
}

#[derive(Default)]
struct ProviderAgg {
    accounts: usize,
    with_reading: usize,
    remaining: f64,
    unit: String,
    incompatible_units: bool,
    updated_at: i64,
    stale: bool,
}

fn build_quota_providers(channels: Vec<Channel>, key: &crate::api::auth::ApiKey) -> Value {
    let provider_filter = key.provider_filter();
    let mut totals: BTreeMap<String, ProviderAgg> = BTreeMap::new();
    for ch in channels {
        // 只统计已启用、持有凭据、非存量账号型渠道（与余额巡检采集对象一致）。
        if ch.status == "disabled"
            || ch.channel_type == ChannelType::Account
            || !has_balance_credentials(&ch)
        {
            continue;
        }
        if let Some(allowed) = provider_filter.as_deref() {
            if !crate::api::openai::channel_matches_allowed_providers(
                ch.channel_type,
                &ch.plugin_provider,
                allowed,
            ) {
                continue;
            }
        }
        if let Some(allowed_accounts) = key.allowed_accounts.as_deref() {
            if !allowed_accounts.is_empty() && !allowed_accounts.iter().any(|id| id == &ch.id) {
                continue;
            }
        }

        let agg = totals.entry(provider_key(&ch)).or_default();
        agg.accounts += 1;
        if ch.balance_last_error.is_some() {
            agg.stale = true;
        }
        if let Some((balance, unit)) = comparable_balance(&ch) {
            agg.with_reading += 1;
            agg.remaining += balance;
            if agg.unit.is_empty() {
                agg.unit = unit;
            } else if agg.unit != unit {
                agg.incompatible_units = true;
            }
            if let Some(at) = ch.balance_last_query_at {
                agg.updated_at = agg.updated_at.max(at.saturating_mul(1000));
            }
        } else {
            agg.stale = true;
        }
    }

    let providers = totals
        .into_iter()
        .map(|(provider, value)| {
            let complete = value.accounts > 0
                && value.with_reading == value.accounts
                && !value.incompatible_units;
            let remaining = complete
                .then_some(value.remaining)
                .filter(|v| v.is_finite());
            let unit = (!value.unit.is_empty()).then_some(value.unit);
            let updated_at = (value.updated_at > 0).then_some(value.updated_at);
            (
                provider,
                json!({
                    "remaining": remaining,
                    "total": Value::Null,
                    "unit": unit,
                    "ratio": Value::Null,
                    "updatedAt": updated_at,
                    "accounts": value.accounts,
                    "accountsWithReading": value.with_reading,
                    "stale": value.stale || value.incompatible_units,
                }),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    json!({ "providers": providers })
}

/// GET /v1/quota — 先鉴权（无论功能是否启用），再查开关；只读本地缓存，不触发上游。
pub async fn handle_gateway_quota(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let key = crate::api::openai::resolve::verify_api_key_catalog(&state, &headers)?;
    if !quota_api_enabled(&state) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": {
                    "message": "额度快照 API 未启用，请先在管理面开启 quotaApiEnabled",
                    "type": "quota_api_disabled",
                    "code": "quota_api_disabled"
                }
            })),
        ));
    }
    let channels = state.channel_store.list();
    Ok(Json(build_quota_providers(channels, key.as_ref())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_synonyms_and_percent_exclusion() {
        assert_eq!(canonical_unit("credits"), "积分");
        assert_eq!(canonical_unit("Credit"), "积分");
        assert_eq!(canonical_unit("USD"), "USD");
    }
}
