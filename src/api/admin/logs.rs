//! 日志 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供请求日志、审计日志的查询和导出功能。
//!
//! ## 路径说明
//!
//! - 使用 `super::super::common` 访问共享认证逻辑

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
};
use serde::Deserialize;
use serde_json::Value;

use crate::log::RequestLogExtraFilters;

use super::super::openai::AppState;
use super::common::{default_page, default_size, error_response, verify_admin, verify_user};

// 这里我们实际上需要引用主 crate 的 log_store
// 由于子模块内 super 跳到了 api::admin，需要主级引用

/// 把请求日志条目序列化为 JSON，并附加 user_email（user_id → 邮箱解析）。
///
/// 前端用户列展示邮箱而非 UUID；解析失败（用户已删）回退原 user_id。
/// 调用方须先使用 RequestLog::response_value 按权限投影，统一剥离专属字段。
fn logs_with_user_email(state: &AppState, logs: Vec<Value>) -> Vec<Value> {
    logs.into_iter()
        .map(|mut l| {
            if let Some(obj) = l.as_object_mut() {
                if let Some(uid) = obj.get("user_id").and_then(|v| v.as_str()) {
                    if let Some(u) = state.user_store.get_by_id(uid) {
                        obj.insert("user_email".into(), Value::String(u.email));
                    }
                }
            }
            l
        })
        .collect()
}

/// 审计日志附加 admin_email（admin_id → 邮箱解析，"admin" 等旧值原样保留）。
fn audits_with_admin_email(state: &AppState, logs: Vec<serde_json::Value>) -> Vec<Value> {
    logs.into_iter()
        .map(|mut l| {
            if let Some(obj) = l.as_object_mut() {
                if let Some(aid) = obj.get("admin_id").and_then(|v| v.as_str()) {
                    if let Some(u) = state.user_store.get_by_id(aid) {
                        obj.insert("admin_email".into(), Value::String(u.email));
                    }
                }
            }
            l
        })
        .collect()
}

/// 请求日志查询参数
#[derive(Debug, Deserialize)]
pub struct RequestLogQuery {
    /// 用户过滤：支持 UUID 或邮箱（邮箱自动解析为对应 user_id）
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// 供应商（`RequestLog.provider`）精确筛选，仅管理员生效。
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
    /// 状态筛选：`ok`（2xx）/ `error`（非 2xx 或带错误信息）
    #[serde(default)]
    pub status: Option<String>,
    /// 关键词：大小写不敏感，匹配 model / 渠道名 / 错误信息 / 用户 / 客户端
    #[serde(default)]
    pub keyword: Option<String>,
    /// 客户端过滤：大小写不敏感，匹配 client_name / client_version
    #[serde(default)]
    pub client: Option<String>,
    /// 按网关 Key ID 后缀筛选，仅管理员可用（不是 API 密钥明文）。
    #[serde(default)]
    pub key_suffix: Option<String>,
    /// Exact opaque Key ID from the signed-in user's own key list (not a key secret).
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub start: Option<i64>,
    #[serde(default)]
    pub end: Option<i64>,
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_size")]
    pub size: usize,
    /// `page_size` 别名（前端两种写法都认；缺省时用 `size`）
    #[serde(default)]
    pub page_size: Option<usize>,
}

impl RequestLogQuery {
    /// 生效的每页条数：`page_size` 别名优先，缺省用 `size`（默认 20）；
    /// 上限与存储层 `RequestLogStore::PAGE_SIZE_MAX` 一致，响应 `size`
    /// 必须等于实际返回的页大小（不能报 500 却只回 100 行）。
    pub fn effective_size(&self) -> usize {
        self.page_size
            .unwrap_or(self.size)
            .clamp(1, crate::log::RequestLogStore::PAGE_SIZE_MAX)
    }
}

/// 审计日志查询参数
#[derive(Debug, Deserialize)]
pub struct AuditLogQuery {
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_size")]
    pub size: usize,
    /// `page_size` 别名（前端两种写法都认；缺省时用 `size`）
    #[serde(default)]
    pub page_size: Option<usize>,
}

impl AuditLogQuery {
    pub fn effective_size(&self) -> usize {
        self.page_size
            .unwrap_or(self.size)
            .clamp(1, crate::log::RequestLogStore::PAGE_SIZE_MAX)
    }
}

/// 导出格式参数（format 之外的筛选参数与列表页共用，保证导出与所见一致）
#[derive(Debug, Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub keyword: Option<String>,
    #[serde(default)]
    pub client: Option<String>,
    #[serde(default)]
    pub key_suffix: Option<String>,
    /// Exact opaque Key ID from the signed-in user's own key list (not a key secret).
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub start: Option<i64>,
    #[serde(default)]
    pub end: Option<i64>,
}

fn owned_key_selection(
    state: &AppState,
    user: Option<&str>,
    admin: bool,
    requested_key: Option<&str>,
) -> bool {
    !admin
        && user.zip(requested_key).is_some_and(|(user, key)| {
            state
                .api_key_store
                .list_by_user(user)
                .iter()
                .any(|entry| entry.id == key)
        })
}

/// 列出请求日志（全员可见：管理员看全部，普通用户只看自己的）
///
/// 普通用户自动按 `user_id` 过滤，忽略 URL 中的 `user` 参数（安全）。
/// 管理员保持原行为，可按任意 user/model/channel 筛选。
///
/// `admin` 同时决定**筛选口径**：非管理员的 `model` / `keyword` 比的是用户可见的
/// 名字（请求侧模型名、客户端名等），不比上游真名与渠道名 —— 否则「命中几条」
/// 就是一条把上游拓扑逐字问出来的预言机，响应体刚遮掉的东西从筛选器漏回去。
pub async fn handle_list_request_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RequestLogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // 尝试管理员验证；失败则回退到普通用户
    let admin = verify_admin(&state, &headers).await.is_ok();
    // 管理员按 user 参数过滤（UUID 或邮箱，邮箱解析为 user_id）
    let resolved_filter: Option<String>;
    let user_email: Option<String>;
    let (filter_user, filter_channel) = if admin {
        resolved_filter = super::common::resolve_admin_user_filter(q.user.as_deref(), |email| {
            state
                .user_store
                .get_by_email(email)
                .map(|matched| matched.id)
        })?;
        (resolved_filter.as_deref(), q.channel.as_deref())
    } else {
        // 普通用户：必须登录，且只能看自己的
        let user = verify_user(&state, &headers).await?;
        user_email = Some(user.id);
        (user_email.as_deref(), None)
    };
    let key = (!admin).then_some(q.key_id.as_deref()).flatten();
    let key_owned = owned_key_selection(&state, filter_user, admin, key);
    let (logs, total) = state.log_store.requests.list_with_filter_ext(
        filter_user,
        q.model.as_deref(),
        filter_channel,
        q.start,
        q.end,
        &RequestLogExtraFilters::new(
            q.status.as_deref(),
            q.keyword.as_deref(),
            q.client.as_deref(),
            q.key_suffix.as_deref(),
        )
        .with_owned_key(key, key_owned)
        .with_provider(if admin { q.provider.as_deref() } else { None })
        .with_api_key_id(if admin { q.key_id.as_deref() } else { None }),
        q.page,
        q.effective_size(),
        admin,
    );
    // user_id → user_email 解析（前端用户列展示邮箱）；非 admin 剥离 debug 快照
    let data = logs_with_user_email(
        &state,
        logs.into_iter()
            .map(|l| l.response_value(admin))
            .filter(|v| !v.is_null())
            .collect(),
    );
    Ok(Json(serde_json::json!({
        "success": true,
        "data": data,
        "total": total,
        "page": q.page,
        "size": q.effective_size(),
    })))
}

#[derive(Deserialize)]
pub struct GatewayVerificationQuery {
    key_id: String,
    model: String,
    request_id: Option<String>,
}

/// Admin-only read: no key secret, content, upstream response, or charging operation.
pub async fn handle_gateway_verification(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<GatewayVerificationQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let valid =
        |s: &str| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control);
    if !valid(&query.key_id)
        || !valid(&query.model)
        || query.request_id.as_deref().is_some_and(|id| !valid(id))
    {
        return Err(error_response(
            "Invalid gateway verification target",
            StatusCode::BAD_REQUEST,
        ));
    }
    let key = state
        .api_key_store
        .list()
        .into_iter()
        .find(|key| key.id == query.key_id)
        .ok_or_else(|| error_response("Gateway key not found", StatusCode::NOT_FOUND))?;
    let store = state.log_store.clone();
    let row = tokio::task::spawn_blocking(move || {
        if let Some(request_id) = query.request_id {
            return Ok(store
                .requests
                .get_by_request_id(&request_id)
                .filter(|row| row.gateway_verification_target(&query.key_id, &query.model)));
        }
        let rows = store.requests.gateway_verification_candidates(
            key.user_id.as_deref(),
            &query.key_id,
            &query.model,
            chrono::Utc::now().timestamp(),
        )?;
        Ok::<_, anyhow::Error>(rows.into_iter().last())
    })
    .await
    .map_err(|_| {
        error_response(
            "Verification lookup failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?
    .map_err(|_| {
        error_response(
            "Verification lookup failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": row.map(|row| {
        let verified = row.gateway_verification_has_reply();
        serde_json::json!({
            "id": row.id,
            "request_id": row.request_id,
            "status_code": row.status_code,
            "latency_ms": row.latency_ms,
            "verified": verified,
        })
    }) }),
    ))
}

#[derive(Deserialize)]
pub struct ExactRequestLogQuery {
    request: String,
}

fn valid_support_request_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    id.len() <= 128
        && bytes
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
}

fn exact_visible_request_log(
    store: &crate::log::RequestLogStore,
    request: &str,
    owner: Option<&str>,
) -> Option<crate::log::RequestLog> {
    if !valid_support_request_id(request) {
        return None;
    }
    store
        .get_by_request_id(request)
        .filter(|log| owner.is_none_or(|id| log.user_id.as_deref() == Some(id)))
}

