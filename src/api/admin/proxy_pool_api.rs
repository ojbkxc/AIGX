//! 网络代理池管理 API（`/api/proxy-pool`，对照 Agent2API `/api/proxies/pool*`
//! 与 ds2api `admin/proxies`）。
//!
//! 路径用固定段 + body 传 id 而不是 `/pool/{id}`（与账号池 API 同风格）：
//!
//!   GET    /api/proxy-pool                列表（`usedBy` 键位保留，恒空）
//!   POST   /api/proxy-pool                新建
//!   POST   /api/proxy-pool/update         编辑（body 带 id；密码留空 = 保留）
//!   POST   /api/proxy-pool/enable         启用/禁用（body { id, enabled }）
//!   POST   /api/proxy-pool/remove         删除（body 带 id）
//!   POST   /api/proxy-pool/test           连通性测试（结果记进条目 lastTest）
//!
//! 写操作响应回整份列表（前端就地替换，不必再拉一次——与账号池写接口
//! 同约定）。测试失败也是 200（`success:false` + error 文案），前端据此
//! 显示红色提示。
//!
//! 账号池已下线（2026-12 瘦身）：原先「按账号 proxy 字段校验删除引用」
//! 与「测账号生效代理」两条账号维度能力一并移除；代理池本身与
//! `pool:` / `rotate` 引用解析、裸 URL 透传语义不变。

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::admin::common::{error_response, verify_admin};
use crate::api::openai::AppState;
use crate::proxy_pool as pool;

// ── 请求体 ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct IdBody {
    id: String,
}

#[derive(Debug, Deserialize)]
pub struct EnableBody {
    id: String,
    enabled: bool,
}

// ── 辅助 ────────────────────────────────────────────────────────────

/// 列表响应体：每条注入 `usedBy`（账号池下线后恒空；键位保留以稳定响应形状）。
fn pool_payload() -> Value {
    let items: Vec<Value> = pool::list_public()
        .into_iter()
        .map(|mut item| {
            if let Some(object) = item.as_object_mut() {
                object.insert("usedBy".to_string(), Value::Array(Vec::new()));
            }
            item
        })
        .collect();
    json!({
        "success": true,
        "items": items,
        "total": items.len(),
        // Clash Verge 可用性快照（前端据此显示「Clash 是否可用 / 有几个出口」）
        "clash": pool::clash::clash_proxy_options(),
        // 代理引用串的编码协议说明（前端下拉/提示用）
        "reference": {
            "pool": "pool:<id> —— 引用单条池条目",
            "rotateAll": "rotate —— 轮询全部启用条目（逐请求换出口 IP）",
            "rotateIds": "rotate:<id>,<id> —— 轮询指定条目",
            "url": "http(s)/socks5(h) URL —— 直填代理串（存量兼容）",
        },
    })
}

// ── Handlers ────────────────────────────────────────────────────────

/// GET /api/proxy-pool
pub async fn handle_pool_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(pool_payload()))
}

