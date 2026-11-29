//! AI 助手历史会话（对照 Agent2API 3.6.1 `api/assistant.rs` 的 sessions 段）。
//!
//! 路径与 A2A 一致（五条，A2A 另有 fork/title 两条，见模块尾差异表）：
//! - `GET    /api/assistant/sessions`      → `{sessions: [摘要]}`（不含 messages，
//!   按 updatedAt 倒序 —— 侧栏只用到标题与时间，拉几十条会话的消息体是浪费）
//! - `GET    /api/assistant/sessions/:id`  → `{session: 摘要+messages}`
//! - `POST   /api/assistant/sessions`      → 新建/覆盖同 id 会话（id 前端生成，
//!   同时承担「新建」与「保存」；每轮回答结束后都调它）
//! - `DELETE /api/assistant/sessions/:id`  → `{removed: true}`（不存在 404）
//! - `DELETE /api/assistant/sessions`     → `{removed: n}`（清空全部）
//!
//! 存储零新表：复用既有 FileStore KV（与 `assistant_config` 同一存储句柄），
//! 键 `assistantSession:{user_id}:{id}` —— **按用户隔离**。A2A 是单用户桌面
//! 应用、会话全局一份；AIGX 是多用户网关，助手页普通用户也能用（
//! `/api/assistant/chat` 是 verify_user），若照搬全局键位，任何登录用户都能
//! 读走别人的完整对话正文。键位里带 user_id 是「A2A 形状 + AIGX 多用户事实」
//! 的映射：响应形状不变，只是范围收窄到本人（与 `chat_session` 的隔离纪律
//! 同源）。该前缀会被云同步（`is_synced_key` 只排除日志/本机键）—— 与 A2A
//! 全库同步语义等价，个人历史随账号数据迁移。
//!
//! 有界（对齐 A2A 的护栏）：
//! - id 非空且 ≤128 字符；
//! - messages 必须是数组，序列化后 ≤8MB（A2A MAX_MESSAGES_CHARS）；
//! - title 截断到 120 字符。
//!
//! 权限：全部 `verify_user`（读、写、删都是本人数据；与 /api/assistant/chat
//! 同级）。A2A 挂 protected（=会话鉴权），AIGX 的会话鉴权就是 verify_user。

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Json;
use serde_json::{json, Value};

use super::super::openai::AppState;
use super::common::{error_response, verify_user};
use crate::storage::FileStore;
use crate::user::User;

/// KV 键前缀（与 assistantConfig 同库；user_id 进键 = 归属校验的物理边界）。
const SESSION_PREFIX: &str = "assistantSession:";
/// 会话 id 上限（A2A MAX_ID_CHARS 同值）。
const MAX_ID_CHARS: usize = 128;
/// 标题上限（A2A MAX_TITLE_CHARS 同值，保存时截断）。
const MAX_TITLE_CHARS: usize = 120;
/// messages 序列化后上限（A2A MAX_MESSAGES_CHARS 同值 = 8MB）。
const MAX_MESSAGES_CHARS: usize = 8 * 1024 * 1024;
/// 列表单次返回的会话数上限（防键位堆积把列表响应撑爆；超出部分按最近
/// 更新优先保留，A2A 无此护栏，AIGX 管理面通用口径加一道）。
const MAX_SESSIONS: usize = 500;

fn store(state: &AppState) -> &FileStore {
    &state.scheduled_task_store
}

/// 每条会话的完整存储记录（存 messages；列表时摘掉）。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, Default)]
struct SessionRecord {
    id: String,
    title: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    title_generated: bool,
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    messages: Value,
}

impl SessionRecord {
    /// 摘要形态（不带 messages；字段名与 A2A `summary()` 逐字对齐）。
    fn summary_json(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "model": self.model,
            "reasoning": self.reasoning,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "titleGenerated": self.title_generated,
        })
    }

    /// 详情形态（摘要 + messages）。
    fn detail_json(&self) -> Value {
        let mut value = self.summary_json();
        value
            .as_object_mut()
            .expect("summary_json 产出对象")
            .insert("messages".to_string(), self.messages.clone());
        value
    }
}

/// 一个用户的全部会话（按 updatedAt 倒序）。
fn sessions_of(store: &FileStore, user_id: &str) -> Vec<SessionRecord> {
    let prefix = format!("{SESSION_PREFIX}{user_id}:");
    let Ok(keys) = store.list(&prefix) else {
        return Vec::new();
    };
    let mut sessions: Vec<SessionRecord> = keys
        .into_iter()
        .filter_map(|key| store.get::<SessionRecord>(&key).ok().flatten())
        .collect();
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    sessions
}

fn session_key(user_id: &str, id: &str) -> String {
    format!("{SESSION_PREFIX}{user_id}:{id}")
}

/// 把用户输入截断到字符上限（A2A `truncate` 同口径：按字符不按字节）。
fn truncate_chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// 读取一条会话。
fn get_session(store: &FileStore, user_id: &str, id: &str) -> Option<SessionRecord> {
    store
        .get::<SessionRecord>(&session_key(user_id, id))
        .ok()
        .flatten()
}

/// 保存一条会话（upsert 语义）。
fn put_session(store: &FileStore, user_id: &str, record: &SessionRecord) -> Result<(), String> {
    store
        .put(&session_key(user_id, &record.id), record)
        .map_err(|error| format!("会话写入失败：{error}"))
}