/// Exact lookup for a support ID, with the same visibility/redaction as list.
pub async fn handle_exact_request_log(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ExactRequestLogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let admin = verify_admin(&state, &headers).await.is_ok();
    let owner = if admin {
        None
    } else {
        Some(verify_user(&state, &headers).await?.id)
    };
    let store = state.log_store.clone();
    let row = tokio::task::spawn_blocking(move || {
        exact_visible_request_log(&store.requests, &query.request, owner.as_deref())
    })
    .await
    .map_err(|_| {
        error_response(
            "Request log lookup failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    // Same 404 for unknown/expired/foreign IDs, including ownerless admin logs.
    let row = row.ok_or_else(|| error_response("Request log not found", StatusCode::NOT_FOUND))?;
    let mut data = logs_with_user_email(&state, vec![row.response_value(admin)]);
    Ok(Json(
        serde_json::json!({ "success": true, "data": data.pop() }),
    ))
}

/// 列出审计日志（仅管理员，审计日志保持 admin only）
pub async fn handle_list_audit_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AuditLogQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let (logs, total) = state
        .log_store
        .audits
        .list_paged(q.page, q.effective_size());
    // admin_id → admin_email 解析（前端管理员列展示邮箱）
    let data = audits_with_admin_email(
        &state,
        logs.into_iter()
            .map(|l| serde_json::to_value(l).unwrap_or(Value::Null))
            .filter(|v| !v.is_null())
            .collect(),
    );
    Ok(Json(serde_json::json!({
        "success": true,
        "data": data,
        "total": total,
        "page": q.page,
        "size": q.effective_size(),
    })))
}

/// 导出请求日志（全员可见：管理员导出全部，普通用户导出自己的）
///
/// 权限与 `handle_list_request_logs` 对齐：管理员看全部，普通用户按 user_id 过滤。
pub async fn handle_export_request_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ExportQuery>,
) -> Response {
    // 尝试管理员验证；失败则要求普通用户登录并按 user_id 过滤
    // 注意：RequestLog.user_id 存的是用户 UUID（非邮箱），过滤必须用 user.id
    let admin = verify_admin(&state, &headers).await.is_ok();
    let filter_user_id: Option<String> = if admin {
        // 管理员：user 参数支持邮箱（解析为 UUID）或 UUID 原样；与列表页语义一致
        match super::common::resolve_admin_user_filter(q.user.as_deref(), |email| {
            state
                .user_store
                .get_by_email(email)
                .map(|matched| matched.id)
        }) {
            Ok(filter) => filter,
            Err(error) => return error.into_response(),
        }
    } else {
        // 普通用户：忽略 URL 中的 user 参数，强制只导出自己的（安全）
        match verify_user(&state, &headers).await {
            Ok(u) => Some(u.id),
            Err(e) => return e.into_response(),
        }
    };
    let fmt = q.format.as_deref().unwrap_or("json").to_lowercase();
    let (content_type, disposition) = match fmt.as_str() {
        "csv" => (
            "text/csv; charset=utf-8",
            "attachment; filename=\"request_logs.csv\"",
        ),
        "json" => (
            "application/json; charset=utf-8",
            "attachment; filename=\"request_logs.json\"",
        ),
        _ => {
            return error_response(
                "Unsupported format, use 'csv' or 'json'",
                StatusCode::BAD_REQUEST,
            )
            .into_response();
        }
    };

    let key_owned = owned_key_selection(
        &state,
        filter_user_id.as_deref(),
        admin,
        q.key_id.as_deref(),
    );
    let store = state.log_store.clone();
    let result = tokio::task::spawn_blocking(move || {
        let user = filter_user_id.as_deref();
        let model = q.model.as_deref();
        let channel = if admin { q.channel.as_deref() } else { None };
        let extra = RequestLogExtraFilters::new(
            q.status.as_deref(),
            q.keyword.as_deref(),
            q.client.as_deref(),
            q.key_suffix.as_deref(),
        )
        .with_owned_key((!admin).then_some(q.key_id.as_deref()).flatten(), key_owned);
        if fmt == "csv" {
            store
                .requests
                .export_csv_with_extra(user, model, channel, q.start, q.end, admin, &extra)
        } else {
            store
                .requests
                .export_json_with_extra(user, model, channel, q.start, q.end, admin, &extra)
        }
    })
    .await;

    match result {
        Ok(body) => (
            StatusCode::OK,
            [
                (axum::http::header::CONTENT_TYPE, content_type),
                (axum::http::header::CONTENT_DISPOSITION, disposition),
            ],
            body,
        )
            .into_response(),
        Err(_) => error_response(
            "Request log export failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
        .into_response(),
    }
}

/// 批量删除请求日志（仅管理员）
///
/// Body: `{ "ids": ["id1", "id2", ...] }`；返回 `{ success, data: { removed } }`。
pub async fn handle_delete_request_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DeleteLogsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let removed = state.log_store.requests.delete_many(&body.ids);
    Ok(Json(
        serde_json::json!({ "success": true, "data": { "removed": removed } }),
    ))
}

/// 清空全部请求日志（仅管理员）
pub async fn handle_clear_request_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let removed = state.log_store.requests.clear_all().map_err(|e| {
        error_response(
            &format!("Failed to clear: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": { "removed": removed } }),
    ))
}

/// 批量删除审计日志（仅管理员）
pub async fn handle_delete_audit_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<DeleteLogsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let removed = state.log_store.audits.delete_many(&body.ids);
    Ok(Json(
        serde_json::json!({ "success": true, "data": { "removed": removed } }),
    ))
}

/// 清空全部审计日志（仅管理员）
pub async fn handle_clear_audit_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let removed = state.log_store.audits.clear_all().map_err(|e| {
        error_response(
            &format!("Failed to clear: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": { "removed": removed } }),
    ))
}

/// 批量删除日志的请求体
#[derive(Debug, Deserialize)]
pub struct DeleteLogsBody {
    #[serde(default)]
    pub ids: Vec<String>,
}

// ── aigx_logs_purge 执行体（#35 批2 G5；registry 未落地前先在 handler 层落地）──
//
// 约束（lead 裁定 A + 三条硬规则）：删日志＝销毁证据 ⇒ 工具**只允许**「带 `before`
// 时间窗 + 单次限量」的定量清理，**永不 `clear_all()`**；且在删**之前**先写一条
// audit —— 因为调用方保证 `before <= now`，这条新 audit 的 created_at(=`now`)
// **永远落在删除窗口 `created_at < before` 之外**，因此它必然在本次清理后存活，
// 这是「证据链自洽」的机制核心（对应单测 `purge_pre_audit_survives_*`）。
//
// 裁定 A：**不暴露**按显式 `ids` 的选择性删除（`handle_delete_*_logs`）——按 id 挑
// 着删 = 可定向抹除对自己不利的几条。`DELETE /api/logs/{requests,audits}` 不进本工具
// covers，其台账行移交 #24 移入「不给 AI 面·证据销毁族」。

/// 清理目标（进 audit payload 与工具结果，字符串口径稳定勿改）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PurgeTarget {
    /// 请求日志
    Requests,
    /// 审计日志
    Audits,
}

impl PurgeTarget {
    /// 稳定字符串口径。
    pub fn as_str(&self) -> &'static str {
        match self {
            PurgeTarget::Requests => "requests",
            PurgeTarget::Audits => "audits",
        }
    }
}

/// 单次清理缺省条数（`aigx_logs_purge` 未传 `max` 时）。
pub const PURGE_DEFAULT_MAX: usize = 1_000;
/// 单次清理硬上限（调用方传更大值也截断，「单次限量」约束的机器化落点）。
pub const PURGE_MAX_PER_CALL: usize = 10_000;
/// 清理审计的动作名（进 audit 台账；单测断言「留痕」的锚）。
pub const PURGE_AUDIT_ACTION: &str = "logs.purge";

/// 纯选择逻辑：从 `(created_at, id)` 列表挑出「`created_at < before`」的**最旧** `max` 条。
///
/// 抽成纯函数以便单测直接钉死 before 边界与 max 截断（不构造 `AppState`）。
/// 先按时间升序（最旧优先）再截断——限额内优先清最老的，避免「清了半天没清到最该清的」。
pub fn select_purge_ids(rows: &[(i64, String)], before: i64, max: usize) -> Vec<String> {
    let mut eligible: Vec<&(i64, String)> = rows.iter().filter(|(ts, _)| *ts < before).collect();
    eligible.sort_by_key(|(ts, _)| *ts);
    eligible
        .into_iter()
        .take(max)
        .map(|(_, id)| id.clone())
        .collect()
}

/// 清理结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PurgeOutcome {
    /// 命中窗口（`created_at < before`）且被本次限额选中的条数。
    pub matched: usize,
    /// 实际删除条数。
    pub removed: usize,
    /// 窗口内**未被本次清理**的剩余条数（= 命中窗口总数 − 本次选中数）——因单次限量而留下，
    /// 供调用方显式看到「没删完」（截断显式化）。
    pub remaining: usize,
}