/// POST /api/proxy-pool
pub async fn handle_pool_create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<pool::EntryInput>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match pool::create(&body) {
        Ok(entry) => {
            let mut data = pool_payload();
            data["entry"] = entry;
            Ok(Json(data))
        }
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/proxy-pool/update
pub async fn handle_pool_update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<pool::EntryInput>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match pool::update(&body) {
        Ok(entry) => {
            let mut data = pool_payload();
            data["entry"] = entry;
            Ok(Json(data))
        }
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/proxy-pool/enable
pub async fn handle_pool_enable(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<EnableBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match pool::set_enabled(body.id.trim(), body.enabled) {
        Ok(entry) => {
            let mut data = pool_payload();
            data["entry"] = entry;
            Ok(Json(data))
        }
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/proxy-pool/remove
///
/// 账号池下线后不再有「账号正在使用该代理」的引用拦截：条目直接删除。
pub async fn handle_pool_remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<IdBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let id = body.id.trim();
    if id.is_empty() {
        return Err(error_response("缺少代理 id", StatusCode::BAD_REQUEST));
    }
    match pool::remove(id) {
        Ok(_) => Ok(Json(pool_payload())),
        Err(message) => Err(error_response(&message, StatusCode::NOT_FOUND)),
    }
}

/// POST /api/proxy-pool/test
///
/// **禁用的条目也测**（先测通、再启用是常见顺序）；结果记进 `lastTest`
/// 但不参与选路。落库失败不吞测试结论（`saveError` 额外提示）。
pub async fn handle_pool_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<IdBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let id = body.id.trim();
    if id.is_empty() {
        return Err(error_response("缺少代理 id", StatusCode::BAD_REQUEST));
    }
    // 测试不看禁用位：拼 URL 只需要条目本身
    let entry = pool::read_entries()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| {
            error_response(
                &format!("代理「{id}」不存在或已被删除"),
                StatusCode::NOT_FOUND,
            )
        })?;
    let proxy_url = pool::entry_url(&entry);
    let result = pool::test_connectivity(Some(&proxy_url)).await;
    let record = pool::LastTest {
        success: result.success,
        ip: result.ip.clone(),
        duration_ms: result.duration_ms,
        error: result.error.clone(),
        tested_at: chrono::Utc::now().timestamp(),
    };
    let save_error = pool::record_test(id, &record).err();
    let mut data = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    if let Some(object) = data.as_object_mut() {
        object.insert("name".to_string(), Value::String(entry.name.clone()));
        object.insert(
            "saveError".to_string(),
            save_error.map(Value::String).unwrap_or(Value::Null),
        );
        // 测试目标也换一份列表（lastTest 已更新）
        object.insert(
            "items".to_string(),
            pool_payload()
                .get("items")
                .cloned()
                .unwrap_or_else(|| json!([])),
        );
    }
    tracing::info!(
        "[ProxyPool] 代理测试（{}）: {}",
        entry.name,
        if result.success {
            format!("✅ 出口 IP {}", result.ip)
        } else {
            format!("❌ {}", result.error.clone().unwrap_or_default())
        }
    );
    Ok(Json(data))
}

/// POST /api/proxy-pool/import — 批量导入代理（对齐 A2A ProxyBatchEditor 保存）。
///
/// 请求体 `{items:[{name,protocol,host,port,username,password,enabled}]}`；
/// 逐条校验，单条失败不阻塞其余；重复地址（与池内或本批内同协议+主机+端口+
/// 认证）跳过。响应回整份池 + `report`（added/duplicates/errors，下标均指
/// 请求体），与既有写接口同样就地替换列表。
pub async fn handle_pool_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let items = body
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| error_response("请求体缺少 items 数组", StatusCode::BAD_REQUEST))?;
    let inputs: Vec<pool::ImportEntryInput> = items
        .iter()
        .map(|item| {
            serde_json::from_value::<pool::ImportEntryInput>(item.clone())
                .map_err(|e| error_response(&format!("代理条目无效：{e}"), StatusCode::BAD_REQUEST))
        })
        .collect::<Result<Vec<_>, _>>()?;
    match pool::import_entries(&inputs) {
        Ok(report) => {
            let mut payload = pool_payload();
            if let Some(object) = payload.as_object_mut() {
                object.insert(
                    "report".to_string(),
                    serde_json::to_value(&report).unwrap_or_else(|_| json!({})),
                );
            }
            Ok(Json(payload))
        }
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// POST /api/proxies/pool/import — 批量导入的 data 信封别名（同 handler）。
pub async fn handle_proxies_pool_import(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_data_envelope(handle_pool_import(state, headers, body).await)
}

/// POST /api/proxy-pool/sync-clash — 手动同步 Clash Verge 出口到池。
///
/// 读取 Clash Verge 的 verge.yaml，把混合端口 + 各监听器镜像进池。
/// 响应带本次变更条数与失败原因（「Clash 没装」不算错误，只是 error 说明）。
pub async fn handle_pool_sync_clash(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let report = pool::sync_clash();
    // 同步后返回最新列表 + Clash 快照（前端刷新表格）
    let mut payload = pool_payload();
    if let Some(object) = payload.as_object_mut() {
        object.insert("changes".to_string(), Value::from(report.changes as u64));
        object.insert(
            "syncError".to_string(),
            report.error.map(Value::from).unwrap_or(Value::Null),
        );
    }
    Ok(Json(payload))
}

// ── Agent2API `/api/proxies*` 对齐面 ──────────────────────────────
//
// 上游（v3.5.0-beta.3 `api/proxies.rs` + `api/accounts.rs::proxies_entry`）把
// 网络代理全部挂在 `/api/proxies*` 下，响应一律包成 `{success, data}`。
// AIGX 既有路由是 `/api/proxy-pool*`（扁平 `{success, items, ...}`，本页
// 前端在用，不能改）。这里补一组薄别名：同语义、同 handler，只把成功响应
// 转成上游的 data 信封；既有的 `/api/proxy-pool*` 行为零变化。
//
//   GET  /api/proxies                → 代理总览（账号池下线后 accounts 恒空）+ Clash 快照
//   GET  /api/proxies/system         → 系统代理快照（表单「从系统代理导入」）
//   POST /api/proxies/test           → 出口测试（`{proxy}` / 空 = 直连）
//   GET  /api/proxies/settings       → 连通性测试设置 `{testUrl, defaults}`
//   POST /api/proxies/settings       → 保存测试目标
//   GET/POST /api/proxies/pool*      → 代理池 CRUD/启停/测试/Clash 同步（别名）
//
// 路由注册不在本文件（main.rs 由集成方接线），见交付报告里的 route 清单。

/// 把既有扁平成功响应转成上游 `{success, data}` 信封（错误响应两种 API 同形，
/// 原样透传）。既有 handler 在成功体里带 `"success": true` 的信封位，转
/// data 信封时去掉它；**测试类响应例外**（`success` 是测试结论，见下）。
fn into_data_envelope(
    result: Result<Json<Value>, (StatusCode, Json<Value>)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    match result {
        Ok(Json(mut payload)) => {
            if let Some(object) = payload.as_object_mut() {
                object.remove("success");
            }
            Ok(Json(json!({ "success": true, "data": payload })))
        }
        Err(error) => Err(error),
    }
}

/// 测试类响应的信封：`success` 留作**测试结论**（上游 data 里也是这个语义），
/// 外层信封另写 `success: true`（请求本身成功）。
fn into_test_envelope(
    result: Result<Json<Value>, (StatusCode, Json<Value>)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    match result {
        Ok(Json(payload)) => Ok(Json(json!({ "success": true, "data": payload }))),
        Err(error) => Err(error),
    }
}

/// GET /api/proxies —— 代理总览（上游 `list_proxies`）。
///
/// 账号池已下线：不再有账号行（`accounts` 恒空数组，键位保留以稳定响应形状）。
pub async fn handle_proxies_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(json!({
        "success": true,
        "data": {
            "accounts": [],
            "clash": pool::clash::clash_proxy_options(),
            "note": "支持手动 HTTP / SOCKS5 地址与 Clash Verge 端点；未配置代理时直连",
        }
    })))
}

