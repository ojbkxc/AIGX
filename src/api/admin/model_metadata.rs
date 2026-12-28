//! models.dev 模型元数据管理端点。
//!
//! Ported from Agent2API v3.5.0-beta.1 (AGPL-3.0, Copyright (c) 2026 aimod-cc)
//! 对应上游 `api/model_meta.rs`（GET/PUT + refresh）与 `api/models.rs::refresh_models`。
//!
//! - `GET/PUT /api/models/metadata`：读取状态 / 切换开关（保存即生效）
//! - `POST /api/models/metadata/refresh`：手动联网刷新目录（5 秒合并连点）
//! - `POST /api/models/refresh`：全量刷新入口（A2A 形状，返回
//!   `{models, mappings, reasoningLevels, modelsDev}`）
//!
//! 数据来源与降级策略见 [`crate::model::models_dev`]。
//!
//! ── 响应形状（T5 对齐 A2A）────────────────────────────────────
//! `GET /api/models/metadata`：
//! ```json
//! { "success": true, "data": {
//!     "source": "builtin|cache|network|user",   // 四档归一
//!     "rawSource": "embedded|cache|https://models.dev",
//!     "updatedAt": 1730000000000, "count": 412,
//!     "enabled": true,
//!     "modelsDevEnabled": true,                 // A2A 键名（与 enabled 同值）
//! }}
//! ```
//! 两个开关键并存：`enabled` 是 AIGX 旧前端读的（`ModelMetadataStatus`），
//! `modelsDevEnabled` 是 A2A 的键名（`PUT` 两种写法都收）。
//!
//! `POST /api/models/refresh`：返回 `{results, refreshed, skipped, failed,
//! models, mappings, reasoningLevels, modelsDev}` —— 未指定 `providers`/`accounts` 时
//! 只刷 models.dev（`results` 为空数组）；显式给出非空 `providers`/`accounts` 时
//! 按匹配到的渠道真实拉取上游模型并落 `discovered_models`，逐家写入 `results`，
//! `models` 是聚合清单（A2A 的 `session_models` 形状），
//! `mappings` 是全量映射条目，`reasoningLevels` 是候选档位表，`modelsDev` 是元数据状态。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::Json,
};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::channels::handlers::{handle_fetch_channel_models, FetchModelsRequest};
use super::common::error_response;
use super::common::verify_admin;
use super::model_manage::REASONING_LEVELS;

/// PUT 请求体：`{enabled}` 与 `{modelsDevEnabled}` 都收（AIGX 旧键 / A2A 键）。
#[derive(Debug, Deserialize)]
pub struct ModelMetadataRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub models_dev_enabled: Option<bool>,
}

/// 当前元数据状态（开关 + 目录来源 / 时刻 / 条数）。
fn metadata_json(enabled: bool) -> Value {
    let mut payload = crate::model::models_dev::status();
    if let Some(object) = payload.as_object_mut() {
        object.insert("enabled".to_string(), Value::Bool(enabled));
        object.insert("modelsDevEnabled".to_string(), Value::Bool(enabled));
    }
    payload
}

/// GET /api/models/metadata —— 开关状态 + 已装载目录信息。
pub async fn handle_get_model_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let config = verify_admin(&state, &headers).await?;
    Ok(Json(json!({
        "success": true,
        "data": metadata_json(config.usage.models_dev_enabled),
    })))
}

/// PUT /api/models/metadata —— 切换开关（`enabled` 或 `modelsDevEnabled`）。
pub async fn handle_put_model_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ModelMetadataRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let Some(enabled) = body.enabled.or(body.models_dev_enabled) else {
        return Err(error_response(
            "缺少 enabled（或 modelsDevEnabled）字段",
            StatusCode::BAD_REQUEST,
        ));
    };
    // 字段级读-改-写（P2）：落盘成功后才热更进程级快照
    super::common::update_admin_config(&state, &headers, move |config| {
        config.usage.models_dev_enabled = enabled;
        Ok(())
    })
    .await?;
    crate::config::set_models_dev_enabled(enabled);
    Ok(Json(json!({
        "success": true,
        "data": metadata_json(enabled),
    })))
}