/// 硬前置的审计写入：**直接走 `audits.add` 拿 `Result`**。
///
/// 不能用 `LogStore::record_audit`——它是吞错形态（`if let Err(e){ warn }`、返回 `()`），
/// 会让「先写 audit」退化成 best-effort（= 审计写失败仍照删的 fail-open）。
fn write_purge_preaudit(
    log_store: &crate::log::LogStore,
    admin_id: &str,
    target: PurgeTarget,
    payload: &serde_json::Value,
) -> Result<(), String> {
    let mut entry = crate::log::AuditLog::new(admin_id, PURGE_AUDIT_ACTION, target.as_str());
    entry.before = Some(serde_json::to_string(payload).unwrap_or_default());
    log_store
        .audits
        .add(entry)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// `aigx_logs_purge` 的核心执行体：对 `log_store` 做 before+max 的定量清理。
///
/// **fail-closed（#32 判据⑥）**：前置审计（`logs.purge`）**写失败 ⇒ 返回 `Err` 且一行不删**——
/// 「先写 audit」是硬前置、非 best-effort（证据销毁操作「无痕即不动」）。
/// audit 落库后本次删除窗 `created_at < before` 不含它（调用方保证 `before <= now`）⇒ 必然存活。
pub fn purge_logs_before_core(
    log_store: &crate::log::LogStore,
    admin_id: &str,
    target: PurgeTarget,
    before: i64,
    max: usize,
) -> Result<PurgeOutcome, String> {
    purge_logs_before_core_with(log_store, target, before, max, |payload| {
        write_purge_preaudit(log_store, admin_id, target, payload)
    })
}

/// [`purge_logs_before_core`] 的可注入版本：`preaudit` 写前置审计，返回 `Err` 即**中止清理**。
///
/// 抽此 seam 是为了让单测**确定性地**注入「审计写失败」以验证 fail-closed（无需制造存储故障）。
fn purge_logs_before_core_with(
    log_store: &crate::log::LogStore,
    target: PurgeTarget,
    before: i64,
    max: usize,
    preaudit: impl FnOnce(&serde_json::Value) -> Result<(), String>,
) -> Result<PurgeOutcome, String> {
    let rows: Vec<(i64, String)> = match target {
        PurgeTarget::Requests => log_store
            .requests
            .all_sorted_asc()
            .into_iter()
            .map(|l| (l.created_at, l.id))
            .collect(),
        PurgeTarget::Audits => log_store
            .audits
            .list()
            .into_iter()
            .map(|l| (l.created_at, l.id))
            .collect(),
    };
    let eligible = rows.iter().filter(|(ts, _)| *ts < before).count();
    let ids = select_purge_ids(&rows, before, max);
    // 空窗口：没有任何行会被删 ⇒ **不写** `logs.purge`（否则开出一条「零成本刷审计行」的通道）。
    // 不变量「被删的行都有前置留痕」只在**确有删除**时才需要这条记录；且 agent 层已对本次工具
    // 调用留痕（`runner.rs:274` 起——非 ReadOnly 一律 `record_agent_action`，HIGH 工具必录）⇒
    // 空跑并非无痕，只是不重复落一条冗余的 `logs.purge`。
    if eligible == 0 {
        return Ok(PurgeOutcome {
            matched: 0,
            removed: 0,
            remaining: 0,
        });
    }
    let payload = serde_json::json!({
        "tool": "aigx_logs_purge",
        "action": target.as_str(),
        "before": before,
        "max": max,
        "matched": ids.len(),
    });
    // 硬前置：先写 audit；写失败 ⇒ 直接返回，`delete_many` 一行都不跑（removed 恒 0）。
    preaudit(&payload)?;
    let removed = match target {
        PurgeTarget::Requests => log_store.requests.delete_many(&ids),
        PurgeTarget::Audits => log_store.audits.delete_many(&ids),
    };
    Ok(PurgeOutcome {
        matched: ids.len(),
        removed,
        // ids.len() ≤ eligible（select 只会从窗口内取）⇒ 不会下溢。
        remaining: eligible - ids.len(),
    })
}

/// 清理窗口校验（纯函数）：`before` 必须 ≤ `now`（`==` 允许，严格 `>` 才拒），防「清空未来窗」。
///
/// 抽成纯函数以便单测覆盖——本判定原先内联在需 `AppState` 的 `purge_logs_before` 里，删/改反
/// 这个比较不会有红（#32 复核 G1）。
pub fn purge_before_is_valid(before: i64, now: i64) -> bool {
    before <= now
}

/// `max` 夹紧到 `1..=PURGE_MAX_PER_CALL`（「单次限量」的机器化落点）。
///
/// 同样抽成纯函数以补「封到硬上限」这一步的单测（#32 复核 G2；`select_purge_ids` 的 `max`
/// 截断另有覆盖，但含「封顶」的那一步此前无测）。
pub fn purge_cap_max(max: usize) -> usize {
    max.clamp(1, PURGE_MAX_PER_CALL)
}

/// 单次限量的显式化（纯函数）：`(生效上限, 是否发生截断)`。
///
/// 截断语义（lead 裁定③）：**保留 clamp**（拒绝会挡住正当的大批量清理——可重复调用），
/// 但**不静默**：调用方要能看出「请求值被调低、以及调到了多少」（输出 `requested_max` /
/// `effective_max` / `truncated`）。`truncated` 仅在「请求值被调低」时为真（`0` 被抬到 `1`
/// 不算截断）。
pub fn purge_limit_plan(requested_max: usize) -> (usize, bool) {
    let effective = purge_cap_max(requested_max);
    (effective, requested_max > effective)
}

/// fail-closed 的 500 出口（纯函数，便于单测钉死「core `Err` ⇒ 500、**绝非** 200」）。
///
/// 抽出来是因包装器 `purge_logs_before` 需 `AppState` 无法直接单测；这里把「失败→响应」这段
/// 唯一的决策点做成纯函数，谁能把它改成 200 就有测试变红（#32 复核 G5）。
fn purge_preaudit_failed_response(err: &str) -> (StatusCode, Json<Value>) {
    error_response(
        &format!("前置审计写入失败，已拒绝清理（未删任何行）：{err}"),
        StatusCode::INTERNAL_SERVER_ERROR,
    )
}

/// `aigx_logs_purge` 的鉴权 + 执行包装（工具执行体直调；**无独立 HTTP 路由**）。
///
/// 校验：`before` 必填且 `<= now`（防「清空未来窗」）；`max` 截断到硬上限。
pub async fn purge_logs_before(
    state: &AppState,
    headers: &HeaderMap,
    target: PurgeTarget,
    before: i64,
    max: usize,
) -> Result<Value, (StatusCode, Json<Value>)> {
    verify_admin(state, headers).await?;
    if !purge_before_is_valid(before, chrono::Utc::now().timestamp()) {
        return Err(error_response(
            "before 不得晚于当前时间（拒绝清空未来窗口）",
            StatusCode::BAD_REQUEST,
        ));
    }
    let requested_max = max;
    let (max, truncated) = purge_limit_plan(requested_max);
    let admin_id = super::common::admin_id_from_session(state, headers).await;
    let outcome = match purge_logs_before_core(&state.log_store, &admin_id, target, before, max) {
        Ok(o) => o,
        // fail-closed：前置审计写失败 ⇒ 本次清理**未发生**（removed=0），如实回 500。
        Err(e) => return Err(purge_preaudit_failed_response(&e)),
    };
    tracing::info!(
        "logs purge: target={} before={} requested_max={} effective_max={} truncated={} matched={} removed={} remaining={}",
        target.as_str(),
        before,
        requested_max,
        max,
        truncated,
        outcome.matched,
        outcome.removed,
        outcome.remaining
    );
    Ok(serde_json::json!({
        "success": true,
        "data": {
            "target": target.as_str(),
            "before": before,
            // 截断显式化：请求值 / 生效上限 / 是否被调低 / 窗口内剩余（未删完的条数）
            "requested_max": requested_max,
            "effective_max": max,
            "truncated": truncated,
            "remaining": outcome.remaining,
            "matched": outcome.matched,
            "removed": outcome.removed,
        }
    }))
}

/// ── 日志保留配置（运维设置：保留天数 / 容量上限 / 手动清理）──────────

#[derive(Debug, Deserialize)]
pub struct LogRetentionBody {
    /// 保留天数（None = 不按天数清理）
    #[serde(default)]
    pub max_age_days: Option<u64>,
    /// 容量上限（None = 默认 10 万条）
    #[serde(default)]
    pub max_capacity: Option<usize>,
    /// 审计日志独立保留天数（None = 跟随请求日志天数）
    #[serde(default)]
    pub audit_max_age_days: Option<u64>,
    /// 日聚合保留天数（含今天 N 个自然日；None/0 = 永久——聚合行量级
    /// 极小，默认不清。清理的是报表历史，不影响计费/明细）
    #[serde(default)]
    pub daily_max_age_days: Option<u64>,
}

/// GET /api/logs/inflight — 当前在途请求快照（仅管理员）
///
/// RequestLog 只在请求结束后落库，过程中完全不可见。这里返回进程内登记的
/// 正在进行的请求，供管理员查看「谁在跑、跑了多久」并按需终止。
pub async fn handle_list_inflight(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let items = state.inflight.list();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": items,
        "total": items.len(),
    })))
}

/// GET /api/logs/requests/clear-preview?days=N — 清空前的预览（仅管理员）
///
/// 先告诉管理员「会删多少条、最早/最新是哪天」，再让他确认 —— 避免
/// 一键清空后发现删错了区间。`days=0` 表示全部。
pub async fn handle_clear_preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ClearPreviewQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let days = q.days.unwrap_or(0);
    let cutoff = (days > 0).then(|| chrono::Utc::now().timestamp() - (days as i64) * 86_400);
    // 走键区间（COUNT(*) + 首尾各取一个键）：原实现全键枚举 + 全量反序列化，
    // 10 万保留量下每次点开「清空预览」都是秒级。
    let (total_all, would_remove, oldest, newest) = state
        .log_store
        .requests
        .window_bounds(cutoff, None)
        .map_err(|e| {
            error_response(
                &format!("统计日志窗口失败: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "days": days,
            "total_all": total_all,
            "would_remove": would_remove,
            "oldest": oldest,
            "newest": newest,
        }
    })))
}

#[derive(Debug, serde::Deserialize, Default)]
pub struct ClearPreviewQuery {
    /// 只统计最近 N 天；缺省/0 = 全部
    #[serde(default)]
    pub days: Option<u64>,
}

/// POST /api/logs/inflight/:id/terminate — 终止一条在途请求（仅管理员）
///
/// 触发取消信号，数据面的流式循环收到即中断上游流并落一条失败日志。
pub async fn handle_terminate_inflight(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    if state.inflight.terminate(&id) {
        super::common::record_audit(
            &state,
            &super::common::admin_id_from_session(&state, &headers).await,
            "request.terminate",
            &id,
            None,
            None,
        );
        Ok(Json(serde_json::json!({ "success": true, "data": null })))
    } else {
        Err(error_response("请求不存在或已结束", StatusCode::NOT_FOUND))
    }
}

/// GET /api/logs/retention — 读取日志保留配置
pub async fn handle_get_log_retention(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let (days, capacity, audit_days, daily_days) = state.log_store.requests.retention_full();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "max_age_days": days,
            "max_capacity": capacity.unwrap_or(100_000),
            "audit_max_age_days": audit_days,
            "daily_max_age_days": daily_days,
        }
    })))
}