/// GET /api/proxies/system —— 系统代理快照（读 OS 配置，不探活）。
pub async fn handle_proxies_system(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let snapshot = tokio::task::spawn_blocking(pool::system::snapshot)
        .await
        .map_err(|_| error_response("读取系统代理失败", StatusCode::INTERNAL_SERVER_ERROR))?;
    match snapshot {
        Ok(value) => Ok(Json(json!({ "success": true, "data": value }))),
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// GET /api/proxies/settings —— 连通性测试设置。
pub async fn handle_proxies_settings_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    Ok(Json(json!({
        "success": true,
        "data": pool::settings::get(),
    })))
}

/// POST /api/proxies/settings —— 保存测试目标（`{testUrl}`；空 = 恢复默认）。
pub async fn handle_proxies_settings_save(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    match pool::settings::save(&body) {
        Ok(value) => Ok(Json(json!({ "success": true, "data": value }))),
        Err(message) => Err(error_response(&message, StatusCode::BAD_REQUEST)),
    }
}

/// `POST /api/proxies/test` 请求体：`{proxy}` 给配置（对象 / 字符串 / null 直连）。
///
/// 上游的 `{id}`（账号维度）随账号池下线废弃：字段保留仅为识别旧客户端并
/// 明确报错（不静默退化成直连测试）。
#[derive(Debug, Default, Deserialize)]
pub struct ProxiesTestBody {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    proxy: Option<Value>,
}

/// 上游 `proxy` 配置对象 → AIGX 的 proxy 引用串（`pool:` / `rotate` / URL）。
///
/// 只翻译 AIGX 真实支持的来源：`custom`（拼 URL）、`pool`、`rotate`、`direct`；
/// `clash`（Clash 监听器 uid）在 AIGX 没有对应实体 —— 如实报错，不猜地址。
fn proxy_config_to_reference(value: &Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(raw) => {
            let raw = raw.trim();
            Ok((!raw.is_empty()).then(|| raw.to_string()))
        }
        Value::Object(fields) => {
            let source = fields
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let source = if source.is_empty()
                && fields
                    .get("host")
                    .and_then(Value::as_str)
                    .is_some_and(|host| !host.trim().is_empty())
            {
                "custom".to_string()
            } else {
                source
            };
            match source.as_str() {
                "direct" => Ok(None),
                "custom" => {
                    let host = fields
                        .get("host")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|host| !host.is_empty())
                        .ok_or_else(|| "代理配置缺少 host".to_string())?;
                    let protocol = fields
                        .get("protocol")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|protocol| !protocol.is_empty())
                        .unwrap_or("http");
                    if !matches!(protocol, "http" | "https" | "socks5" | "socks5h") {
                        return Err(format!("代理协议不支持：{protocol}"));
                    }
                    let port = fields
                        .get("port")
                        .and_then(Value::as_u64)
                        .filter(|port| (1..=65535).contains(port))
                        .ok_or_else(|| "代理配置缺少有效端口".to_string())?;
                    let username = fields
                        .get("username")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let password = fields
                        .get("password")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    let auth = if username.is_empty() {
                        String::new()
                    } else if password.is_empty() {
                        format!("{username}@")
                    } else {
                        format!("{username}:{password}@")
                    };
                    Ok(Some(format!("{protocol}://{auth}{host}:{port}")))
                }
                "pool" => {
                    let id = fields
                        .get("proxyId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .ok_or_else(|| "代理池引用缺少 proxyId".to_string())?;
                    Ok(Some(format!("pool:{id}")))
                }
                "rotate" => {
                    let all = fields.get("all").and_then(Value::as_bool).unwrap_or(true);
                    if all {
                        return Ok(Some("rotate".to_string()));
                    }
                    let ids: Vec<&str> = fields
                        .get("proxyIds")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::trim)
                                .filter(|id| !id.is_empty())
                                .collect()
                        })
                        .unwrap_or_default();
                    if ids.is_empty() {
                        return Err("轮询代理缺少 proxyIds".to_string());
                    }
                    Ok(Some(format!("rotate:{}", ids.join(","))))
                }
                "clash" => Err(
                    "Clash 监听器代理暂不支持按 uid 引用，请改用代理池条目或手动地址".to_string(),
                ),
                other => Err(format!("代理来源不支持：{other}")),
            }
        }
        _ => Err("代理配置必须是对象、字符串或 null".to_string()),
    }
}

