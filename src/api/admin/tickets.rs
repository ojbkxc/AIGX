//! 工单 API — 用户侧提交/查看/回复/关闭，管理员侧列表/回复/关闭。
//!
//! 参照 v2board TicketController：
//! - 用户列表/详情（`?id=` 时返回详情+消息）、提交（subject/level/message）、回复、关闭。
//! - 管理员列表（分页 + status/reply_status/email 过滤）、详情、回复（可重开）、关闭。

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

use super::super::openai::AppState;
use super::common::{
    admin_id_from_session, error_response, record_audit, verify_admin, verify_user,
};

use crate::ticket::{
    triage, HideTicketError, RequestHumanError, SupportOutcome, Ticket, TicketMessageOrigin,
};

/// 消息 JSON 形状（is_me 对齐 v2board：发起人视角标记）
fn message_json(ticket: &Ticket, msg: &crate::ticket::TicketMessage) -> Value {
    json!({
        "id": msg.id,
        "ticket_id": msg.ticket_id,
        "user_id": msg.user_id,
        "message": msg.message,
        "created_at": msg.created_at,
        "is_me": msg.user_id == ticket.user_id
            && matches!(msg.origin, None | Some(TicketMessageOrigin::Customer)),
        "origin": msg.origin.map_or_else(
            || json!(if msg.user_id == ticket.user_id { "customer" } else { "unknown" }),
            |origin| json!(origin),
        ),
    })
}

/// 工单 JSON 形状（不含消息）
fn ticket_json(t: &Ticket) -> Value {
    json!({
        "id": t.id,
        "user_id": t.user_id,
        "subject": t.subject,
        "level": t.level,
        "status": t.status,
        "reply_status": t.reply_status,
        "created_at": t.created_at,
        "updated_at": t.updated_at,
        "human_requested_at": t.human_requested_at,
        "support_outcome": t.support_outcome,
        "ai_pending": t.ai_pending(),
    })
}

/// 工单 JSON + 提交人邮箱（管理员视图）：按 `user_id` 从 user_store 取 email 注入
/// `email` 字段，供「全部工单」列表/详情展示提交人具体邮箱。查不到用户时不加该键，
/// 前端回退显示 `user_id`（`tk.email || tk.user_id`）。
fn ticket_json_with_email(state: &AppState, t: &Ticket) -> Value {
    let mut value = ticket_json(t);
    if let Some(obj) = value.as_object_mut() {
        if let Some(user) = state.user_store.get_by_id(&t.user_id) {
            obj.insert("email".into(), Value::String(user.email));
        }
    }
    value
}

// ── 用户侧 ──────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct UserTicketQuery {
    #[serde(default)]
    pub id: String,
}

/// GET /api/tickets - 用户工单列表（带 id 则返回详情+消息）
pub async fn handle_user_list_tickets(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<UserTicketQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    if !q.id.is_empty() {
        let ticket = state
            .ticket_store
            .get(&q.id)
            .ok_or_else(|| error_response("工单不存在", StatusCode::NOT_FOUND))?;
        if ticket.user_id != me.id {
            return Err(error_response("工单不存在", StatusCode::NOT_FOUND));
        }
        let messages: Vec<Value> = state
            .ticket_store
            .messages(&ticket.id)
            .iter()
            .map(|m| message_json(&ticket, m))
            .collect();
        let mut data = ticket_json(&ticket);
        if let Some(obj) = data.as_object_mut() {
            obj.insert("message".into(), Value::Array(messages));
        }
        return Ok(Json(json!({ "success": true, "data": data })));
    }
    let data: Vec<Value> = state
        .ticket_store
        .list_by_user(&me.id)
        .iter()
        .map(ticket_json)
        .collect();
    Ok(Json(json!({ "success": true, "data": data })))
}

#[derive(Debug, Deserialize)]
pub struct SaveTicketRequest {
    pub subject: String,
    pub level: i32,
    pub message: String,
}

