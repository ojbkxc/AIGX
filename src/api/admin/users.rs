//! 用户管理 API（P0-W1 自 `admin.rs` 迁移）
//!
//! 提供用户列表、创建、更新、删除功能。
//!
//! ## 路径说明
//!
//! - 模块声明外使用 `crate::user::X` 访问 user crate，避免 `super::` 陷阱
//! - `mask_user` 贴合返回格式，仅隐藏敏感字段（不暴露 password/md5）

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

use super::super::openai::AppState;
use super::common::{
    default_page, default_size, error_response, record_audit, verify_admin, verify_user,
};

use crate::user::{Role, User};

/// 是否为内置管理员（email 写死 admin@gmail.com，用户要求不可更改/删除/禁用）
fn is_default_admin(u: &User) -> bool {
    u.email == crate::user::DEFAULT_ADMIN_EMAIL
}

/// 取目标用户当前 username（用于更新时判「改没改名」，同名跳过唯一性预检）
fn user_before_ref(state: &AppState, id: &str) -> Option<String> {
    state.user_store.get_by_id(id).map(|u| u.username)
}

/// 创建用户请求
#[derive(Debug, Deserialize)]
pub struct CreateUserRequest {
    pub email: String,
    pub password: String,
    pub username: Option<String>,
    #[serde(default = "default_user_role")]
    pub role: String,
    #[serde(default)]
    pub quota: i64,
    #[serde(default = "default_user_group")]
    pub group: String,
    /// 管理员备注（可空）
    #[serde(default)]
    pub remark: String,
}

fn default_user_role() -> String {
    "user".to_string()
}

fn default_user_group() -> String {
    "default".to_string()
}

/// 更新用户请求
#[derive(Debug, Deserialize)]
pub struct UpdateUserRequest {
    pub email: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub role: Option<String>,
    pub quota: Option<i64>,
    pub status: Option<String>,
    pub group: Option<String>,
    /// 管理员备注
    pub remark: Option<String>,
}

/// 构造用户 JSON 响应（mask 敏感字段）
pub fn mask_user(u: &User) -> Value {
    serde_json::json!({
        "id": u.id,
        "email": u.email,
        "username": u.username,
        "role": match u.role { Role::Admin => "admin", Role::User => "user" },
        "quota": u.quota,
        "used_quota": u.used_quota,
        "remaining": u.remaining(),
        "status": u.status,
        "group": u.group,
        // 2FA 状态（不含 secret 本体）：前端 Profile 页据此显示 TOTP 开关
        "totp_enabled": u.totp_enabled,
        // 邀请返利体系（对齐 new-api Aff* 字段）
        "aff_code": u.aff_code,
        "aff_count": u.aff_count,
        "aff_quota": u.aff_quota,
        "aff_history_quota": u.aff_history_quota,
        "remark": u.remark,
        // OAuth 绑定状态（仅布尔位，不回传上游身份 id —— 那是可跨站关联的
        // 稳定标识，普通查询接口不应泄露）：前端个人中心据此显示已绑/未绑。
        "oauth_github": !u.oauth_github.is_empty(),
        "oauth_google": !u.oauth_google.is_empty(),
        "oauth_linuxdo": !u.oauth_linuxdo.is_empty(),
        // 是否已设置真实密码：OAuth 建号（随机密码）为 false。前端解绑保护、
        // 「设置密码」引导都依赖它。
        "password_set": u.password_set,
        "created_at": u.created_at,
    })
}

/// 从当前会话获取管理员 ID（用于审计日志）
async fn admin_id_from_session_local(state: &AppState, headers: &HeaderMap) -> String {
    if let Some(token) = super::common::extract_session_token(headers) {
        let config = state.config_manager.get().await;
        let session_ttl = config.admin.session_ttl_hours.max(1);
        let session_store =
            super::super::auth::SessionStore::new(&config.admin.session_secret, session_ttl);
        if let Some(sess) = session_store.validate_session(&token) {
            return sess.email;
        }
    }
    "unknown".to_string()
}