/// POST /api/proxies/test —— 出口测试（上游 `test_proxy`）。
///
/// `{proxy}` 测临时配置；缺省 = 测直连。测试失败也是 200
/// （`success:false` + error，与上游同约定）。`{id}` 的账号维度已随账号池
/// 下线移除：命中时明确 400，不静默退化成直连。
pub async fn handle_proxies_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ProxiesTestBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let body = match body {
        Some(Json(body)) => body,
        None => ProxiesTestBody::default(),
    };
    let account_id = body
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if account_id.is_some() {
        return Err(error_response(
            "账号池已下线：不再支持按账号 id 测试代理，请用 {proxy} 直接指定代理配置",
            StatusCode::BAD_REQUEST,
        ));
    }
    let reference = match body.proxy.as_ref() {
        Some(value) => proxy_config_to_reference(value)
            .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?,
        None => None,
    };
    let resolved = pool::resolve_proxy(reference.as_deref())
        .map_err(|message| error_response(&message, StatusCode::BAD_REQUEST))?;
    let label = pool::describe_proxy(reference.as_deref());
    let result = pool::test_connectivity(resolved.as_deref()).await;
    let mut data = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    if let Some(object) = data.as_object_mut() {
        object.insert("proxy".to_string(), Value::String(label));
    }
    Ok(Json(json!({ "success": true, "data": data })))
}

// 代理池路由的 data 信封别名（同 handler，仅转信封）。
pub async fn handle_proxies_pool_list(
    state: State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_data_envelope(handle_pool_list(state, headers).await)
}

pub async fn handle_proxies_pool_create(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let entry = parse_entry_input(body.0)?;
    into_data_envelope(handle_pool_create(state, headers, Json(entry)).await)
}

pub async fn handle_proxies_pool_update(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let entry = parse_entry_input(body.0)?;
    into_data_envelope(handle_pool_update(state, headers, Json(entry)).await)
}

pub async fn handle_proxies_pool_enable(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<EnableBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_data_envelope(handle_pool_enable(state, headers, body).await)
}

pub async fn handle_proxies_pool_remove(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<IdBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_data_envelope(handle_pool_remove(state, headers, body).await)
}