/// POST /api/tickets - 用户提交工单
pub async fn handle_user_save_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SaveTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    if body.subject.trim().is_empty() {
        return Err(error_response("工单主题不能为空", StatusCode::BAD_REQUEST));
    }
    if body.message.trim().is_empty() {
        return Err(error_response("工单内容不能为空", StatusCode::BAD_REQUEST));
    }
    if !(0..=2).contains(&body.level) {
        return Err(error_response(
            "工单优先级格式错误",
            StatusCode::BAD_REQUEST,
        ));
    }
    let ticket = state
        .ticket_store
        .create(&me.id, body.subject.trim(), body.level, body.message.trim())
        .map_err(|e| {
            error_response(
                &format!("提交工单失败: {e}"),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })?;
    let current = crate::ticket::automation::kick(&state, ticket).await;
    Ok(Json(
        json!({ "success": true, "data": ticket_json(&current) }),
    ))
}

#[derive(Debug, Deserialize)]
pub struct ReplyTicketRequest {
    pub id: String,
    pub message: String,
}

/// POST /api/tickets/reply - 用户回复工单
pub async fn handle_user_reply_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ReplyTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    if body.message.trim().is_empty() {
        return Err(error_response("回复内容不能为空", StatusCode::BAD_REQUEST));
    }
    let ticket = state
        .ticket_store
        .get(&body.id)
        .ok_or_else(|| error_response("工单不存在", StatusCode::NOT_FOUND))?;
    if ticket.user_id != me.id {
        return Err(error_response("工单不存在", StatusCode::NOT_FOUND));
    }
    let saved = state
        .ticket_store
        .reply(&body.id, &me.id, body.message.trim())
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))?;
    let current = crate::ticket::automation::kick(&state, saved).await;
    Ok(Json(
        json!({ "success": true, "data": ticket_json(&current) }),
    ))
}

#[derive(Debug, Deserialize)]
pub struct CloseTicketRequest {
    pub id: String,
}

/// POST /api/tickets/close - 用户关闭工单
pub async fn handle_user_close_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    let ticket = state
        .ticket_store
        .get(&body.id)
        .ok_or_else(|| error_response("工单不存在", StatusCode::NOT_FOUND))?;
    if ticket.user_id != me.id {
        return Err(error_response("工单不存在", StatusCode::NOT_FOUND));
    }
    state
        .ticket_store
        .close_by_customer(&body.id)
        .map(|t| Json(json!({ "success": true, "data": ticket_json(&t) })))
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))
}

pub async fn handle_request_human(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    let timestamp =
        state
            .ticket_store
            .request_human(&body.id, &me.id)
            .map_err(|err| match err {
                RequestHumanError::NotFound => error_response("工单不存在", StatusCode::NOT_FOUND),
                RequestHumanError::NotOpen => {
                    error_response("只有处理中工单可请求人工客服", StatusCode::CONFLICT)
                }
                RequestHumanError::Storage(err) => {
                    tracing::warn!(%err, "Failed to persist support handoff");
                    error_response(
                        "暂时无法请求人工客服，请重试",
                        StatusCode::INTERNAL_SERVER_ERROR,
                    )
                }
            })?;
    Ok(Json(json!({
        "success": true,
        "data": { "id": body.id, "human_requested_at": timestamp },
    })))
}

// ── 管理员侧 ────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct AdminTicketQuery {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub page: Option<usize>,
    #[serde(default)]
    pub page_size: Option<usize>,
    /// `size` 别名（前端两种写法都认；`page_size` 优先）
    #[serde(default)]
    pub size: Option<usize>,
    #[serde(default)]
    pub status: Option<i32>,
    #[serde(default)]
    pub reply_status: Option<i32>,
    #[serde(default)]
    pub email: Option<String>,
    /// 主题或提交人，忽略大小写；在分页之前过滤。
    #[serde(default)]
    pub search: Option<String>,
    pub queue: Option<triage::Queue>,
}

fn admin_ticket_page(
    mut tickets: Vec<Ticket>,
    query: &AdminTicketQuery,
    mut email_for: impl FnMut(&str) -> Option<String>,
) -> (usize, usize, usize, Vec<Ticket>) {
    if let Some(search) = query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let needle = search.to_lowercase();
        let mut submitters = HashMap::new();
        tickets.retain(|ticket| {
            ticket.subject.to_lowercase().contains(&needle)
                || *submitters.entry(ticket.user_id.clone()).or_insert_with(|| {
                    email_for(&ticket.user_id)
                        .unwrap_or_else(|| ticket.user_id.clone())
                        .to_lowercase()
                        .contains(&needle)
                })
        });
    }
    let total = tickets.len();
    let page = query.page.unwrap_or(1).max(1);
    let size = query.page_size.or(query.size).unwrap_or(10).clamp(1, 100);
    let start = (page - 1).saturating_mul(size);
    let items = tickets.into_iter().skip(start).take(size).collect();
    (total, page, size, items)
}