/// 列出所有用户
/// 用户列表查询参数（分页）
#[derive(Debug, Deserialize)]
pub struct ListUsersQuery {
    #[serde(default = "default_page")]
    pub page: usize,
    #[serde(default = "default_size")]
    pub size: usize,
    /// `page_size` 别名（前端两种写法都认；`size` 优先）
    #[serde(default)]
    pub page_size: Option<usize>,
    /// 关键字搜索（邮箱/昵称/备注，对齐 new-api 用户列表搜索）
    #[serde(default)]
    pub keyword: String,
    /// Exact target from admin global search; never a credential or an email.
    pub user_id: Option<String>,
    #[serde(default)]
    pub identity_only: bool,
    pub group: Option<String>,
    pub status: Option<String>,
    /// 角色筛选（admin / user；空串与 all 视为不筛选）
    pub role: Option<String>,
    pub min_remaining: Option<i64>,
    pub max_remaining: Option<i64>,
    pub registered_since: Option<i64>,
    pub registered_before: Option<i64>,
    pub active_since: Option<i64>,
    pub inactive_before: Option<i64>,
    pub subscribed: Option<bool>,
    pub expires_by: Option<i64>,
    #[serde(default)]
    pub selection_only: bool,
}

/// 查询串里的筛选字面值归一：去空白；空串与（可选的）`all` 哨兵视作未筛选。
fn filter_value(value: Option<&str>, ignore_all: bool) -> Option<&str> {
    let value = value?.trim();
    if value.is_empty() || (ignore_all && value.eq_ignore_ascii_case("all")) {
        None
    } else {
        Some(value)
    }
}

fn role_key(role: Role) -> &'static str {
    match role {
        Role::Admin => "admin",
        Role::User => "user",
    }
}

/// 单个用户对所有筛选条件的匹配与排序档位（None = 不匹配）。
///
/// 排序元组为 `(rank, Reverse(created_at), id)`：精确身份命中优先，其次按
/// 注册时间倒序与 ID 稳定排序。筛选只读取调用方预取的集合/映射，不拿锁。
fn rank_user(
    q: &ListUsersQuery,
    keyword: &str,
    user_id: Option<&str>,
    active: Option<&HashSet<String>>,
    usage: Option<&HashMap<String, i64>>,
    u: &User,
) -> Option<u8> {
    let group = filter_value(q.group.as_deref(), false);
    let status = filter_value(q.status.as_deref(), true);
    let role = filter_value(q.role.as_deref(), true);
    if (q.selection_only && (u.is_admin() || is_default_admin(u)))
        || user_id.is_some_and(|id| u.id != id)
        || group.is_some_and(|group| group != u.group)
        || status.is_some_and(|status| status != u.status)
        || role.is_some_and(|role| !role.eq_ignore_ascii_case(role_key(u.role)))
        || q.min_remaining.is_some_and(|min| u.remaining() < min)
        || q.max_remaining.is_some_and(|max| u.remaining() > max)
        || q.registered_since.is_some_and(|t| u.created_at < t)
        || q.registered_before.is_some_and(|t| u.created_at >= t)
        || active.is_some_and(|ids| ids.contains(&u.id) != q.subscribed.unwrap_or(true))
    {
        return None;
    }
    let last = usage.and_then(|map| map.get(&u.id)).copied();
    if q.active_since.is_some_and(|t| last.is_none_or(|at| at < t))
        || q.inactive_before
            .is_some_and(|t| last.is_some_and(|at| at >= t) || u.created_at >= t)
    {
        return None;
    }
    if keyword.is_empty() || user_id.is_some() {
        return Some(0);
    }
    let email = u.email.to_lowercase();
    let username = u.username.to_lowercase();
    if q.identity_only && email == keyword {
        return Some(0);
    }
    if q.identity_only && username == keyword {
        return Some(1);
    }
    (email.contains(keyword)
        || username.contains(keyword)
        || (!q.identity_only && u.remark.to_lowercase().contains(keyword)))
    .then_some(2)
}