pub async fn handle_proxies_pool_test(
    state: State<AppState>,
    headers: HeaderMap,
    body: Json<IdBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_test_envelope(handle_pool_test(state, headers, body).await)
}

pub async fn handle_proxies_pool_sync_clash(
    state: State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    into_data_envelope(handle_pool_sync_clash(state, headers).await)
}

/// 上游允许 `{items:[...]}` 批量导入；AIGX 暂未实现（如实 400，不静默当单条）。
fn parse_entry_input(body: Value) -> Result<pool::EntryInput, (StatusCode, Json<Value>)> {
    if body.get("items").is_some() {
        return Err(error_response(
            "批量导入暂不支持（AIGX 请逐条 POST /api/proxies/pool）",
            StatusCode::BAD_REQUEST,
        ));
    }
    serde_json::from_value::<pool::EntryInput>(body)
        .map_err(|error| error_response(&format!("代理条目无效：{error}"), StatusCode::BAD_REQUEST))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxies_test_body_accepts_id_and_proxy_forms() {
        // 上游 `/api/proxies/test` 的 `{id}` 账号维度已下线：字段保留用于
        // 识别旧客户端（handler 命中时 400）；`{proxy}` 仍是主用法。
        let body: ProxiesTestBody = serde_json::from_str(r#"{"id":"acct-1"}"#).expect("parse");
        assert_eq!(body.id.as_deref(), Some("acct-1"));
        // serde 的 Option<Value> 把 JSON null 收成 None（null = 直连，与缺省同义）
        let body: ProxiesTestBody = serde_json::from_str(r#"{"proxy":null}"#).expect("parse");
        assert!(body.proxy.is_none());
        let body: ProxiesTestBody =
            serde_json::from_str(r#"{"proxy":{"source":"custom","host":"1.2.3.4","port":8080}}"#)
                .expect("parse");
        assert!(body.proxy.is_some());
    }

    #[test]
    fn proxy_config_object_translates_to_reference() {
        // custom → URL（含认证）；pool / rotate 编码；direct / null → 直连。
        assert_eq!(
            proxy_config_to_reference(&json!({
                "source": "custom", "protocol": "socks5", "host": "1.2.3.4",
                "port": 1080, "username": "u", "password": "p",
            }))
            .unwrap()
            .as_deref(),
            Some("socks5://u:p@1.2.3.4:1080")
        );
        assert_eq!(
            proxy_config_to_reference(&json!({ "host": "5.6.7.8", "port": 8080 }))
                .unwrap()
                .as_deref(),
            Some("http://5.6.7.8:8080")
        );
        assert_eq!(
            proxy_config_to_reference(&json!({ "source": "pool", "proxyId": "px_1" }))
                .unwrap()
                .as_deref(),
            Some("pool:px_1")
        );
        assert_eq!(
            proxy_config_to_reference(&json!({ "source": "rotate", "all": true }))
                .unwrap()
                .as_deref(),
            Some("rotate")
        );
        assert_eq!(
            proxy_config_to_reference(
                &json!({ "source": "rotate", "all": false, "proxyIds": ["a","b"] })
            )
            .unwrap()
            .as_deref(),
            Some("rotate:a,b")
        );
        assert_eq!(
            proxy_config_to_reference(&json!({ "source": "direct" })).unwrap(),
            None
        );
        assert_eq!(proxy_config_to_reference(&Value::Null).unwrap(), None);
        assert_eq!(proxy_config_to_reference(&json!("")).unwrap(), None);
    }

    #[test]
    fn proxy_config_rejects_unsupported_shapes() {
        // 负向断言 + 正向对照：非法形状全部报错，合法形状在上一条用例通过。
        for bad in [
            json!({ "source": "clash", "listenerUid": "x" }),
            json!({ "source": "custom", "host": "1.2.3.4" }),
            json!({ "source": "custom", "host": "1.2.3.4", "port": 0 }),
            json!({ "source": "pool" }),
            json!({ "source": "rotate", "all": false, "proxyIds": [] }),
            json!({ "source": "unknown" }),
            json!(42),
        ] {
            assert!(proxy_config_to_reference(&bad).is_err(), "应拒绝 {bad:?}");
        }
    }

    #[test]
    fn batch_items_body_is_rejected_loudly() {
        let error = parse_entry_input(json!({ "items": [] })).expect_err("批量体应被拒绝");
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        // 单条体可解析（正向对照）
        assert!(parse_entry_input(json!({ "name": "n", "host": "1.2.3.4", "port": 8080 })).is_ok());
    }
}