/// GET /api/admin/tickets - 管理员工单列表/详情
pub async fn handle_admin_list_tickets(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AdminTicketQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if !q.id.is_empty() {
        let ticket = state
            .ticket_store
            .get(&q.id)
            .ok_or_else(|| error_response("工单不存在", StatusCode::NOT_FOUND))?;
        let thread = state.ticket_store.messages(&ticket.id);
        let support_triage = (!ticket.ai_pending()
            && (ticket.support_outcome == Some(SupportOutcome::HumanRequired)
                || ticket.human_requested_at.is_some()))
        .then(|| triage::SupportTriage::HumanRequired {
            reason: triage::human_reason(&ticket, &thread),
        });
        let messages: Vec<Value> = thread.iter().map(|m| message_json(&ticket, m)).collect();
        let mut data = ticket_json(&ticket);
        if let Some(obj) = data.as_object_mut() {
            obj.insert("message".into(), Value::Array(messages));
            if let Some(job) = &ticket.automation {
                obj.insert(
                    "ai_review".into(),
                    json!({
                        "turns": job.turns,
                        "attempts": job.attempts,
                        "reason": job.reason,
                        "answered_at": job.answered_at,
                        "topics": job.topics,
                    }),
                );
            }
            if let Some(support_triage) = support_triage {
                obj.insert("support_triage".into(), json!(support_triage));
            }
        }
        return Ok(Json(json!({ "success": true, "data": data })));
    }
    let mut all: Vec<Ticket> = state.ticket_store.list_all();
    if let Some(queue) = q.queue {
        all.retain(|ticket| queue.matches(ticket));
    }
    if let Some(s) = q.status {
        all.retain(|t| t.status == s);
    }
    if let Some(r) = q.reply_status {
        all.retain(|t| t.reply_status == r);
    }
    if let Some(email) = q.email.as_deref() {
        let email = email.trim();
        if !email.is_empty() {
            if let Some(u) = state.user_store.get_by_email(email) {
                all.retain(|t| t.user_id == u.id);
            } else {
                all.clear();
            }
        }
    }
    let (total, page, page_size, tickets) = admin_ticket_page(all, &q, |id| {
        state.user_store.get_by_id(id).map(|user| user.email)
    });
    let data: Vec<Value> = tickets
        .iter()
        .map(|ticket| ticket_json_with_email(&state, ticket))
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": data,
        "items": data,
        "total": total,
        "page": page,
        "page_size": page_size,
    })))
}

/// GET /api/admin/tickets/triage-summary — open queue counters only.
pub async fn handle_ticket_triage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let mut summary = json!(state.ticket_store.triage_summary());
    let settings = state.agent_state.as_ref().map(|agent| agent.config());
    summary["automation"] = json!(match settings {
        Some(config) if !config.enabled || !config.ticket_auto_reply => "disabled",
        Some(config) if crate::agent::llm::effective_model(&state, &config).is_ok() => "configured",
        _ => "missing_model",
    });
    Ok(Json(json!({ "success": true, "data": summary })))
}

/// POST /api/admin/tickets/reply - 管理员回复（可重开已关闭工单）
///
/// 权限走 `verify_admin`（不是 `verify_user` + `is_admin()`）：后者虽然也挡住
/// 非管理员，但**绕过首登强制改密门禁**——`must_change_password` 的管理员
/// 能在这里提交任意回复，而同一管理面的其他接口一律 403
/// `PASSWORD_CHANGE_REQUIRED`。判定口径与本文件其余管理端点保持一致。
pub async fn handle_admin_reply_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ReplyTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 消息行里的 `user_id` 是用户 UUID（`append_message` 直接落库），不能拿
    // 会话邮箱充数——否则前端按 id 关联用户时认不出这条管理员回复。
    let email = crate::api::admin::common::admin_id_from_session(&state, &headers).await;
    let admin_id = state
        .user_store
        .get_by_email(&email)
        .map(|u| u.id)
        .ok_or_else(|| error_response("Admin not found", StatusCode::UNAUTHORIZED))?;
    if body.message.trim().is_empty() {
        return Err(error_response("回复内容不能为空", StatusCode::BAD_REQUEST));
    }
    state
        .ticket_store
        .reply_by_admin(&body.id, &admin_id, body.message.trim())
        .map(|t| Json(json!({ "success": true, "data": ticket_json(&t) })))
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))
}