pub async fn handle_list_users(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListUsersQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let keyword = q.keyword.trim().to_lowercase();
    let user_id = q.user_id.as_deref().filter(|id| !id.is_empty());
    let now = chrono::Utc::now().timestamp();
    let active = (q.subscribed.is_some() || q.expires_by.is_some())
        .then(|| state.subscription_store.active_user_ids(now, q.expires_by));
    let usage = (q.active_since.is_some() || q.inactive_before.is_some())
        .then(|| state.api_key_store.last_usage_by_user());
    let rank = |u: &User| -> Option<u8> {
        rank_user(&q, &keyword, user_id, active.as_ref(), usage.as_ref(), u)
    };
    if q.selection_only {
        let (ids, total) = state
            .user_store
            .project_page(0, usize::MAX, rank, |u| u.id.clone());
        return Ok(Json(json!({"success": true, "data": ids, "total": total})));
    }
    let page = q.page.max(1);
    let size = q.page_size.unwrap_or(q.size).clamp(1, 500);
    let start_idx = page.saturating_sub(1).saturating_mul(size);
    let (data, total) = state
        .user_store
        .project_page(start_idx, size, rank, mask_user);
    Ok(Json(serde_json::json!({
        "success": true,
        "data": data,
        "total": total,
        "page": page,
        "size": size,
    })))
}