/// GET /api/assistant/sessions —— 我的会话列表（摘要，updatedAt 倒序）。
pub async fn handle_list_assistant_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    let sessions = sessions_of(store(&state), &user.id);
    // 超上限只保最近的（倒序后截断）；截断不静默 ——响应里带 truncated 标注
    let truncated = sessions.len() > MAX_SESSIONS;
    let sessions: Vec<Value> = sessions
        .into_iter()
        .take(MAX_SESSIONS)
        .map(|record| record.summary_json())
        .collect();
    Ok(Json(json!({
        "success": true,
        "data": { "sessions": sessions, "truncated": truncated },
    })))
}

/// GET /api/assistant/sessions/:id —— 单条（含 messages）。
pub async fn handle_get_assistant_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    match get_session(store(&state), &user.id, id.trim()) {
        Some(record) => Ok(Json(json!({
            "success": true,
            "data": { "session": record.detail_json() },
        }))),
        None => Err(error_response("会话不存在", StatusCode::NOT_FOUND)),
    }
}

/// POST /api/assistant/sessions —— 新建/覆盖同 id 会话。
///
/// body：`{id, title?, messages, model?, reasoning?}`。id 由前端生成，所以这条
/// 接口同时承担「新建」与「保存」。`titleGenerated` 的语义与 A2A 同：已生成
/// 标题的会话，本次传入的 title 不覆盖它（自动标题一旦生成就不被回存冲掉）；
/// 其余字段整份替换。
pub async fn handle_save_assistant_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::body::Bytes(body): axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    let payload: Value = serde_json::from_slice(&body).map_err(|error| {
        error_response(
            &format!("请求体不是合法 JSON：{error}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    let object = payload
        .as_object()
        .ok_or_else(|| error_response("请求体必须是 JSON 对象", StatusCode::BAD_REQUEST))?;
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    if id.is_empty() || id.chars().count() > MAX_ID_CHARS {
        return Err(error_response(
            &format!("会话 id 必须是非空且不超过 {MAX_ID_CHARS} 字符"),
            StatusCode::BAD_REQUEST,
        ));
    }
    let messages = object.get("messages").cloned().unwrap_or_else(|| json!([]));
    if !messages.is_array() {
        return Err(error_response(
            "messages 必须是数组",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 大小护栏在序列化之后判（数组可能因嵌套结构膨胀）
    let encoded = serde_json::to_vec(&messages).map_err(|error| {
        error_response(
            &format!("messages 序列化失败：{error}"),
            StatusCode::BAD_REQUEST,
        )
    })?;
    if encoded.len() > MAX_MESSAGES_CHARS {
        return Err(error_response(
            "这条会话的消息量过大，请开一条新会话",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
    let title = truncate_chars(
        object.get("title").and_then(Value::as_str).unwrap_or(""),
        MAX_TITLE_CHARS,
    );
    let model = object
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let reasoning = object
        .get("reasoning")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let now = chrono::Utc::now().timestamp_millis();
    let previous = get_session(store(&state), &user.id, &id);
    let record = SessionRecord {
        id: id.clone(),
        // 已生成标题的会话保留旧标题（A2A save 的 CASE WHEN 同语义）
        title: match previous.as_ref() {
            Some(old) if old.title_generated => old.title.clone(),
            _ => title,
        },
        model,
        reasoning,
        title_generated: previous.as_ref().is_some_and(|old| old.title_generated),
        created_at: previous.as_ref().map_or(now, |old| old.created_at),
        updated_at: now,
        messages,
    };
    put_session(store(&state), &user.id, &record)
        .map_err(|message| error_response(&message, StatusCode::INTERNAL_SERVER_ERROR))?;
    Ok(Json(json!({
        "success": true,
        "data": { "session": record.summary_json() },
    })))
}

/// DELETE /api/assistant/sessions/:id —— 删一条。
pub async fn handle_delete_assistant_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    let key = session_key(&user.id, id.trim());
    if get_session(store(&state), &user.id, id.trim()).is_none() {
        return Err(error_response("会话不存在", StatusCode::NOT_FOUND));
    }
    store(&state).delete(&key).map_err(|error| {
        error_response(
            &format!("删除会话失败：{error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    Ok(Json(
        json!({ "success": true, "data": { "removed": true } }),
    ))
}

/// DELETE /api/assistant/sessions —— 清空我的全部会话（批量删走一条请求，
/// 免得前端发几十条单删）。
pub async fn handle_clear_assistant_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let user: User = verify_user(&state, &headers).await?;
    let sessions = sessions_of(store(&state), &user.id);
    let mut removed = 0usize;
    for record in &sessions {
        if store(&state)
            .delete(&session_key(&user.id, &record.id))
            .is_ok()
        {
            removed += 1;
        }
    }
    Ok(Json(
        json!({ "success": true, "data": { "removed": removed } }),
    ))
}

/// assistant 图片（generations/edits/files）：**本批不做**。理由见交付报告：
/// AIGX 有生图数据面（/v1/images/generations + 渠道 failover），但助手图片
/// 的契约是「附件不入上下文」——需要按会话归属的图片字节存储（A2A 是
/// assistant_images 表 + 512MB 配额 + 随会话删除级联）、files/:id 下载端点、
/// 以及 confirm 额度确认模式（A2A 的 PermissionMode）。没有这三件，做成
/// 「透传 + 不落盘」会让前端拿到过期即失效的 url —— 半个功能比没有更糟。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_truncation_is_char_based() {
        // 按字符不按字节：中文不会在多字节中间被砍
        let long = "会".repeat(200);
        let cut = truncate_chars(&long, MAX_TITLE_CHARS);
        assert_eq!(cut.chars().count(), MAX_TITLE_CHARS);
    }
}