/// Existing approval-gated operator-tool path; it is not a human reply.
pub(crate) async fn handle_operator_tool_reply_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ReplyTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let email = admin_id_from_session(&state, &headers).await;
    let admin_id = state
        .user_store
        .get_by_email(&email)
        .map(|u| u.id)
        .ok_or_else(|| error_response("Admin not found", StatusCode::UNAUTHORIZED))?;
    if body.message.trim().is_empty() {
        return Err(error_response("回复内容不能为空", StatusCode::BAD_REQUEST));
    }
    state
        .ticket_store
        .reply_by_operator_tool(&body.id, &admin_id, body.message.trim())
        .map(|t| Json(json!({ "success": true, "data": ticket_json(&t) })))
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))
}

pub(crate) async fn handle_operator_tool_close_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    state
        .ticket_store
        .close_by_operator_tool(&body.id)
        .map(|t| Json(json!({ "success": true, "data": ticket_json(&t) })))
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))
}

/// POST /api/admin/tickets/close - 管理员关闭工单
pub async fn handle_admin_close_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    state
        .ticket_store
        .close(&body.id)
        .map(|t| Json(json!({ "success": true, "data": ticket_json(&t) })))
        .map_err(|e| error_response(&e.to_string(), StatusCode::BAD_REQUEST))
}

fn hide_ticket(
    state: &AppState,
    id: &str,
    owner: Option<&str>,
    actor: &str,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let changed = state
        .ticket_store
        .hide_closed(id, owner)
        .map_err(|err| match err {
            HideTicketError::NotFound => error_response("工单不存在", StatusCode::NOT_FOUND),
            HideTicketError::NotClosed => {
                error_response("只能删除已关闭的工单", StatusCode::CONFLICT)
            }
            HideTicketError::Storage(err) => {
                tracing::warn!(%err, "Failed to persist archived ticket");
                error_response(
                    "暂时无法删除工单，请重试",
                    StatusCode::INTERNAL_SERVER_ERROR,
                )
            }
        })?;
    if changed {
        record_audit(
            state,
            actor,
            "ticket.archive",
            id,
            None,
            Some(json!({ "scope": if owner.is_some() { "owner" } else { "admin" } })),
        );
    }
    Ok(Json(
        json!({ "success": true, "data": { "changed": changed } }),
    ))
}

pub async fn handle_user_archive_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    hide_ticket(&state, &body.id, Some(&me.id), &me.id)
}