/// PUT /api/logs/retention — 更新日志保留配置（持久化，后台任务每日执行）
pub async fn handle_update_log_retention(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<LogRetentionBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    // 0 = 清除独立天数（回到跟随请求日志），与前端「清空输入」语义一致
    let audit_days = body.audit_max_age_days.filter(|d| *d > 0);
    // 日聚合档：0 同样视作「留空 = 永久不清」
    let daily_days = body.daily_max_age_days.filter(|d| *d > 0);
    state
        .log_store
        .requests
        .set_retention_full(body.max_age_days, body.max_capacity, audit_days, daily_days)
        .map_err(|e| {
            error_response(
                &format!("Failed to save retention: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    // 设置日聚合保留后同请求立即 prune 一次（蓝本 stats_api 同款语义），
    // 失败只 warn：配置已存，明日的 sweep 会补做。
    let mut daily_pruned: u64 = 0;
    if let Some(n) = daily_days {
        match state
            .log_store
            .daily
            .prune_before(&crate::log::daily_agg::cutoff_date_key(n))
        {
            Ok(m) => daily_pruned = m as u64,
            Err(e) => tracing::warn!("日聚合保留清理失败: {e}"),
        }
    }
    tracing::info!(
        "日志保留配置已更新: max_age_days={:?} max_capacity={:?} audit_max_age_days={:?} daily_max_age_days={:?}",
        body.max_age_days,
        body.max_capacity,
        body.audit_max_age_days,
        body.daily_max_age_days
    );
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "daily_pruned": daily_pruned }
    })))
}

/// POST /api/logs/cleanup — 手动触发一次按保留天数的清理
///
/// 不改配置，按当前配置立即执行一次；未配置天数时按 `days` 请求参数执行
///（给「立即清理 N 天前」按钮用）。
#[derive(Debug, Deserialize)]
pub struct LogCleanupBody {
    #[serde(default)]
    pub days: Option<u64>,
}

pub async fn handle_cleanup_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<LogCleanupBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let (req_days, _capacity, audit_days, daily_days) = state.log_store.requests.retention_full();
    let req_days = body.and_then(|Json(b)| b.days).or(req_days);
    if req_days.is_none() && audit_days.is_none() && daily_days.is_none() {
        return Err(error_response("未配置保留天数", StatusCode::BAD_REQUEST));
    }
    // 请求日志与审计日志各自按自己的窗口清理；审计未单独设天数时跟随请求日志
    let req_cutoff = req_days.map(|d| chrono::Utc::now().timestamp() - (d as i64) * 86400);
    let mut removed = 0u64;
    let mut requests = 0u64;
    if let Some(cutoff) = req_cutoff {
        let n = state
            .log_store
            .requests
            .delete_older_than(cutoff)
            .map_err(|e| error_response(&e.to_string(), StatusCode::INTERNAL_SERVER_ERROR))?;
        requests = n as u64;
        removed += requests;
    }
    // 日聚合档独立于明细：按配置的 daily_max_age_days 现算截止日键。
    // 明细删除不影响聚合数字（报表仍含已删请求），文案由前端确认框承担。
    let mut daily_rows = 0u64;
    if let Some(n) = daily_days {
        daily_rows = state
            .log_store
            .daily
            .prune_before(&crate::log::daily_agg::cutoff_date_key(n))
            .unwrap_or(0) as u64;
        removed += daily_rows;
    }
    let audit_cutoff = audit_days
        .map(|d| chrono::Utc::now().timestamp() - (d as i64) * 86400)
        .or(req_cutoff);
    let mut audits = 0u64;
    if let Some(cutoff) = audit_cutoff {
        audits = state
            .log_store
            .audits
            .delete_older_than(cutoff)
            .unwrap_or(0) as u64;
        removed += audits;
    }
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "removed": removed, "requests": requests, "audits": audits, "daily_rows": daily_rows, "cutoff": req_cutoff }
    })))
}