/// POST /api/models/metadata/refresh —— 手动联网刷新目录。
///
/// 恒 2xx：结果放在 `data.status`（refreshed / disabled / skipped / failed），
/// 对齐上游「刷新是运维动作，失败不是管理端错误」的口径。
pub async fn handle_refresh_model_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if !crate::config::models_dev_enabled() {
        return Ok(Json(json!({
            "success": true,
            "data": { "status": "disabled", "message": "models.dev 元数据已关闭" },
        })));
    }
    let (status, message, count) =
        crate::model::models_dev::manual_refresh(&state.http_client, &state.alert_store).await;
    let enabled = crate::config::models_dev_enabled();
    Ok(Json(json!({
        "success": true,
        "data": {
            "status": status,
            "message": message,
            "count": count,
            "metadata": metadata_json(enabled),
        },
    })))
}

/// `/models/refresh` 单渠道上游拉取的超时上限（秒）。
const CHANNEL_FETCH_TIMEOUT_SECS: u64 = 25;
/// 并行拉取上游模型的并发上限（防无界并发打爆上游）。
const CHANNEL_FETCH_CONCURRENCY: usize = 3;

const CHANNEL_MATCH_KEYS: &[&str] = &["channelId", "channel_id", "id", "name", "provider"];

/// 按单个字符串匹配存储渠道：id 精确（忽略大小写）优先，其次 name，再其次 provider / 类型名。
fn match_channels_by_token(
    channels: &[crate::channel::Channel],
    token: &str,
) -> Vec<crate::channel::Channel> {
    let token = token.trim();
    if token.is_empty() {
        return Vec::new();
    }
    let by_id: Vec<_> = channels
        .iter()
        .filter(|ch| ch.id.eq_ignore_ascii_case(token))
        .cloned()
        .collect();
    if !by_id.is_empty() {
        return by_id;
    }
    let by_name: Vec<_> = channels
        .iter()
        .filter(|ch| ch.name.eq_ignore_ascii_case(token))
        .cloned()
        .collect();
    if !by_name.is_empty() {
        return by_name;
    }
    channels
        .iter()
        .filter(|ch| {
            ch.channel_type.as_str().eq_ignore_ascii_case(token)
                || (!ch.plugin_provider.is_empty()
                    && ch.plugin_provider.eq_ignore_ascii_case(token))
        })
        .cloned()
        .collect()
}

/// 单个 `providers` / `accounts` 条目（字符串或对象）匹配的存储渠道集合。
fn match_channels_for_entry(
    channels: &[crate::channel::Channel],
    entry: &Value,
) -> Vec<crate::channel::Channel> {
    match entry {
        Value::String(s) => match_channels_by_token(channels, s),
        Value::Object(_) => {
            for key in CHANNEL_MATCH_KEYS {
                if let Some(s) = entry.get(*key).and_then(|v| v.as_str()) {
                    let matched = match_channels_by_token(channels, s);
                    if !matched.is_empty() {
                        return matched;
                    }
                }
            }
            Vec::new()
        }
        _ => Vec::new(),
    }
}

fn entry_label(entry: &Value) -> String {
    match entry {
        Value::String(s) => s.trim().to_string(),
        Value::Object(_) => CHANNEL_MATCH_KEYS
            .iter()
            .filter_map(|k| entry.get(*k).and_then(|v| v.as_str()))
            .map(str::trim)
            .find(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_string(),
        _ => "unknown".to_string(),
    }
}

fn channel_provider_name(ch: &crate::channel::Channel) -> String {
    if ch.channel_type == crate::channel::ChannelType::Plugin && !ch.plugin_provider.is_empty() {
        ch.plugin_provider.clone()
    } else {
        ch.channel_type.as_str().to_string()
    }
}

/// 复用 `/api/channels/fetch_models` 既有拉取链（落 `discovered_models`、登记模型规则，
/// `cleanup: false` 不清理映射），单渠道带超时上限，结果汇入 `results`。
async fn refresh_one_channel_models(
    state: AppState,
    headers: HeaderMap,
    channel: crate::channel::Channel,
) -> Value {
    let provider = channel_provider_name(&channel);
    let channel_id = channel.id.clone();
    let channel_name = channel.name.clone();
    let req = FetchModelsRequest {
        channel_type: String::new(),
        base_url: String::new(),
        api_key: String::new(),
        channel_id: channel_id.clone(),
        cleanup: false,
        quirks: None,
        no_auth: None,
        protocol: None,
        type_hint: None,
        headers: None,
    };
    let fut = handle_fetch_channel_models(State(state), headers, Json(req));
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(CHANNEL_FETCH_TIMEOUT_SECS),
        fut,
    )
    .await;
    match outcome {
        Ok(Ok(Json(resp))) => {
            let models = resp
                .get("data")
                .and_then(|d| d.get("models"))
                .and_then(|m| m.as_array())
                .cloned()
                .unwrap_or_default();
            let count = resp
                .get("data")
                .and_then(|d| d.get("count"))
                .and_then(|c| c.as_u64())
                .unwrap_or(models.len() as u64);
            json!({
                "provider": provider,
                "providerLabel": channel_name,
                "channelId": channel_id,
                "channelName": channel.name,
                "ok": true,
                "count": count,
                "models": models,
            })
        }
        Ok(Err((status, Json(err)))) => {
            let message = err
                .get("error")
                .and_then(|e| e.as_str())
                .or_else(|| err.get("message").and_then(|e| e.as_str()))
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            json!({
                "provider": provider,
                "providerLabel": channel_name,
                "channelId": channel_id,
                "channelName": channel.name,
                "ok": false,
                "count": 0,
                "error": message,
            })
        }
        Err(_) => {
            json!({
                "provider": provider,
                "providerLabel": channel_name,
                "channelId": channel_id,
                "channelName": channel.name,
                "ok": false,
                "count": 0,
                "error": format!("拉取上游模型超时（{CHANNEL_FETCH_TIMEOUT_SECS}s）"),
            })
        }
    }
}