/// 创建新用户
pub async fn handle_create_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateUserRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 获取管理员 ID 用于审计
    let admin_id = admin_id_from_session_local(&state, &headers).await;
    let role = match body.role.as_str() {
        "admin" => Role::Admin,
        _ => Role::User,
    };
    let result = if let Some(username) = &body.username {
        if !username.trim().is_empty() {
            // 检查 username 是否已被使用
            if state.user_store.get_by_username(username.trim()).is_some() {
                return Err(error_response("用户名已存在", StatusCode::CONFLICT));
            }
            state.user_store.create_with_username(
                body.email.trim(),
                username.trim(),
                &body.password,
                role,
                body.quota,
            )
        } else {
            state
                .user_store
                .create(body.email.trim(), &body.password, role, body.quota)
        }
    } else {
        state
            .user_store
            .create(body.email.trim(), &body.password, role, body.quota)
    };
    match result {
        Ok(u) => {
            // 应用请求指定的 group / remark（非默认值才更新）
            let needs_group = !body.group.is_empty() && body.group != "default";
            let needs_remark = !body.remark.is_empty();
            let final_user = if needs_group || needs_remark {
                match state.user_store.update(&u.id, |x| {
                    if needs_group {
                        x.group = body.group.clone();
                    }
                    if needs_remark {
                        x.remark = body.remark.clone();
                    }
                }) {
                    Ok(updated) => updated,
                    Err(_) => u,
                }
            } else {
                u
            };
            // 记录审计日志
            record_audit(
                &state,
                &admin_id,
                "create_user",
                &format!("id={}", final_user.id),
                None,
                Some(mask_user(&final_user)),
            );
            Ok(Json(
                serde_json::json!({ "success": true, "data": mask_user(&final_user) }),
            ))
        }
        Err(e) => Err(error_response(
            &format!("Failed to create user: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// 更新用户信息
pub async fn handle_update_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<UpdateUserRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    if body.quota.is_some() {
        return Err(error_response(
            "请通过独立的配额调整操作修改余额",
            StatusCode::BAD_REQUEST,
        ));
    }
    // 获取管理员 ID 用于审计
    let admin_id = admin_id_from_session_local(&state, &headers).await;
    // 获取用户快照用于记录审计 before
    let user_before = match state.user_store.get_by_id(&id) {
        Some(u) => Some(mask_user(&u)),
        None => return Err(error_response("User not found", StatusCode::NOT_FOUND)),
    };
    // 内置管理员：email 锁死（用户明确要求邮箱不可更改；username/role 不锁）
    if state
        .user_store
        .get_by_id(&id)
        .is_some_and(|raw| is_default_admin(&raw))
        && body.email.as_deref().is_some_and(|e| !e.is_empty())
    {
        return Err(error_response(
            "内置管理员 admin@gmail.com 的邮箱不可更改",
            StatusCode::FORBIDDEN,
        ));
    }
    // 用户名唯一性预检（与创建路径语义一致；UserStore::update 自身不校验重名）
    if let Some(n) = body.username.as_deref() {
        let n = n.trim();
        if !n.is_empty()
            && Some(n) != user_before_ref(&state, &id).as_deref()
            && state.user_store.get_by_username(n).is_some()
        {
            return Err(error_response("用户名已存在", StatusCode::CONFLICT));
        }
    }
    match state.user_store.update(&id, |u| {
        if let Some(e) = &body.email {
            if !e.is_empty() {
                u.email = e.clone();
            }
        }
        if let Some(n) = &body.username {
            u.username = n.clone();
        }
        if let Some(p) = &body.password {
            if !p.is_empty() {
                u.password = crate::user::hash_password(p);
            }
        }
        if let Some(r) = &body.role {
            u.role = match r.as_str() {
                "admin" => Role::Admin,
                _ => Role::User,
            };
        }
        if let Some(s) = &body.status {
            u.status = s.clone();
        }
        if let Some(g) = &body.group {
            if !g.is_empty() {
                u.group = g.clone();
            }
        }
        if let Some(r) = &body.remark {
            u.remark = r.clone();
        }
    }) {
        Ok(u) => {
            // 记录审计日志
            record_audit(
                &state,
                &admin_id,
                "update_user",
                &format!("id={}", u.id),
                user_before,
                Some(mask_user(&u)),
            );
            Ok(Json(
                serde_json::json!({ "success": true, "data": mask_user(&u) }),
            ))
        }
        Err(e) => Err(error_response(
            &format!("Failed to update user: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

#[derive(Debug, Deserialize)]
pub struct QuotaAdjustmentRequest {
    delta: i64,
    reason: Option<String>,
    operation_id: String,
}

/// Balance adjustment is deliberately separate from profile editing.
pub async fn handle_adjust_user_quota(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<QuotaAdjustmentRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    use crate::user::QuotaAdjustmentError;
    verify_admin(&state, &headers).await?;
    let actor = super::common::verify_user(&state, &headers).await?.id;
    let reason = body.reason.as_deref().unwrap_or_default().trim();
    if reason.len() > 1024
        || (body.delta < 0 && reason.is_empty())
        || body.operation_id.is_empty()
        || body.operation_id.len() > 128
        || !body
            .operation_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        || body.delta == 0
        || body.delta.unsigned_abs() > 9_007_199_254_740_991
    {
        return Err(error_response(
            "额度、原因或操作编号无效",
            StatusCode::BAD_REQUEST,
        ));
    }
    let users = state.user_store.clone();
    let user_id = id.clone();
    let reason = reason.to_owned();
    let actor_for_write = actor.clone();
    let operation_id = body.operation_id.clone();
    let delta = body.delta;
    let result = tokio::task::spawn_blocking(move || {
        users.adjust_quota(&user_id, &operation_id, delta, &reason, &actor_for_write)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "Quota adjustment task failed");
        error_response(
            "无法确认额度调整状态，请用原操作编号重试",
            StatusCode::INTERNAL_SERVER_ERROR,
        )
    })?;
    let (receipt, created) = result.map_err(|error| match error {
        QuotaAdjustmentError::MissingUser => error_response("用户不存在", StatusCode::NOT_FOUND),
        QuotaAdjustmentError::Conflict => {
            error_response("操作编号已用于另一笔调整", StatusCode::CONFLICT)
        }
        QuotaAdjustmentError::InvalidBalance => {
            error_response("可用额度不足或超出额度范围", StatusCode::BAD_REQUEST)
        }
        QuotaAdjustmentError::Storage(error) => {
            tracing::error!(user_id = %id, %error, "Quota adjustment could not be persisted");
            error_response(
                "无法确认额度调整状态，请用原操作编号重试",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        }
    })?;
    let data = serde_json::json!({
        "user_id": id,
        "operation_id": body.operation_id,
        "delta": receipt.delta,
        "reason": receipt.reason,
        "quota": receipt.quota,
        "remaining": receipt.remaining,
        "recorded_at": receipt.recorded_at,
        "replayed": !created,
    });
    if created {
        record_audit(
            &state,
            &actor,
            "user.quota_adjustment",
            &id,
            None,
            Some(data.clone()),
        );
    }
    Ok(Json(serde_json::json!({ "success": true, "data": data })))
}

/// 删除用户
pub async fn handle_delete_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    // 内置管理员不可删除（邮箱不可更改的一部分：账号本身也不许动）
    if state
        .user_store
        .get_by_id(&id)
        .is_some_and(|u| is_default_admin(&u))
    {
        return Err(error_response(
            "内置管理员 admin@gmail.com 不可删除",
            StatusCode::FORBIDDEN,
        ));
    }
    // 获取管理员 ID 用于审计
    let admin_id = admin_id_from_session_local(&state, &headers).await;
    // 查询用户用于记录审计 + 会话吊销（删除后 email 不再可查）
    let user_snapshot = state.user_store.get_by_id(&id);
    let user_before = user_snapshot.as_ref().map(mask_user);
    match state.user_store.delete(&id) {
        Ok(_) => {
            // 删除该用户的工单及消息（对齐 v2board delUser）
            state.ticket_store.delete_by_user(&id);
            // 删除用户的孤儿 API key 处理：不吊销的 key 会因 user_id 指向不存在
            // 的用户而跳过余额预检/扣费（validate_request 找不到用户即放行），
            // 变成无计费免费通道。随用户删除一并吊销。
            let orphan_keys = state.api_key_store.list_by_user(&id);
            for k in &orphan_keys {
                if let Err(e) = state.api_key_store.delete(&k.id) {
                    tracing::warn!("Failed to revoke orphan key {} of deleted user: {e}", k.id);
                }
            }
            // 撤销该用户全部会话（已签发 token 立即失效）
            if let Some(u) = &user_snapshot {
                let revoked = state.session_registry.revoke_all(&u.email);
                tracing::info!("User {} deleted, {} session(s) revoked", u.id, revoked);
            }
            // 记录审计日志
            record_audit(
                &state,
                &admin_id,
                "delete_user",
                &format!("id={}", id),
                user_before,
                None,
            );
            Ok(Json(serde_json::json!({ "success": true, "data": null })))
        }
        Err(e) => Err(error_response(
            &format!("Failed to delete user: {e}"),
            StatusCode::BAD_REQUEST,
        )),
    }
}

/// PUT /api/users/self - 用户自助更新资料（对齐 new-api UpdateSelf）。
///
/// 仅允许改 username；带 original_password + password 时先验旧密码再改
/// （改密成功撤销全部旧会话，语义同 change-password）。
#[derive(Debug, Deserialize)]
pub struct UpdateSelfRequest {
    pub username: Option<String>,
    pub original_password: Option<String>,
    pub password: Option<String>,
}

pub async fn handle_update_self(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpdateSelfRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let me = verify_user(&state, &headers).await?;
    // 改密时必须验旧密码（防会话泄露直接改密）
    if let Some(new_pwd) = &body.password {
        let new_pwd = new_pwd.trim();
        if new_pwd.is_empty() {
            return Err(error_response("新密码不能为空", StatusCode::BAD_REQUEST));
        }
        if new_pwd.chars().count() < 6 {
            return Err(error_response("密码长度至少6位", StatusCode::BAD_REQUEST));
        }
        let old = body.original_password.clone().unwrap_or_default();
        if !crate::user::verify_password(&old, &me.password) {
            return Err(error_response("原密码不正确", StatusCode::BAD_REQUEST));
        }
        let new_hash = crate::user::hash_password(new_pwd);
        state
            .user_store
            .update(&me.id, |u| {
                u.password = new_hash;
            })
            .map_err(|e| error_response(&format!("更新失败: {e}"), StatusCode::BAD_REQUEST))?;
        // 改密踢出全部旧会话（new-api 语义），当前会话同样失效
        let revoked = state.session_registry.revoke_all(&me.email);
        tracing::info!("Password changed via self: {} session(s) revoked", revoked);
    }
    // 用户名更新（冲突时报错）
    if let Some(n) = &body.username {
        let n = n.trim();
        if !n.is_empty() && n != me.username {
            if state.user_store.get_by_username(n).is_some() {
                return Err(error_response("用户名已存在", StatusCode::CONFLICT));
            }
            state
                .user_store
                .update(&me.id, |u| {
                    u.username = n.to_string();
                })
                .map_err(|e| error_response(&format!("更新失败: {e}"), StatusCode::BAD_REQUEST))?;
        }
    }
    let updated = state
        .user_store
        .get_by_id(&me.id)
        .ok_or_else(|| error_response("User not found", StatusCode::NOT_FOUND))?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": mask_user(&updated) }),
    ))
}

/// POST /api/users/manage - 管理端用户管理操作（对齐 new-api ManageUser）。
///
/// action: enable / disable；对目标用户置 status 并撤销其全部会话
/// （禁用即时生效，已签发 token 不再可用）。
#[derive(Debug, Deserialize)]
pub struct ManageUserRequest {
    pub id: String,
    pub action: String,
}

pub async fn handle_manage_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ManageUserRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let target = state
        .user_store
        .get_by_id(&body.id)
        .ok_or_else(|| error_response("User not found", StatusCode::NOT_FOUND))?;
    // 内置管理员不可禁用（邮箱锁死的延伸：账号必须始终可用）
    if is_default_admin(&target) {
        return Err(error_response(
            "内置管理员 admin@gmail.com 不可禁用",
            StatusCode::FORBIDDEN,
        ));
    }
    // 防自我锁死：不允许操作自己（禁用自己会失去管理权）
    if target.id == {
        // 当前管理员 id（从会话取）
        let admin_id = admin_id_from_session_local(&state, &headers).await;
        state
            .user_store
            .get_by_email(&admin_id)
            .map(|u| u.id)
            .unwrap_or_default()
    } {
        return Err(error_response(
            "不能对自己执行该操作",
            StatusCode::BAD_REQUEST,
        ));
    }
    let new_status = match body.action.as_str() {
        "enable" => "active",
        "disable" => "disabled",
        other => {
            return Err(error_response(
                &format!("不支持的操作: {other}"),
                StatusCode::BAD_REQUEST,
            ))
        }
    };
    state
        .user_store
        .update(&target.id, |u| {
            u.status = new_status.to_string();
        })
        .map_err(|e| error_response(&format!("操作失败: {e}"), StatusCode::BAD_REQUEST))?;
    if new_status == "disabled" {
        // 禁用即时生效：撤销该用户全部会话
        state.session_registry.revoke_all(&target.email);
    }
    let admin_id = admin_id_from_session_local(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        &format!("user.{}", body.action),
        &format!("id={}", target.id),
        Some(mask_user(&target)),
        None,
    );
    let updated = state
        .user_store
        .get_by_id(&target.id)
        .ok_or_else(|| error_response("User not found", StatusCode::NOT_FOUND))?;
    Ok(Json(
        serde_json::json!({ "success": true, "data": mask_user(&updated) }),
    ))
}

/// DELETE /api/users/:id/2fa - 管理员强制禁用用户 2FA（对齐 new-api AdminDisable2FA）。
///
/// 用户丢失 TOTP 设备时由管理员重置；同时撤销该用户全部会话强制重新登录。
pub async fn handle_admin_disable_2fa(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let _config = verify_admin(&state, &headers).await?;
    let target = state
        .user_store
        .get_by_id(&id)
        .ok_or_else(|| error_response("User not found", StatusCode::NOT_FOUND))?;
    if !target.totp_enabled {
        return Err(error_response("用户未启用2FA", StatusCode::BAD_REQUEST));
    }
    state
        .user_store
        .update(&target.id, |u| {
            u.totp_secret = String::new();
            u.totp_enabled = false;
            u.totp_recovery_codes = Vec::new();
        })
        .map_err(|e| error_response(&format!("操作失败: {e}"), StatusCode::BAD_REQUEST))?;
    // 2FA 状态变更：撤销全部会话强制重登（new-api 语义）
    state.session_registry.revoke_all(&target.email);
    let admin_id = admin_id_from_session_local(&state, &headers).await;
    record_audit(
        &state,
        &admin_id,
        "user.disable_2fa",
        &format!("id={}", target.id),
        Some(json!({ "email": target.email })),
        None,
    );
    Ok(Json(serde_json::json!({ "success": true, "data": null })))
}

#[cfg(test)]
mod tests {
    use super::{rank_user, ListUsersQuery};
    use crate::user::User;
    use serde_json::json;
    use std::collections::{HashMap, HashSet};

    fn user(
        id: &str,
        role: &str,
        status: &str,
        group: &str,
        quota: i64,
        used: i64,
        created_at: i64,
    ) -> User {
        serde_json::from_value(json!({
            "id": id,
            "email": format!("{id}@example.test"),
            "username": id,
            "password": "x",
            "role": role,
            "quota": quota,
            "used_quota": used,
            "status": status,
            "group": group,
            "created_at": created_at
        }))
        .unwrap()
    }

    fn query(value: serde_json::Value) -> ListUsersQuery {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn list_users_query_filters_role_status_group_balance_and_registration() {
        let target = user("u1", "admin", "active", "vip", 1000, 250, 100);
        let all = query(json!({
            "role": "admin",
            "status": "active",
            "group": "vip",
            "min_remaining": 700,
            "max_remaining": 800,
            "registered_since": 100,
            "registered_before": 101
        }));
        assert_eq!(rank_user(&all, "", None, None, None, &target), Some(0));
        for rejected in [
            json!({"role": "user"}),
            json!({"status": "disabled"}),
            json!({"group": "default"}),
            json!({"min_remaining": 751}),
            json!({"max_remaining": 749}),
            json!({"registered_since": 101}),
            json!({"registered_before": 100}),
        ] {
            let q = query(rejected);
            assert_eq!(rank_user(&q, "", None, None, None, &target), None);
        }
        // 空串与 all 哨兵不参与过滤。
        let sentinel = query(json!({"role": "all", "status": "all", "group": "vip"}));
        assert_eq!(rank_user(&sentinel, "", None, None, None, &target), Some(0));
    }

    #[test]
    fn list_users_query_filters_usage_and_subscription() {
        let target = user("u1", "user", "active", "default", 100, 0, 100);
        let active_since = query(json!({"active_since": 50}));
        let recent = HashMap::from([("u1".to_string(), 75i64)]);
        assert_eq!(
            rank_user(&active_since, "", None, None, Some(&recent), &target),
            Some(0)
        );
        let old = HashMap::from([("u1".to_string(), 25i64)]);
        assert_eq!(
            rank_user(&active_since, "", None, None, Some(&old), &target),
            None
        );

        let inactive_before = query(json!({"inactive_before": 150}));
        assert_eq!(
            rank_user(&inactive_before, "", None, None, Some(&old), &target),
            Some(0)
        );
        // 无密钥使用记录且注册早于阈值：视为未活跃。
        assert_eq!(
            rank_user(&inactive_before, "", None, None, None, &target),
            Some(0)
        );
        assert_eq!(
            rank_user(&inactive_before, "", None, None, Some(&recent), &target),
            Some(0),
            "最近使用时间仍在阈值之前（75 < 150），属于未活跃用户"
        );
        let created_late = query(json!({"inactive_before": 50}));
        assert_eq!(
            rank_user(&created_late, "", None, None, None, &target),
            None
        );

        let subscribed = HashSet::from(["u1".to_string()]);
        assert_eq!(
            rank_user(
                &query(json!({"subscribed": true})),
                "",
                None,
                Some(&subscribed),
                None,
                &target
            ),
            Some(0)
        );
        assert_eq!(
            rank_user(
                &query(json!({"subscribed": false})),
                "",
                None,
                Some(&subscribed),
                None,
                &target
            ),
            None
        );
    }
}