/// POST /api/logs/agg/rebuild — 手动重建日聚合（仅管理员，逃生门）。
///
/// 流程：清回填标记（报表读路径立刻退回明细现算，不出现半重建假数）→
/// 全量流式重读明细回填（只动 date<今天 的日子，今天归运行期记账）→
/// 重设标记。shrink 守卫在回填内做：既有行计数更大（明细已被 retention
/// 裁过）的行保留不动，宁可旧数不准也不虚构小值。
pub async fn handle_agg_rebuild(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    if let Err(e) = state.log_store.daily.clear_backfill_marker() {
        return Err(error_response(
            &format!("Failed to clear backfill marker: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        ));
    }
    let report = state.log_store.backfill_history(5000).map_err(|e| {
        error_response(
            &format!("Agg rebuild failed: {e}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    super::common::record_audit(
        &state,
        &super::common::admin_id_from_session(&state, &headers).await,
        "logs.agg_rebuild",
        "daily_agg",
        None,
        Some(serde_json::to_value(&report).unwrap_or_default()),
    );
    tracing::info!("日聚合手动重建完成: {report:?}");
    Ok(Json(serde_json::json!({
        "success": true,
        "data": report
    })))
}

/// 报表时区迁移请求体（`POST /api/logs/agg/tz-migrate`）。
///
/// 两个字段都可缺省：`offset_to` 缺省取**当前生效口径**（正常用法就是"把存量行
/// 追平到我刚保存的偏移"）；`offset_from` 缺省 0 = 生产现状 UTC+0，且**只在老库没有
/// 口径标记时**才用到（有标记时以标记为准，见 `LogStore::tz_migrate`）。
#[derive(Debug, Default, Deserialize)]
pub struct TzMigrateRequest {
    #[serde(alias = "offsetFrom")]
    pub offset_from: Option<i32>,
    #[serde(alias = "offsetTo")]
    pub offset_to: Option<i32>,
}

/// 迁移响应里固定回给运维的四条坑（**不许只写在文档里**——面板/CLI 直接读这里）。
///
/// 前三条＝本单约定的"三坑"，第四条＝实现层的关键顺序，缺一条都会被当成"没迁动"
/// 的 bug 报回来。窗口值由调用处 `format!` 填实际日期，避免"文档里的日期"过期。
fn tz_migrate_notices(
    offset_to: i32,
    effective_from: &str,
    window_to: &str,
    today: &str,
) -> Vec<String> {
    vec![
        format!(
            "顺序坑：目标偏移 UTC{offset_to:+} 必须先在「设置 → 报表」保存并生效，否则本端点直接 400（重算用的口径必须与运行期写入口径同源，否则重启后配置回退、数据和运行期又错开）。"
        ),
        format!(
            "分裂窗口：升级到本次调用之间，报表是新旧两套口径混排——新到日志已按 UTC{offset_to:+} 归日，存量聚合行仍停在旧口径。本次重算区间 [{effective_from}, {window_to}] 闭合该窗口。"
        ),
        format!(
            "切换当日偏低、次日自愈：回填与迁移都不覆盖今天（{today} 归运行期记账），所以切换当日的报表只包含切换之后到达的请求。"
        ),
        format!(
            "先删后算：区间 [{effective_from}, {window_to}] 内的旧口径聚合行是**先删除再回填**的。回填自带 shrink 守卫（既有行计数更大就保留不动），不先删就会把旧口径的大值原样留下、等于没迁；若 data.backfill.skipped_shrink 非 0，说明区间外还有被守卫拦住的行，需人工核对明细是否已被 retention 裁过。"
        ),
    ]
}

/// 报表时区迁移的「顺序坑」前置判定（纯函数，便于单测钉死「顺序坑 ⇒ 400」而不构造 `AppState`）。
///
/// 迁移必须「先在「设置 → 报表」保存 `offset_to` 并生效，再调本端点」——重算用的口径必须与
/// 运行期入口径同源，否则重启后配置回退、数据和运行期又错开。这是**调用方错误**（client
/// error）⇒ 与同 handler 的入参越界检查同惯例，返回 400（`tz_migrate_notices` 的文案也正是
/// 这么承诺的）。`LogStore::tz_migrate` 内部的 `ensure!` **保留**作纵深防御（存储故障仍 500）。
fn tz_migrate_order_precheck(current: i32, offset_to: i32) -> Result<(), String> {
    if current == offset_to {
        Ok(())
    } else {
        // 文案与 `LogStore::tz_migrate` 的 ensure!（log/mod.rs）逐字一致——
        // e2e（report-tz-settings.spec.ts）把 400 body 的这句钉死了，别改字。
        Err(format!(
            "目标偏移 {offset_to} 与当前生效口径 {current} 不一致：请先在报表设置里保存偏移，再调迁移端点"
        ))
    }
}

/// POST /api/logs/agg/tz-migrate — 报表时区迁移（#20，逃生门，写操作）。
///
/// 与 `/api/logs/agg/rebuild` 的关系：rebuild 只按**当前**口径重算历史日，
/// 迁移 = 「先删掉旧口径落在窗口内的聚合行，再走同一条回填」+ 落口径标记。
/// 因此迁移**不自动发生在启动/cron**（生产机不做隐式重写库），必须管理员显式点。
///
/// 全程幂等：`dailyagg:tz_offset` 标记已是目标口径就直接返回，不再删也不再重算
/// （运维多点一次按钮不会把报表抖一遍）。
pub async fn handle_agg_tz_migrate(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TzMigrateRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _ = verify_admin(&state, &headers).await?;
    let offset_to = body
        .offset_to
        .unwrap_or_else(crate::config::report_tz_offset);
    let offset_from = body.offset_from.unwrap_or(0);
    for (v, label) in [
        (offset_from, "旧口径 offset_from"),
        (offset_to, "新口径 offset_to"),
    ] {
        if !crate::config::report_tz_offset_valid(v) {
            return Err(error_response(
                &format!(
                    "{label}={v} 越界：必须在 {}~{} 之间（整数小时，UTC 偏移）",
                    crate::config::REPORT_TZ_OFFSET_MIN,
                    crate::config::REPORT_TZ_OFFSET_MAX
                ),
                StatusCode::BAD_REQUEST,
            ));
        }
    }
    // 顺序坑（契约 50-report-tz-impl.md §120/224/239）：目标偏移必须已先保存并生效——
    // 属调用方错误 ⇒ **400**（与本 handler 的越界检查同惯例；`tz_migrate_notices` 的文案
    // 亦承诺「否则本端点直接 400」）。`tz_migrate` 内部的 `ensure!` 保留作纵深防御；
    // 真·存储故障（earliest_day/delete_day_range/backfill_history/set_tz_marker）
    // 仍走下面 map_err 的 **500**，不得一律改 400。
    if let Err(msg) = tz_migrate_order_precheck(crate::config::report_tz_offset(), offset_to) {
        // 状态码 400（client 前置违例），body 形状与存储故障路径同构（"Agg tz migrate failed: {msg}"），
        // 供 e2e 桩逐字对齐（report-tz-settings.spec.ts 钉住了这句）。
        return Err(error_response(
            &format!("Agg tz migrate failed: {msg}"),
            StatusCode::BAD_REQUEST,
        ));
    }
    let report = state
        .log_store
        .tz_migrate(offset_from, offset_to)
        .map_err(|e| {
            error_response(
                &format!("Agg tz migrate failed: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    super::common::record_audit(
        &state,
        &super::common::admin_id_from_session(&state, &headers).await,
        "report.tz_migrate",
        "daily_agg",
        Some(serde_json::json!({ "offsetFrom": offset_from, "offsetTo": offset_to })),
        Some(serde_json::to_value(&report).unwrap_or_default()),
    );
    tracing::info!("报表时区迁移完成: {report:?}");
    let today = crate::log::daily_agg::today_key();
    Ok(Json(serde_json::json!({
        "success": true,
        "data": report,
        // 与 data.effective_from 同值，另给前端一个稳定驼峰键（面板不必知道内核字段名）
        "tzEffectiveFrom": report.effective_from,
        "today": today,
        "notices": tz_migrate_notices(
            offset_to,
            &report.effective_from,
            &report.window_to,
            &today,
        ),
    })))
}

/// GET /api/logs/runtime — 读取运行日志环形缓冲快照。
///
/// 对照 Agent2API「运行日志页」后端。`since_id` 查询参数用于未读水位筛选
/// （只返回 id > since_id 的新日志）；`level` / `category` 做不区分大小写的
/// 子串过滤，`limit` 截断返回条数（缺省不截断）。
pub async fn handle_get_runtime_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<RuntimeLogsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    Ok(Json(serde_json::json!({
        "success": true,
        "data": crate::runtime_log::snapshot(
            params.since_id,
            params.level.as_deref(),
            params.category.as_deref(),
            params.limit,
        ),
    })))
}

/// POST /api/logs/runtime/clear — 按筛选清空运行日志环形缓冲。
///
/// 只清内存运行日志，不触碰落库的请求日志/审计日志（与 A2A `DELETE /api/logs` 同语义）：
/// 带生效筛选条件时只删命中条目；无任何收窄筛选时必须显式带 `all=1`（或 `all=true`），
/// 否则返回 400 拒绝全清（防查询串丢失导致整缓冲被误清）。返回删除条数。
pub async fn handle_clear_runtime_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<RuntimeLogFilterQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let filter = params.filter();
    let removed = if filter.has_active_filter() {
        crate::runtime_log::clear_filtered(&filter)
    } else if params.explicit_all() {
        crate::runtime_log::clear()
    } else {
        return Err(error_response(
            "未指定筛选条件：要清空全部运行日志请显式带 all=1",
            StatusCode::BAD_REQUEST,
        ));
    };
    Ok(Json(serde_json::json!({
        "success": true,
        "data": { "removed": removed },
    })))
}

/// GET /api/logs/runtime/export — 按当前筛选导出运行日志为 JSONL。
pub async fn handle_export_runtime_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<RuntimeLogFilterQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let filter = params.filter();
    let body = crate::runtime_log::export_jsonl_filtered(&filter);
    Ok((
        axum::http::StatusCode::OK,
        [
            (
                axum::http::header::CONTENT_TYPE,
                "application/x-ndjson; charset=utf-8",
            ),
            (
                axum::http::header::CONTENT_DISPOSITION,
                "attachment; filename=\"runtime_logs.jsonl\"",
            ),
        ],
        body,
    )
        .into_response())
}

/// 运行日志查询参数。
#[derive(Debug, Deserialize)]
pub struct RuntimeLogsQuery {
    /// 未读水位：只返回 id 大于此值的日志（前端轮询用）。
    pub since_id: Option<u64>,
    /// 按级别过滤（不区分大小写子串，如 error / warn）。
    #[serde(default)]
    pub level: Option<String>,
    /// 按类别过滤（不区分大小写子串，如 aigx::api::admin）。
    #[serde(default)]
    pub category: Option<String>,
    /// 返回条数上限（夹在 1..=MAX_ENTRIES；缺省不截断）。
    #[serde(default)]
    pub limit: Option<usize>,
}

/// 运行日志导出 / 清空共用的筛选查询参数（与前端面板过滤条件同口径）。
#[derive(Debug, Default, Deserialize)]
pub struct RuntimeLogFilterQuery {
    /// 视图档位：`important`（非 debug/trace）/ `debug`（仅 debug/trace）/ `all`（全部）。
    #[serde(default)]
    pub view: Option<String>,
    /// 级别档位：`error` / `warn`（警告及以上）/ `info`（信息及以上）。
    #[serde(default)]
    pub level: Option<String>,
    /// 分类子串（不区分大小写）。
    #[serde(default)]
    pub category: Option<String>,
    /// 关键词子串（不区分大小写）。
    #[serde(default)]
    pub keyword: Option<String>,
    /// 快照水位：只处理 `id <= until_id` 的条目（防止新到日志被顺手清掉）。
    #[serde(default, alias = "untilId")]
    pub until_id: Option<u64>,
    /// 显式全清标志（`all=1` / `all=true`），仅在无收窄筛选时作为全清护栏凭据。
    #[serde(default)]
    pub all: Option<String>,
}

impl RuntimeLogFilterQuery {
    fn filter(&self) -> crate::runtime_log::RuntimeLogFilter {
        crate::runtime_log::RuntimeLogFilter::new(
            self.view.as_deref(),
            self.level.as_deref(),
            self.category.as_deref(),
            self.keyword.as_deref(),
            self.until_id,
        )
    }

    fn explicit_all(&self) -> bool {
        self.all
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| value == "1" || value == "true")
    }
}

/// GET /api/routing/replay/{request_id} —— 路由回放只读投影（Phase1-B）。
///
/// 只吐回放相关字段（候选序/过滤原因/选中/策略快照/账号级逐账号细因/
/// attempts/phase），不携带对话与计费明细——回放面板的数据源与日志详情
/// 解耦。`route_replay` 开关关闭的历史日志里相应字段为缺省（空/None）。
/// 管理员鉴权；冷路径（按 request_id 线性扫保留窗口，有 retention 上限）。
pub async fn handle_get_route_replay(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(request_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let found = state.log_store.requests.get_by_request_id(&request_id);
    let Some(log) = found else {
        // 回放左栏「仅在途」行传的是进程内在途表 id（与落账日志主键不同）：
        // 在途期间返回真实在途快照并标 `inflight: true`，不伪装成已落账完整回放。
        if let Some(entry) = state
            .inflight
            .list()
            .into_iter()
            .find(|entry| entry.id == request_id)
        {
            return Ok(Json(serde_json::json!({
                "success": true,
                "data": {
                    "log_id": Value::Null,
                    "request_id": entry.id,
                    "inflight": true,
                    "model": entry.model,
                    "origin_model": Value::Null,
                    "created_at": entry.started_at,
                    "status_code": 0,
                    "attempts": 0,
                    "phase": "running",
                    "candidate_channels": Vec::<String>::new(),
                    "filtered_channels": Vec::<Value>::new(),
                    "selected_channel": entry.channel_id,
                    "channel_name": entry.channel_name,
                    "latency_ms": entry.elapsed_ms,
                    "attempt_details": Vec::<Value>::new(),
                    "route_config": Value::Null,
                }
            })));
        }
        return Err(error_response("Log not found", StatusCode::NOT_FOUND));
    };
    Ok(Json(serde_json::json!({
        "success": true,
        "data": {
            "log_id": log.id,
            "request_id": log.request_id,
            "model": log.model,
            "origin_model": log.origin_model,
            "created_at": log.created_at,
            "status_code": log.status_code,
            "attempts": log.attempts,
            "phase": log.phase,
            "candidate_channels": log.candidate_channels,
            "filtered_channels": log.filtered_channels,
            "selected_channel": log.selected_channel,
            "route_attribution": log.route_attribution(),
            "special_route": log.special_route,
            "latency_ms": log.latency_ms,
            "first_response_ms": log.first_response_ms,
            "output_tokens": log.output_tokens,
            "route_config": log.route_config,
            "route_truncated": log.route_truncated,
            "attempt_details": log.attempt_details,
            "attempt_details_truncated": log.attempt_details_truncated,
            "account_skips": log.account_skips,
            "purge_applied": log.purge_applied,
            "purge_evaluated": log.purge_evaluated,
            "purge_preset_id": log.purge_preset_id,
            "purge_match_kind": log.purge_match_kind,
            "purge_structured_appended": log.purge_structured_appended,
        }
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 普通用户视角必须剥离破甲使用标记（`purge_applied`）及其他 admin 专属字段，
    /// 且不误伤统计字段 —— 这是列表页「破甲仅管理员可见」的权限边界单测。
    ///
    /// 剥离实现已收口到 `crate::log::strip_non_admin_fields`（列表与 JSON 导出共用），
    /// 本测断的是**这个 handler 用的那把刀**的输出形状，不是某个本地副本。
    #[test]
    fn strip_non_admin_fields_drops_purge_applied_keeps_stats() {
        let mut obj = serde_json::json!({
            "id": "log-1",
            "model": "gpt-4",
            "cost": 0.12,
            "status_code": 200,
            "purge_applied": true,
            "purge_preset_id": "openai-gpt-6-3-astra",
            "purge_match_kind": "exact",
            "purge_skill_hits": [{ "name": "report-guide", "keyword": "报表" }],
            "debug": { "request_body": "x" },
            "conversation": { "messages": [] },
            "candidate_channels": ["ch-a"],
            "filtered_channels": [{ "channel_id": "ch-b", "reason": "x" }],
            "selected_channel": "ch-a",
        })
        .as_object()
        .cloned()
        .expect("object");
        crate::log::strip_non_admin_fields(&mut obj);
        // admin 专属字段全部剥离（含破甲标记）
        for k in [
            "purge_applied",
            "purge_preset_id",
            "purge_match_kind",
            "purge_skill_hits",
            "debug",
            "conversation",
            "candidate_channels",
            "filtered_channels",
            "selected_channel",
        ] {
            assert!(!obj.contains_key(k), "非管理员不应下发 `{k}`");
        }
        // 统计字段保留
        assert_eq!(obj.get("id").and_then(|v| v.as_str()), Some("log-1"));
        assert_eq!(obj.get("cost").and_then(|v| v.as_f64()), Some(0.12));
        assert_eq!(obj.get("status_code").and_then(|v| v.as_u64()), Some(200));
    }

    /// ★本单主修：普通用户拿到的 `attempt_details` 里不能再有「哪家上游 / 哪个渠道 /
    /// 哪个上游模型」，但**轮次 / 状态 / 耗时 / 错误文案必须还在**（否则「为什么失败」
    /// 变成不可解释）。
    ///
    /// 变异判据：把 `mask_upstream_identity` 里对 `attempt_details` 的递归段删掉 ⇒
    /// 本用例的 `channelName` / `provider` / 上游模型名三条断言全红（旧实现就是这个
    /// 形态：顶层遮了、明细原样下发）。
    #[test]
    fn non_admin_attempt_details_lose_upstream_topology_but_keep_timeline() {
        let mut log = crate::log::RequestLog::new();
        log.id = "log-1".into();
        log.user_id = Some("u1".into());
        log.model = "glm-4-plus".into(); // 映射后的上游真名
        log.origin_model = Some("gpt-4o".into()); // 用户请求名
        log.channel_id = Some("ch-9".into());
        log.channel_name = Some("讯飞星辰".into());
        log.provider = Some("trae".into());
        log.attempts = 2;
        log.attempt_details = vec![
            crate::log::AttemptDetail {
                response_at: None,
                index: 1,
                channel_id: "ch-9".into(),
                channel_name: "讯飞星辰".into(),
                provider: "trae".into(),
                account: "acct-1".into(),
                model: "glm-4-plus".into(),
                sticky_hit: true,
                started_at: 1_700_000_000,
                finished_at: Some(1_700_000_001),
                status: Some(502),
                error: Some("upstream returned HTTP 502".into()),
                notice: None,
            },
            crate::log::AttemptDetail {
                response_at: None,
                index: 2,
                channel_id: "ch-10".into(),
                channel_name: "天翼云服务器_Agent2API".into(),
                provider: "xiaohuanxiong".into(),
                account: String::new(),
                model: "glm-4-plus".into(),
                sticky_hit: false,
                started_at: 1_700_000_002,
                finished_at: Some(1_700_000_003),
                status: Some(200),
                error: None,
                notice: None,
            },
        ];
        let mut value = serde_json::to_value(&log).expect("序列化");
        // 正向前提：未剥离时上游身份确实在（否则下面的断言是空转）
        let raw = serde_json::to_string(&value).expect("raw");
        assert!(raw.contains("讯飞星辰"), "构造前提：原始载荷应含渠道名");
        assert!(
            raw.contains("\"provider\":\"trae\""),
            "构造前提：原始载荷应含供应商"
        );

        if let Some(obj) = value.as_object_mut() {
            crate::log::strip_non_admin_fields(obj);
        }

        // 1) 上游拓扑：渠道名 / 渠道 id / 供应商 / 上游模型名，一个都不许剩
        let stripped = serde_json::to_string(&value).expect("stripped");
        for needle in [
            "讯飞星辰",
            "天翼云服务器",
            "ch-9",
            "ch-10",
            "trae",
            "xiaohuanxiong",
            "glm-4-plus",
            "acct-1",
        ] {
            assert!(
                !stripped.contains(needle),
                "非管理员不得看穿上游拓扑，`{needle}` 仍在载荷里：{stripped}"
            );
        }
        let obj = value.as_object().expect("object");
        // 顶层同样遮掉（provider 是「上游家」，与明细同一维度）
        assert!(!obj.contains_key("provider"), "顶层 provider 必须剥离");
        assert!(!obj.contains_key("channel_id"));
        assert!(!obj.contains_key("channel_name"));
        assert_eq!(
            obj.get("model").and_then(|v| v.as_str()),
            Some("gpt-4o"),
            "model 应重写为请求侧原名"
        );

        // 2) 用户有权知道自己的请求细节：轮次 / 状态码 / 耗时 / 错误文案 / 重试计数
        let rows = obj
            .get("attempt_details")
            .and_then(|v| v.as_array())
            .expect("attempt_details 结构必须保留（B 方案：不整块砍）");
        assert_eq!(rows.len(), 2, "两条尝试都要在");
        let first = rows[0].as_object().expect("row object");
        assert_eq!(first.get("index").and_then(|v| v.as_u64()), Some(1));
        assert_eq!(first.get("status").and_then(|v| v.as_u64()), Some(502));
        assert_eq!(
            first.get("startedAt").and_then(|v| v.as_i64()),
            Some(1_700_000_000)
        );
        assert_eq!(
            first.get("finishedAt").and_then(|v| v.as_i64()),
            Some(1_700_000_001)
        );
        assert_eq!(
            first.get("error").and_then(|v| v.as_str()),
            Some("upstream returned HTTP 502"),
            "失败文案是用户排查自己请求的依据，必须保留"
        );
        assert_eq!(first.get("stickyHit").and_then(|v| v.as_bool()), Some(true));
        // 明细行内不再有身份键（camelCase 拼写，AttemptDetail 带 rename_all）
        for k in [
            "channelId",
            "channelName",
            "provider",
            "account",
            "channel_id",
            "channel_name",
        ] {
            assert!(!first.contains_key(k), "明细行不应下发 `{k}`");
        }
        // 明细行 model 走同一把刀：换成请求侧原名（不是删除，形状不变）
        assert_eq!(
            first.get("model").and_then(|v| v.as_str()),
            Some("gpt-4o"),
            "明细行 model 必须与顶层同口径（请求侧原名）"
        );
        assert_eq!(
            obj.get("attempts").and_then(|v| v.as_u64()),
            Some(2),
            "重试计数是用户可见列，不得连带剥离"
        );
    }

    /// 管理员视角**原样**：同一个 handler 在 `admin = true` 时不走剥离，
    /// `attempt_details` 的渠道 / 供应商 / 上游模型名全部保留（排障需要）。
    ///
    /// 与上面那条成对存在 —— 只测「非管理员被遮」不测「管理员没被误伤」，
    /// 一个把所有字段都删掉的实现也能过。
    #[test]
    fn admin_view_keeps_attempt_details_topology() {
        let mut log = crate::log::RequestLog::new();
        log.model = "glm-4-plus".into();
        log.channel_id = Some("ch-9".into());
        log.channel_name = Some("讯飞星辰".into());
        log.provider = Some("trae".into());
        log.attempt_details = vec![crate::log::AttemptDetail {
            response_at: None,
            index: 1,
            channel_id: "ch-9".into(),
            channel_name: "讯飞星辰".into(),
            provider: "trae".into(),
            account: String::new(),
            model: "glm-4-plus".into(),
            sticky_hit: false,
            started_at: 0,
            finished_at: None,
            status: Some(200),
            error: None,
            notice: None,
        }];
        // admin = true ⇒ handler 不调 strip_non_admin_fields，载荷就是序列化原样
        let value = serde_json::to_value(&log).expect("序列化");
        let json = serde_json::to_string(&value).expect("json");
        for needle in ["讯飞星辰", "ch-9", "\"provider\":\"trae\"", "glm-4-plus"] {
            assert!(
                json.contains(needle),
                "管理员必须能看到 `{needle}`（排障依赖）：{json}"
            );
        }
        assert_eq!(
            value
                .get("attempt_details")
                .and_then(|v| v.as_array())
                .map(|r| r.len()),
            Some(1)
        );
    }

    /// 「同一个判据不许两处实现」的守卫：`logs.rs` 自己**不得**再抄一份字段清单。
    ///
    /// 历史形态就是这里有一份逐字段 remove 的清单、`log/mod.rs` 的导出路径又抄
    /// 一份 —— `purge_applied` 与 `attempt_details` 都是「一处补了、另一处没补」。
    /// 变异判据：把清单搬回本文件（哪怕只是加回一行 remove）⇒ 红。
    ///
    /// needle 运行时拼接：本测试源码就在被扫描文件里，写整串会自匹配。
    #[test]
    fn strip_list_is_not_duplicated_in_this_file() {
        let src = include_str!("logs.rs");
        let needle = ["obj.re", "move(\"candidate_channels\")"].concat();
        assert!(
            !src.contains(&needle),
            "本文件不得再抄剥离清单（唯一实现在 log::strip_non_admin_fields）"
        );
        let wired = [".response", "_value(admin)"].concat();
        assert!(src.contains(&wired), "列表 handler 必须复用权限隔离投影");
    }

    /// 迁移响应必须把四条坑原文吐给调用方（本单约定：**不许只写在文档里**）。
    ///
    /// 逐条断言而不是只数条数：漏字就会让运维把"窗口内先删再回填"当成默认行为，
    /// 而这条恰恰是排查"迁移后数字没变"的第一现场。
    #[test]
    fn tz_migrate_notices_spell_out_every_pit() {
        let notices = tz_migrate_notices(8, "2026-01-31", "2026-11-07", "2026-11-08");
        assert_eq!(notices.len(), 4, "四条坑少一条都算缺陷：{notices:?}");
        let joined = notices.join("\n");
        // ① 顺序坑：偏移没先保存 → 400
        assert!(
            joined.contains("先在「设置 → 报表」保存"),
            "缺顺序坑：{joined}"
        );
        assert!(joined.contains("UTC+8"), "缺目标偏移：{joined}");
        // ② 分裂窗口 + 重算区间（日期必须是真的窗口，不能是模板占位）
        assert!(
            joined.contains("新旧两套口径混排"),
            "缺分裂窗口坑：{joined}"
        );
        assert!(
            joined.contains("[2026-01-31, 2026-11-07]"),
            "重算区间没写实际日期：{joined}"
        );
        // ③ 切换当日偏低、次日自愈
        assert!(
            joined.contains("切换当日偏低、次日自愈"),
            "缺当日偏低坑：{joined}"
        );
        // ④ 先删后算绕开 shrink 守卫（排查"数字没变"的第一现场）
        assert!(joined.contains("先删后算"), "缺先删后算坑：{joined}");
        assert!(
            joined.contains("shrink 守卫"),
            "没点出 shrink 守卫这条根因：{joined}"
        );
        assert!(
            joined.contains("skipped_shrink"),
            "没给运维可核对的字段名：{joined}"
        );
    }

    /// 请求体两种命名都收（面板习惯 camelCase，命令行用 snake_case），且允许空体。
    #[test]
    fn tz_migrate_request_accepts_both_cases_and_partial_body() {
        let parse = |raw: &str| -> (Option<i32>, Option<i32>) {
            let v: TzMigrateRequest = serde_json::from_str(raw).expect("应能解析");
            (v.offset_from, v.offset_to)
        };
        assert_eq!(parse(r#"{"offset_from":-3}"#), (Some(-3), None));
        assert_eq!(parse(r#"{"offsetTo":14}"#), (None, Some(14)));
        assert_eq!(
            parse(r#"{"offsetFrom":8,"offset_to":8}"#),
            (Some(8), Some(8))
        );
        // 空体＝"把存量行追平到我刚保存的口径"，是正常用法
        assert_eq!(parse("{}"), (None, None));
    }

    // ── aigx_logs_purge：before 边界 + 单次限量 + pre-audit 存活 ──────────────

    #[test]
    fn exact_request_does_not_distinguish_missing_foreign_or_ownerless_for_members() {
        let store = test_log_store("exact_request_access");
        let mut row = crate::log::RequestLog::new();
        row.request_id = Some("req-owner".into());
        row.user_id = Some("owner".into());
        store.requests.add(row).unwrap();
        let mut ownerless = crate::log::RequestLog::new();
        ownerless.request_id = Some("req-admin".into());
        store.requests.add(ownerless).unwrap();
        assert!(exact_visible_request_log(&store.requests, "req-owner", Some("owner")).is_some());
        assert!(exact_visible_request_log(&store.requests, "req-owner", None).is_some());
        for id in ["req-missing", "req-owner", "req-admin", "bad/id"] {
            assert!(exact_visible_request_log(&store.requests, id, Some("unrelated")).is_none());
        }
    }

    /// 每用例独占一个干净目录（先清后建，避免复用进程内残留的 aigx.db）。
    fn test_log_store(tag: &str) -> crate::log::LogStore {
        let dir =
            std::env::temp_dir().join(format!("aigx-logs-purge-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        crate::log::LogStore::new(std::sync::Arc::new(crate::storage::FileStore::new(dir)))
    }

    /// 纯选择逻辑：严格 `created_at < before`（等号不选）、最旧优先、`max` 截断。
    #[test]
    fn select_purge_ids_is_before_bounded_and_oldest_first() {
        let rows = vec![
            (100i64, "a".to_string()),
            (200, "b".to_string()),
            (300, "c".to_string()),
        ];
        assert_eq!(
            select_purge_ids(&rows, 250, 10),
            vec!["a".to_string(), "b".to_string()]
        );
        // 严格小于：created_at == before 不选（before 边界不可越）
        assert!(select_purge_ids(&rows, 100, 10).is_empty());
        // max 截断，且优先取最旧
        assert_eq!(
            select_purge_ids(&rows, 999, 2),
            vec!["a".to_string(), "b".to_string()]
        );
        // 乱序输入也按时间升序
        let shuffled = vec![
            (300i64, "c".to_string()),
            (100, "a".to_string()),
            (200, "b".to_string()),
        ];
        assert_eq!(
            select_purge_ids(&shuffled, 999, 3),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
    }

    /// ★机制核心：清理审计日志后，那条 **`logs.purge` 前置 audit 必须仍在**，
    /// 且窗口内的旧审计被删、窗口外的保留。
    ///
    /// **变异取证**：删掉 `purge_logs_before_core` 里的 `log_store.record_audit(...)`
    /// 调用，`purge_logs.len() == 1` 这条断言立刻变红（= 机制未被破坏的可验证证据）。
    #[test]
    fn purge_pre_audit_survives_and_window_is_bounded() {
        let store = test_log_store("survival");
        let now = chrono::Utc::now().timestamp();
        for (id, ts) in [
            ("old-1", now - 300),
            ("old-2", now - 200),
            ("new-1", now - 10),
        ] {
            let mut a = crate::log::AuditLog::new("admin-x", "seed", id);
            a.id = id.to_string();
            a.created_at = ts;
            store.audits.add(a).expect("add audit");
        }
        // 只清 created_at < now-100 ⇒ 命中 old-1/old-2；new-1 与 pre-audit 都在窗外
        let before = now - 100;
        let outcome = purge_logs_before_core(&store, "admin-1", PurgeTarget::Audits, before, 1000)
            .expect("purge 正常路径应成功");
        assert_eq!(outcome.matched, 2, "仅应命中两条旧审计");
        assert_eq!(outcome.removed, 2);

        let remaining = store.audits.list();
        let ids: Vec<&str> = remaining.iter().map(|a| a.id.as_str()).collect();
        assert!(ids.contains(&"new-1"), "窗口外审计必须保留：{ids:?}");
        assert!(
            !ids.contains(&"old-1") && !ids.contains(&"old-2"),
            "窗口内旧审计应被删：{ids:?}"
        );

        // ★ pre-audit 存活：实现里 record_audit 一被删，此处即红
        let purge_logs: Vec<_> = remaining
            .iter()
            .filter(|a| a.action == PURGE_AUDIT_ACTION)
            .collect();
        assert_eq!(
            purge_logs.len(),
            1,
            "必须恰好留一条 logs.purge 审计：{ids:?}"
        );
        let entry = purge_logs[0];
        assert_eq!(entry.target, "audits", "audit target 必须是目标口径");
        let payload = entry.before.as_deref().unwrap_or_default();
        for needle in [
            "\"tool\":\"aigx_logs_purge\"",
            "\"action\":\"audits\"",
            "\"before\":",
            "\"max\":1000",
        ] {
            assert!(
                payload.contains(needle),
                "audit payload 缺 {needle}（留痕不可核）：{payload}"
            );
        }
    }

    /// 判据⑥（#32 fail-closed）：前置审计写失败 ⇒ **拒绝清理**（零删、目标行仍在）并返回
    /// 可辨「留痕失败导致中止」的错误。用可注入 seam 确定性模拟写失败（无需制造存储故障）。
    ///
    /// **反向变异**：把 core 里的 `preaudit(&payload)?;` 改成忽略其结果（best-effort）⇒ 本用例必红
    /// （`res.expect_err` 拿不到 Err、且 `old-1` 已被删）。
    #[test]
    fn purge_refuses_to_delete_when_preaudit_write_fails() {
        let store = test_log_store("failclosed");
        let now = chrono::Utc::now().timestamp();
        let mut a = crate::log::AuditLog::new("admin-x", "seed", "t");
        a.id = "old-1".to_string();
        a.created_at = now - 300; // 落在窗口内、本可被删
        store.audits.add(a).expect("seed audit");

        let res = purge_logs_before_core_with(&store, PurgeTarget::Audits, now - 100, 1000, |_| {
            Err("注入的审计写失败".to_string())
        });
        let err = res.expect_err("审计写失败必须中止清理（fail-closed）");
        assert!(err.contains("注入的审计写失败"), "错误需携带原因：{err}");
        assert!(
            store.audits.list().iter().any(|x| x.id == "old-1"),
            "拒绝时不得删除任何行（fail-open 会把它删掉 ⇒ 反向变异可检出）"
        );
    }

    /// 判据⑥ 包装器级出口（G5，#32 复核）：core `Err` ⇒ **500**（**绝非** 200）+ 文案表意
    /// 「因留痕失败而中止」并携带失败原因。反向变异：把出口状态码改成 200 ⇒ 本用例必红。
    #[test]
    fn purge_wrapper_maps_preaudit_failure_to_500() {
        let (status, body) = purge_preaudit_failed_response("boom");
        assert_eq!(
            status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "core Err 必须回 500（改成 200 即红）"
        );
        assert_eq!(body.0["success"], serde_json::json!(false));
        let msg = body.0["error"].as_str().unwrap_or_default();
        assert!(
            msg.contains("已拒绝清理"),
            "文案需表意「因留痕失败而中止」：{msg}"
        );
        assert!(msg.contains("boom"), "需携带失败原因：{msg}");
    }

    /// G5 **接线**源锚（验证线 `60-batch2-verify.md` §12.6 报出的弱锚）：上面那条只测了纯函数
    /// helper；若有人把 wrapper 里那段改成内联 200，helper 测试**仍绿** ⇒「测了 helper、没测接线」
    /// 的假绿。本锚钉住 wrapper 体内的逐字接线（`logs.rs:602`，一行未折行）。
    ///
    /// 本机复算：`grep -c "Err(e) => return Err(purge_preaud…"`（模式尾部截断，防本注释自匹配）
    /// = **1**（`logs.rs:602`）。needle 运行时拼接：本测试字面量就在被扫描文件里，写整串会自匹配。
    ///
    /// 变异判据（本机禁编译，**未在真 Rust 执行**；buggy/修复版并列取证）：
    /// - 修复版（现状 `:602`）：`Err` 分支经 helper `purge_preaudit_failed_response(&e)` 返回 500。
    /// - buggy 版：把该分支改成内联 `error_response(…, StatusCode::OK)`（200）⇒ 本锚 `count == 1`
    ///   **直接红**；而上面那条 helper 测试因 helper 未变仍绿 —— 这正是弱锚的病灶。
    #[test]
    fn purge_wrapper_wires_preaudit_failure_to_500_helper() {
        let src = include_str!("logs.rs");
        let needle = [
            "Err(e) => return Err(purge_",
            "preaudit_failed_response(&e))",
        ]
        .concat();
        assert_eq!(
            src.matches(&needle).count(),
            1,
            "wrapper 的 fail-closed 接线必须恰好一处（grep 复算=1；见上方注释，一行形态）"
        );
    }

    /// 空窗口（`eligible == 0`）：**早退不写** `logs.purge`（防「零成本刷审计行」通道）。
    /// 反向变异：去掉 core 里的 `eligible == 0` 早退 ⇒ 会多落一条审计行 ⇒ 本用例必红。
    #[test]
    fn purge_empty_window_writes_no_audit() {
        let store = test_log_store("emptywin");
        let now = chrono::Utc::now().timestamp();
        // created_at = now ⇒ 不落入 before = now-100 的窗口
        let mut a = crate::log::AuditLog::new("admin-x", "seed", "t");
        a.id = "future-1".to_string();
        a.created_at = now;
        store.audits.add(a).expect("seed audit");
        let before_len = store.audits.list().len();

        let o = purge_logs_before_core(&store, "admin-1", PurgeTarget::Audits, now - 100, 1000)
            .expect("空窗口应正常返回");
        assert_eq!((o.matched, o.removed, o.remaining), (0, 0, 0));
        assert_eq!(
            store.audits.list().len(),
            before_len,
            "空窗口不得新增任何审计行（含 logs.purge）"
        );
        assert!(
            !store
                .audits
                .list()
                .iter()
                .any(|x| x.action == PURGE_AUDIT_ACTION),
            "空窗口不应落 logs.purge"
        );
    }

    /// 清请求日志**绝不**触碰审计存储（证据隔离）；审计里的 logs.purge 留痕照旧落。
    #[test]
    fn purge_requests_never_touches_audit_store() {
        let store = test_log_store("isolation");
        let now = chrono::Utc::now().timestamp();
        let mut a = crate::log::AuditLog::new("admin-x", "seed", "t");
        a.id = "aud-keep".to_string();
        a.created_at = now - 9999;
        store.audits.add(a).expect("add audit");
        let rl = crate::log::RequestLog {
            id: "req-old".to_string(),
            created_at: now - 9999,
            ..Default::default()
        };
        store.requests.add(rl).expect("add reqlog");

        purge_logs_before_core(&store, "admin-1", PurgeTarget::Requests, now - 100, 1000)
            .expect("purge 正常路径应成功");

        assert!(
            store
                .requests
                .all_sorted_asc()
                .iter()
                .all(|l| l.id != "req-old"),
            "窗口内旧请求日志应被删"
        );
        assert!(
            store.audits.list().iter().any(|a| a.id == "aud-keep"),
            "清请求日志不得动审计证据"
        );
    }

    // ── G1/G2（#32 复核）：`before` 窗口守卫与 `max` 封顶的单测 ──────────────

    /// G1：`before > now` 守卫——拒绝「清空未来窗」，`==` 边界放行。
    #[test]
    fn purge_before_guard_rejects_future_window() {
        assert!(purge_before_is_valid(100, 100), "before == now 应放行");
        assert!(purge_before_is_valid(99, 100), "过去窗口应放行");
        assert!(!purge_before_is_valid(101, 100), "未来窗口必须拒绝");
        assert!(!purge_before_is_valid(i64::MAX, 0));
    }

    /// G2：「单次限量」封顶——`max` 一律夹到 `1..=PURGE_MAX_PER_CALL`（含超上限封顶）。
    #[test]
    fn purge_cap_max_clamps_to_hard_ceiling() {
        assert_eq!(purge_cap_max(0), 1, "0 → 下界 1");
        assert_eq!(purge_cap_max(1), 1);
        assert_eq!(purge_cap_max(500), 500, "区间内原样");
        assert_eq!(purge_cap_max(PURGE_MAX_PER_CALL), PURGE_MAX_PER_CALL);
        assert_eq!(
            purge_cap_max(PURGE_MAX_PER_CALL + 1),
            PURGE_MAX_PER_CALL,
            "超上限 → 封顶"
        );
        assert_eq!(purge_cap_max(usize::MAX), PURGE_MAX_PER_CALL);
    }

    /// 截断显式化（lead 裁定③）：保留 clamp，但返回 `(生效上限, 是否截断)`；`0` 被抬到 `1`
    /// **不算**截断（`truncated` 仅在请求值被**调低**时为真）。
    #[test]
    fn purge_limit_plan_reports_truncation_explicitly() {
        assert_eq!(purge_limit_plan(0), (1, false), "0 抬高到 1，不算截断");
        assert_eq!(purge_limit_plan(500), (500, false));
        assert_eq!(
            purge_limit_plan(PURGE_MAX_PER_CALL),
            (PURGE_MAX_PER_CALL, false)
        );
        assert_eq!(
            purge_limit_plan(PURGE_MAX_PER_CALL + 1),
            (PURGE_MAX_PER_CALL, true),
            "超上限 ⇒ 生效上限封顶且 truncated=true"
        );
        assert_eq!(purge_limit_plan(50_000), (PURGE_MAX_PER_CALL, true));
    }

    /// 截断显式化：限量导致「没删完」时，核心如实报 `remaining`（窗口内剩余条数）。
    #[test]
    fn purge_reports_remaining_when_limited() {
        let store = test_log_store("remaining");
        let now = chrono::Utc::now().timestamp();
        for (id, age) in [
            ("o1", 300),
            ("o2", 280),
            ("o3", 260),
            ("o4", 240),
            ("o5", 220),
        ] {
            let mut a = crate::log::AuditLog::new("admin-x", "seed", "t");
            a.id = id.to_string();
            a.created_at = now - age;
            store.audits.add(a).expect("seed audit");
        }
        let o = purge_logs_before_core(&store, "admin-1", PurgeTarget::Audits, now - 100, 2)
            .expect("purge 正常路径应成功");
        assert_eq!(o.matched, 2, "限额 2");
        assert_eq!(o.removed, 2);
        assert_eq!(
            o.remaining, 3,
            "窗口内 5 条、删 2 ⇒ 剩 3（未删完需显式回报）"
        );
        let ids: Vec<String> = store.audits.list().into_iter().map(|a| a.id).collect();
        assert!(
            !ids.contains(&"o1".to_string()) && !ids.contains(&"o2".to_string()),
            "最旧两条被删：{ids:?}"
        );
        assert!(ids.contains(&"o3".to_string()), "剩余的在库：{ids:?}");
    }

    // ── 顺序坑返 400（#10 裁定）与「存储故障仍 500」的守卫 ──────────────────

    /// 顺序坑（`offset_to` ≠ 当前生效口径）是**调用方错误** ⇒ 400 判定；文案与 e2e
    /// 钉死的那句逐字一致（前缀 "Agg tz migrate failed: " 由 handler 补）。
    #[test]
    fn tz_migrate_order_pitfall_is_client_error() {
        assert!(tz_migrate_order_precheck(8, 8).is_ok());
        assert!(tz_migrate_order_precheck(0, 0).is_ok());
        let msg = tz_migrate_order_precheck(5, 8).expect_err("offset_to≠当前口径必须报错");
        assert_eq!(
            msg, "目标偏移 8 与当前生效口径 5 不一致：请先在报表设置里保存偏移，再调迁移端点",
            "400 文案必须与 e2e 桩 / log::LogStore::tz_migrate 的 ensure! 逐字对齐"
        );
    }

    /// handler 侧接线 + 「存储故障仍 500」的静态守卫（不构造 `AppState`，故源锚定）：
    /// ① 顺序坑前置**既定义又被 handler 调用**（不是没人调的纯函数）；② 顺序坑出口 body
    /// 与存储路径同构（"Agg tz migrate failed: {msg}"）；③ 存储故障的 `map_err` 仍落
    /// `INTERNAL_SERVER_ERROR`（不得一律改 400）；④ `log::LogStore::tz_migrate` 的 `ensure!`
    /// 保留（纵深防御，且位于 earliest_day/写入之前 ⇒ 顺序坑**零写入**）。
    #[test]
    fn tz_migrate_order_precheck_wired_400_and_storage_faults_stay_500() {
        let src = include_str!("logs.rs");
        // ① 前置判定真的接进 handler（锚 handler 调用点，避开本测试自身的调用干扰）
        let wired: String = [
            "tz_migrate_order_precheck(crate::config::report_tz",
            "_offset(), offset_to)",
        ]
        .concat();
        assert!(
            src.contains(&wired),
            "tz_migrate_order_precheck 没接进 handler（只定义了个没人调的纯函数）"
        );
        // ② 顺序坑 400 出口（body 与存储路径同构）
        let order_400: String = ["&format!(\"Agg tz migrate ", "failed: {msg}\")"].concat();
        assert!(
            src.contains(&order_400),
            "顺序坑 400 出口需与存储路径同构（Agg tz migrate failed: …）"
        );
        // ③ 存储故障仍 500
        let internal: String = ["StatusCode::INTERNAL", "_SERVER_ERROR"].concat();
        assert!(
            src.contains(&internal),
            "存储故障必须仍走 INTERNAL_SERVER_ERROR（不得一律改 400）"
        );
        // ④ store 层 ensure! 保留（纵深防御；在写入之前 ⇒ 顺序坑零写入）
        let store = include_str!("../../log/mod.rs");
        assert!(
            store.contains("与当前生效口径"),
            "log::LogStore::tz_migrate 的 ensure! 被删了——纵深防御丢失"
        );
    }

    /// 运行日志导出/清空查询参数：视图归一化、all 护栏与水位不触发「有筛选」判定。
    #[test]
    fn runtime_filter_query_maps_view_and_all_guard() {
        let all_q = RuntimeLogFilterQuery {
            view: Some("all".to_string()),
            until_id: Some(50),
            ..Default::default()
        };
        assert!(!all_q.explicit_all());
        assert!(!all_q.filter().has_active_filter());
        for token in ["1", "true"] {
            let q = RuntimeLogFilterQuery {
                all: Some(token.to_string()),
                ..Default::default()
            };
            assert!(q.explicit_all());
        }
        let filtered_q = RuntimeLogFilterQuery {
            view: Some("important".to_string()),
            level: Some("error".to_string()),
            ..Default::default()
        };
        assert!(filtered_q.filter().has_active_filter());
        assert!(!filtered_q.explicit_all());
    }

    /// 列表响应声明的 `size` 必须与实际返回页大小（存储层 100 行硬上限）一致，
    /// 否则前端按更大档位切片分页会跳过行。
    #[test]
    fn query_effective_size_matches_store_page_cap() {
        let cap = crate::log::RequestLogStore::PAGE_SIZE_MAX;
        let mut query = RequestLogQuery {
            user: None,
            model: None,
            provider: None,
            channel: None,
            status: None,
            keyword: None,
            client: None,
            key_suffix: None,
            key_id: None,
            start: None,
            end: None,
            page: 1,
            size: 20,
            page_size: None,
        };
        assert_eq!(query.effective_size(), 20);
        query.size = 200;
        assert_eq!(query.effective_size(), cap);
        query.page_size = Some(50);
        assert_eq!(query.effective_size(), 50);

        let audit = AuditLogQuery {
            page: 1,
            size: 500,
            page_size: None,
        };
        assert_eq!(audit.effective_size(), cap);
        let audit_alias = AuditLogQuery {
            page: 1,
            size: 20,
            page_size: Some(100),
        };
        assert_eq!(audit_alias.effective_size(), 100);
    }
}