/// 匹配插件预登记账号刷新的目标快照（id + CAS 版本号均取自服务端真实现状）。
struct PluginCatalogRefreshTarget {
    account_id: String,
    plugin_id: String,
    account_revision: u64,
    catalog_revision: u16,
}

fn plugin_catalog_refresh_pool(state: &AppState) -> Vec<PluginCatalogRefreshTarget> {
    #[cfg(feature = "sqlite-kv")]
    {
        if !state.plugin_account_registry_local {
            return Vec::new();
        }
        let Ok(registry) = crate::plugin_package::account_registry::Registry::with_runtime(
            &state.alert_store,
            state.plugin_transport.ready(),
        ) else {
            return Vec::new();
        };
        let Ok(accounts) = registry.list() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for account in accounts {
            let Ok(value) = serde_json::to_value(&account) else {
                continue;
            };
            let Some(id) = value.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let plugin_id = value
                .pointer("/source_lock/id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let Ok(catalog) = registry.catalog(&id) else {
                continue;
            };
            let Ok(catalog) = serde_json::to_value(&catalog) else {
                continue;
            };
            let account_revision = catalog
                .get("account_revision")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let catalog_revision = catalog
                .get("catalog_revision")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if account_revision == 0 {
                continue;
            }
            out.push(PluginCatalogRefreshTarget {
                account_id: id,
                plugin_id,
                account_revision,
                catalog_revision: u16::try_from(catalog_revision).unwrap_or(u16::MAX),
            });
        }
        out
    }
    #[cfg(not(feature = "sqlite-kv"))]
    {
        let _ = state;
        Vec::new()
    }
}

fn entry_matches_plugin_account(entry: &Value, account_id: &str, plugin_id: &str) -> bool {
    let matches_token = |token: &str| {
        let token = token.trim();
        !token.is_empty()
            && (account_id.eq_ignore_ascii_case(token)
                || (!plugin_id.is_empty() && plugin_id.eq_ignore_ascii_case(token)))
    };
    match entry {
        Value::String(s) => matches_token(s),
        Value::Object(_) => CHANNEL_MATCH_KEYS.iter().any(|key| {
            entry
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(matches_token)
        }),
        _ => false,
    }
}