pub async fn handle_admin_archive_ticket(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloseTicketRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    verify_admin(&state, &headers).await?;
    let actor = admin_id_from_session(&state, &headers).await;
    hide_ticket(&state, &body.id, None, &actor)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ticket(id: &str, subject: &str, user_id: &str) -> Ticket {
        Ticket {
            id: id.into(),
            subject: subject.into(),
            user_id: user_id.into(),
            level: 1,
            status: 0,
            reply_status: 0,
            created_at: 1,
            updated_at: 1,
            hidden_by_owner: false,
            hidden_by_admin: false,
            human_requested_at: None,
            support_outcome: None,
            automation: None,
            closed_by_customer_after_ai: false,
            initial_messages: Vec::new(),
        }
    }

    #[test]
    fn admin_ticket_search_filters_before_pagination_and_counts_all_matches() {
        let tickets = vec![
            ticket("a", "First page", "other"),
            ticket("b", "Second page", "first-match"),
            ticket("c", "退款 ÉCHO", "other"),
            ticket("d", "Last page", "first-match"),
        ];
        let mut query: AdminTicketQuery =
            serde_json::from_value(json!({"search": "  échO ", "page_size": 1})).unwrap();
        let mut matched_user_lookups = 0;
        let (total, _, _, items) = admin_ticket_page(tickets.clone(), &query, |id| {
            if id == "first-match" {
                matched_user_lookups += 1;
                Some("ÉCHO@example.com".into())
            } else {
                None
            }
        });
        assert_eq!(total, 3);
        assert_eq!(items[0].id, "b");
        assert_eq!(matched_user_lookups, 1);

        query.page = Some(2);
        let (total, page, size, items) = admin_ticket_page(tickets, &query, |id| {
            (id == "first-match").then(|| "ÉCHO@example.com".into())
        });
        assert_eq!((total, page, size), (3, 2, 1));
        assert_eq!(items[0].id, "c");
    }

    #[test]
    fn admin_ticket_search_can_match_submitter_id_when_email_is_missing() {
        let tickets = vec![ticket("a", "退款", "legacy-USER")];
        let query: AdminTicketQuery =
            serde_json::from_value(json!({"search": "user", "page": 1})).unwrap();
        let (total, _, _, items) = admin_ticket_page(tickets, &query, |_| None);
        assert_eq!(total, 1);
        assert_eq!(items[0].id, "a");
    }

    /// 前端 `adminListTickets` 实际发出的查询串必须能经 axum `Query` 解析：
    /// 数字 0 状态、中文/空格/`+`/`&`/`#` 搜索词、snake_case queue 枚举。
    #[test]
    fn admin_ticket_query_uri_decodes_frontend_filters() {
        let uri: axum::http::Uri = "/api/admin/tickets?page=2&page_size=50&status=0&reply_status=1&search=%E9%80%80%E6%AC%BE+%2B+%E7%A9%BA%E6%A0%BC%26%E5%80%BC%231%2Fx&queue=confirmation"
            .parse()
            .unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<AdminTicketQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.id, "");
        assert_eq!(query.page, Some(2));
        assert_eq!(query.page_size, Some(50));
        assert_eq!(query.status, Some(0));
        assert_eq!(query.reply_status, Some(1));
        assert_eq!(query.search.as_deref(), Some("退款 + 空格&值#1/x"));
        assert!(matches!(query.queue, Some(triage::Queue::Confirmation)));

        // 空查询串（无过滤）仍应解析为全默认：缺省 queue = None，分页字段缺省。
        let bare: axum::http::Uri = "/api/admin/tickets".parse().unwrap();
        let axum::extract::Query(query) =
            axum::extract::Query::<AdminTicketQuery>::try_from_uri(&bare).unwrap();
        assert_eq!(query.page, None);
        assert_eq!(query.page_size, None);
        assert_eq!(query.status, None);
        assert_eq!(query.reply_status, None);
        assert!(query.queue.is_none());

        // 每个前端队列值都必须能反序列化（写错即 400）。
        for (raw, expected) in [
            ("manual", triage::Queue::Manual),
            ("requested", triage::Queue::Requested),
            ("processing", triage::Queue::Processing),
            ("confirmation", triage::Queue::Confirmation),
        ] {
            let uri: axum::http::Uri = format!("/api/admin/tickets?queue={raw}").parse().unwrap();
            let axum::extract::Query(query) =
                axum::extract::Query::<AdminTicketQuery>::try_from_uri(&uri).unwrap();
            assert_eq!(
                format!("{:?}", query.queue),
                format!("{:?}", Some(expected))
            );
        }
    }

    /// 后端 `size.clamp(1, 100)` 是前端档位表不得超过 100 的契约来源。
    #[test]
    fn admin_ticket_page_size_is_capped_at_100() {
        let query: AdminTicketQuery = serde_json::from_value(json!({"page_size": 200})).unwrap();
        let (total, page, size, items) = admin_ticket_page(Vec::new(), &query, |_| None);
        assert_eq!((total, page, size), (0, 1, 100));
        assert!(items.is_empty());

        let alias: AdminTicketQuery = serde_json::from_value(json!({"size": 30})).unwrap();
        let (_, _, size, _) = admin_ticket_page(Vec::new(), &alias, |_| None);
        assert_eq!(size, 30);
    }
}