/// 复用插件目录 `refresh_catalog` 的 CAS 校验与宿主上游拉取链（真实刷新插件账号模型目录），
/// 不写 channels、不落 `discovered_models`，成败如实汇入 `results`。
async fn refresh_one_plugin_catalog(
    state: AppState,
    headers: HeaderMap,
    target: PluginCatalogRefreshTarget,
) -> Value {
    let account_id = target.account_id.clone();
    let body = json!({
        "expected_account_revision": target.account_revision,
        "expected_catalog_revision": target.catalog_revision,
    });
    let mut req = match axum::http::Request::builder()
        .method("POST")
        .uri(format!("/api/plugins/account-catalog/{account_id}/refresh"))
        .body(axum::body::Body::from(body.to_string()))
    {
        Ok(req) => req,
        Err(err) => {
            return json!({
                "provider": target.plugin_id, "providerLabel": target.plugin_id,
                "channelId": "", "accountId": account_id, "ok": false, "count": 0,
                "error": format!("构造插件目录刷新请求失败：{err}"),
            });
        }
    };
    *req.headers_mut() = headers;
    req.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("application/json"),
    );
    let fut = crate::api::admin::plugin_catalog::account_registry::refresh_catalog(
        State(state),
        axum::extract::Path(account_id.clone()),
        req,
    );
    let plugin_id = target.plugin_id;
    match tokio::time::timeout(
        std::time::Duration::from_secs(CHANNEL_FETCH_TIMEOUT_SECS),
        fut,
    )
    .await
    {
        Ok(Ok((_hdrs, Json(resp)))) => {
            let catalog = &resp["data"]["catalog"];
            let sync_error = catalog
                .get("sync_error")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty());
            let count = catalog
                .get("model_ids")
                .and_then(Value::as_array)
                .map(|arr| arr.len())
                .unwrap_or(0);
            let ok = resp.get("success").and_then(Value::as_bool).unwrap_or(true)
                && sync_error.is_none();
            let mut item = json!({
                "provider": plugin_id,
                "providerLabel": plugin_id,
                "channelId": "",
                "accountId": account_id,
                "kind": "plugin_account_catalog",
                "ok": ok,
                "count": count,
            });
            if let Some(err) = sync_error {
                item["error"] = json!(err);
            }
            item
        }
        Ok(Err((status, Json(err)))) => {
            let message = err
                .get("error")
                .and_then(Value::as_str)
                .or_else(|| err.get("message").and_then(Value::as_str))
                .map(str::to_string)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            json!({
                "provider": plugin_id, "providerLabel": plugin_id, "channelId": "",
                "accountId": account_id, "kind": "plugin_account_catalog",
                "ok": false, "count": 0, "error": message,
            })
        }
        Err(_) => {
            json!({
                "provider": plugin_id, "providerLabel": plugin_id, "channelId": "",
                "accountId": account_id, "kind": "plugin_account_catalog",
                "ok": false, "count": 0,
                "error": format!("插件模型目录刷新超时（{CHANNEL_FETCH_TIMEOUT_SECS}s）"),
            })
        }
    }
}

/// POST /api/models/refresh —— 手动全量刷新模型清单（A2A 形状）。
///
/// 两种模式：
/// 1. 未给非空 `providers` / `accounts`（普通手动刷新）：只刷新 models.dev 目录，
///    返回聚合视图四块 + `results: []` 与原 0/1 汇总计数（保持旧语义不变）；
/// 2. 显式给出非空 `providers`（或 `accounts`）：除 models.dev 外，按 id / name /
///    provider 匹配 `channel_store` 中的渠道，有界并发（3 路）+ 单渠道 25s 超时
///    真实拉取上游模型（落 `discovered_models`），逐家写入 `results`（含
///    `provider`/`channelId`/`ok`/`count`/`error?`），并把渠道成败并入
///    `refreshed`/`failed` 让 ModelManage toast 显示真实数字。
pub async fn handle_refresh_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let body_value = body.map(|Json(v)| v).unwrap_or(Value::Null);
    let provider_entries: Vec<&Value> = ["providers", "accounts"]
        .into_iter()
        .flat_map(|key| body_value.get(key).and_then(|v| v.as_array()))
        .flat_map(|arr| arr.iter())
        .collect();

    let mut results: Vec<Value> = Vec::new();
    if !provider_entries.is_empty() {
        let all_channels = state.channel_store.list();
        let plugin_pool = plugin_catalog_refresh_pool(&state);
        let mut targets: Vec<crate::channel::Channel> = Vec::new();
        let mut target_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut plugin_targets: Vec<PluginCatalogRefreshTarget> = Vec::new();
        let mut plugin_target_ids: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let mut unmatched: Vec<String> = Vec::new();
        for entry in &provider_entries {
            let matched = match_channels_for_entry(&all_channels, entry);
            let plugin_matched: Vec<&PluginCatalogRefreshTarget> = plugin_pool
                .iter()
                .filter(|p| entry_matches_plugin_account(entry, &p.account_id, &p.plugin_id))
                .collect();
            if matched.is_empty() && plugin_matched.is_empty() {
                let label = entry_label(entry);
                if !label.is_empty() && !unmatched.contains(&label) {
                    unmatched.push(label);
                }
            }
            for ch in matched {
                if target_ids.insert(ch.id.clone()) {
                    targets.push(ch);
                }
            }
            for p in plugin_matched {
                if plugin_target_ids.insert(p.account_id.clone()) {
                    plugin_targets.push(PluginCatalogRefreshTarget {
                        account_id: p.account_id.clone(),
                        plugin_id: p.plugin_id.clone(),
                        account_revision: p.account_revision,
                        catalog_revision: p.catalog_revision,
                    });
                }
            }
        }

        let tasks: Vec<_> = targets
            .into_iter()
            .enumerate()
            .map(|(index, ch)| {
                let state = state.clone();
                let headers = headers.clone();
                async move { (index, refresh_one_channel_models(state, headers, ch).await) }
            })
            .collect();
        let mut ordered: Vec<(usize, Value)> = futures::stream::iter(tasks)
            .buffer_unordered(CHANNEL_FETCH_CONCURRENCY)
            .collect()
            .await;
        ordered.sort_by_key(|(index, _)| *index);
        results = ordered.into_iter().map(|(_, item)| item).collect();

        if !plugin_targets.is_empty() {
            let plugin_tasks: Vec<_> = plugin_targets
                .into_iter()
                .enumerate()
                .map(|(index, target)| {
                    let state = state.clone();
                    let headers = headers.clone();
                    async move {
                        (
                            index,
                            refresh_one_plugin_catalog(state, headers, target).await,
                        )
                    }
                })
                .collect();
            let mut plugin_ordered: Vec<(usize, Value)> = futures::stream::iter(plugin_tasks)
                .buffer_unordered(CHANNEL_FETCH_CONCURRENCY)
                .collect()
                .await;
            plugin_ordered.sort_by_key(|(index, _)| *index);
            results.extend(plugin_ordered.into_iter().map(|(_, item)| item));
        }

        for label in &unmatched {
            results.push(json!({
                "provider": label,
                "providerLabel": label,
                "channelId": "",
                "ok": false,
                "count": 0,
                "error": "未找到匹配的渠道或 provider",
            }));
        }
    }

    let (dev_refreshed, skipped, dev_failed, count, dev_message): (u64, u64, u64, _, _) =
        if !crate::config::models_dev_enabled() {
            (0, 0, 0, 0, Some("models.dev 元数据已关闭".to_string()))
        } else {
            let (status, message, count) =
                crate::model::models_dev::manual_refresh(&state.http_client, &state.alert_store)
                    .await;
            let (refreshed, skipped, failed) = match status.as_str() {
                "refreshed" => (1, 0, 0),
                "skipped" => (0, 1, 0),
                "disabled" => (0, 0, 0),
                _ => (0, 0, 1),
            };
            (refreshed, skipped, failed, count, message)
        };
    let (refreshed, failed, message) = if results.is_empty() {
        (dev_refreshed, dev_failed, dev_message)
    } else {
        let ok_channels = results
            .iter()
            .filter(|r| r.get("ok").and_then(|v| v.as_bool()) == Some(true))
            .count() as u64;
        let failed_channels = (results.len() as u64).saturating_sub(ok_channels);
        let msg = format!(
            "模型目录刷新完成：成功 {ok_channels} 项、失败 {failed_channels} 项（models.dev：{}）",
            dev_message.unwrap_or_else(|| "skipped".to_string())
        );
        (
            dev_refreshed + ok_channels,
            dev_failed + failed_channels,
            Some(msg),
        )
    };
    let enabled = crate::config::models_dev_enabled();
    // 刷新之后取清单：此时数据源已是新内容（A2A「为什么响应里带清单」同理由）
    let view = super::model_manage::current_view(&state);
    let models: Vec<Value> = view
        .models
        .iter()
        .map(|m| {
            json!({
                "id": m.id,
                "name": m.id,
                "provider": m.provider,
                "providerLabel": m.provider_label,
                "owned_by": m.owned_by,
                "context_length": m.context_length,
                "capabilities": m.capabilities,
                "capabilityFlags": m.capability_flags,
                "isDefault": m.default_enabled,
                "enabled": m.enabled,
            })
        })
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": {
            "results": results,
            "refreshed": refreshed,
            "skipped": skipped,
            "failed": failed,
            "count": count,
            "message": message,
            "models": models,
            "mappings": view.mapping_entries,
            "dangling": view.dangling,
            "reasoningLevels": REASONING_LEVELS,
            "modelsDev": metadata_json(enabled),
        },
    })))
}
