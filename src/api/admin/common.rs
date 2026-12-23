//! 管理端共享工具（P0-W1 自 `admin.rs` 抽取）。
//!
//! 提供错误响应构造、会话校验（管理员/普通用户）、分页默认值等
//! 各资源域子模块共用的无状态辅助函数。
//!
//! ## 保持行为不变
//!
//! - `verify_admin` / `verify_user` 保留原实现中的安全修复语义
//!   （B08 移除 session_secret 直通后门、B10 移除 email=="admin" 回退），
//!   拆分不允许改变任何校验路径。
//! - `record_audit` 与 `admin_id_from_session` 为审计入口，一并收敛于此，
//!   供日志/兑换等需要审计的子模块复用。
//!
//! 注意：本模块不得引入 `unimplemented!` / 泛型占位实现——所有函数
//! 均为 `admin.rs` 现有代码的逐字搬运，行为与签名保持不变。

use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use serde::Deserialize;
use serde_json::Value;

use crate::config::AppConfig;
use crate::user::User;

use super::super::auth::SessionStore;
use super::super::openai::AppState;

/// 从请求头提取客户端 IP（复用 `api::common::extract_client_ip`）。
pub use super::super::common::extract_client_ip;

/// 从验证结果判断是否管理员
pub fn is_admin_user(user: &User) -> bool {
    user.is_admin()
}

/// 创建错误响应
pub fn error_response(message: &str, status: StatusCode) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(serde_json::json!({
            "success": false,
            "error": message
        })),
    )
}

/// Admin lists and exports must distinguish an omitted filter (all users)
/// from an email filter that resolved to no user.
pub(super) fn resolve_admin_user_filter(
    requested: Option<&str>,
    lookup_email: impl FnOnce(&str) -> Option<String>,
) -> Result<Option<String>, (StatusCode, Json<Value>)> {
    match requested.map(str::trim).filter(|user| !user.is_empty()) {
        None => Ok(None),
        Some(user) if user.contains('@') => lookup_email(user)
            .map(Some)
            .ok_or_else(|| error_response("User filter not found", StatusCode::NOT_FOUND)),
        Some(id) => Ok(Some(id.to_owned())),
    }
}

/// 可选字段的三态反序列化（`Option<Option<T>>`）：键缺失 = `None`（不动）；
/// 显式 `null` = `Some(None)`（清空）；有值 = `Some(Some(v))`（覆盖）。
///
/// 不能直接用 `#[serde(default)] Option<Option<T>>`：serde 把 `null` 也映射
/// 成外层 `None`，「缺键」与「显式清空」分不开。价格写接口的 `official_*`
/// 因此会在前端保存 / 上下架（不携带该字段）时被静默清成 null
/// （2026-12 客户视角审计 must-fix #4）。
pub fn deserialize_tri_state<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// 三态合并：缺省（外层 `None`）= 保留旧值；显式 `null`（`Some(None)`）=
/// 清空；有值（`Some(Some(v))`）= 覆盖。与 [`deserialize_tri_state`] 配套。
pub fn merge_tri_state<T: Clone>(old: Option<T>, patch: Option<Option<T>>) -> Option<T> {
    patch.unwrap_or(old)
}

/// 强制改密门禁（纯函数，便于单测）。
///
/// - `must_change == false`：一律放行。
/// - `must_change == true`：仅放行改密、登出、当前用户信息、健康探针与指标，
///   其余管理接口一律拒绝。历史上这些白名单端点本就不经 `verify_admin`
///   （`/metrics` 除外），因此门禁放在 `verify_admin` 内即可覆盖全部管理面。
pub fn password_change_gate(path: &str, must_change: bool) -> bool {
    if !must_change {
        return true;
    }
    let path = path
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    matches!(
        path,
        "/api/auth/change-password" | "/api/auth/logout" | "/api/users/me" | "/livez" | "/metrics"
    )
}

/// 403 响应：必须先修改密码才能继续使用管理接口。
///
/// 前端依据 `code == "PASSWORD_CHANGE_REQUIRED"` 跳转改密页；`success/error`
/// 字段与既有错误响应形状保持一致，避免破坏调用方解析。
fn password_change_required() -> (StatusCode, Json<Value>) {
    (
        StatusCode::FORBIDDEN,
        Json(serde_json::json!({
            "success": false,
            "error": "Password change required",
            "code": "PASSWORD_CHANGE_REQUIRED"
        })),
    )
}

/// 无原始 URI 时的兜底：Prometheus 系采集器抓取 `/metrics` 不应被改密门禁挡住。
///
/// 采集器仍须持有有效管理员会话（先过签名/权限校验）；这里只豁免
/// 「首登默认管理员未改密」这一层，避免监控在部署后立刻失明。
fn is_metrics_scrape(headers: &HeaderMap) -> bool {
    const SCRAPERS: [&str; 6] = [
        "prometheus/",
        "victoriametrics/",
        "vmagent/",
        "grafana-agent/",
        "alloy/",
        "otelcol",
    ];
    if let Some(ua) = headers.get("user-agent").and_then(|v| v.to_str().ok()) {
        let ua = ua.trim().to_ascii_lowercase();
        if SCRAPERS.iter().any(|p| ua.starts_with(p)) {
            return true;
        }
    }
    headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .map(|a| a.to_ascii_lowercase().contains("openmetrics-text"))
        .unwrap_or(false)
}

/// 验证管理员认证
///
/// 权限语义：
/// - 无会话/会话失效/账号被禁用 → 401（前端据此踢出登录态）。
/// - 已登录但非管理员 → 403（前端不应误踢，仅提示无权限）。
/// - 已登录管理员但 `must_change_password` 未完成 → 白名单外一律 403
///   （`code: PASSWORD_CHANGE_REQUIRED`），防止删除 localStorage 绕过首登改密。
pub async fn verify_admin(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AppConfig, (StatusCode, Json<Value>)> {
    verify_admin_principal_inner(state, headers, false)
        .await
        .map(|(config, _, _, _)| config)
}

/// 专供 `/metrics` 端点使用：允许在首登强制改密期间放行 Prometheus 抓取。
pub(crate) async fn verify_admin_for_metrics(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AppConfig, (StatusCode, Json<Value>)> {
    verify_admin_principal_inner(state, headers, true)
        .await
        .map(|(config, _, _, _)| config)
}

/// The same gate, with only the verified internal principal/session identifiers
/// and expiry retained for one-shot operations. Never return the token.
pub(crate) async fn verify_admin_principal(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(AppConfig, String, String, i64), (StatusCode, Json<Value>)> {
    verify_admin_principal_inner(state, headers, false).await
}

async fn verify_admin_principal_inner(
    state: &AppState,
    headers: &HeaderMap,
    allow_metrics_exempt: bool,
) -> Result<(AppConfig, String, String, i64), (StatusCode, Json<Value>)> {
    let token = extract_session_token(headers)
        .ok_or_else(|| error_response("Not authenticated", StatusCode::UNAUTHORIZED))?;

    let config = state.config_manager.get().await;
    let session_ttl = config.admin.session_ttl_hours.max(1);

    // B08：移除“token == session_secret 直通”后门——会话必须经 SessionStore
    // 签名校验，且用户系统未启用时旧 admin 兼容路径同样需要有效签名会话

    // 使用 session store 验证
    let session_store = SessionStore::new(&config.admin.session_secret, session_ttl);
    if let Some(sess) = session_store.validate_session(&token) {
        // 撤销检查（P1：会话撤销）——被撤销的 jti 即使签名有效也立即失效
        if state.session_registry.is_revoked(&sess.session_id) {
            return Err(error_response("Session revoked", StatusCode::UNAUTHORIZED));
        }
        // 若存在用户系统，校验该用户仍为管理员且启用
        if let Some(u) = state.user_store.get_by_email(&sess.email) {
            if u.status == "active" && u.is_admin() {
                // S1：首登强制改密的**后端**强制点（前端 localStorage 跳转可被清空绕过）。
                if u.must_change_password {
                    // 仅在信任反代头时参考 `x-original-uri`；Prometheus 豁免仅限 /metrics。
                    let path = if crate::config::trust_proxy_headers() {
                        headers
                            .get("x-original-uri")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                    } else {
                        ""
                    };
                    let allowed = if path.is_empty() {
                        allow_metrics_exempt && is_metrics_scrape(headers)
                    } else {
                        password_change_gate(path, true)
                    };
                    if !allowed {
                        return Err(password_change_required());
                    }
                }
                return Ok((config, u.id, sess.session_id, sess.expires_at));
            }
            if u.status == "active" {
                return Err(error_response(
                    "Admin access required",
                    StatusCode::FORBIDDEN,
                ));
            }
            return Err(error_response(
                "User disabled or not admin",
                StatusCode::UNAUTHORIZED,
            ));
        }
        // B10（与 verify_user 同口径）：会话必须对应真实存在的用户。
        // 旧 admin 账户（email=="admin"）直通回退已移除——用户系统自
        // ensure_default_admin 起必有真实管理员记录，伪造/残留会话不应
        // 绕过用户系统的状态与权限校验。
    }

    Err(error_response("Invalid session", StatusCode::UNAUTHORIZED))
}

/// 验证任意已登录用户，返回用户记录
pub async fn verify_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<User, (StatusCode, Json<Value>)> {
    let token = extract_session_token(headers)
        .ok_or_else(|| error_response("Not authenticated", StatusCode::UNAUTHORIZED))?;
    let config = state.config_manager.get().await;
    let session_ttl = config.admin.session_ttl_hours.max(1);
    let session_store = SessionStore::new(&config.admin.session_secret, session_ttl);
    let sess = session_store
        .validate_session(&token)
        .ok_or_else(|| error_response("Invalid session", StatusCode::UNAUTHORIZED))?;
    // 撤销检查（P1：会话撤销）
    if state.session_registry.is_revoked(&sess.session_id) {
        return Err(error_response("Session revoked", StatusCode::UNAUTHORIZED));
    }
    // B10：移除 email=="admin" 时合成管理员的回退——会话必须对应真实存在的用户，
    // 防止伪造/残留的旧会话绕过用户系统的状态与权限校验
    let user = state
        .user_store
        .get_by_email(&sess.email)
        .ok_or_else(|| error_response("User not found", StatusCode::UNAUTHORIZED))?;
    if user.status != "active" {
        return Err(error_response("User disabled", StatusCode::UNAUTHORIZED));
    }
    Ok(user)
}

/// 管理面配置写入的**单一入口**（鉴权 + 字段级读-改-写 + 落盘失败映射）。
///
/// 为什么不让 handler 自己 `let mut config = verify_admin(...)?` 再
/// `config_manager.update(config)`：`verify_admin` 返回的是鉴权时刻的**整份
/// 快照克隆**，两个管理员同时保存不同 tab 时，后写者会把自己那份旧快照整包
/// 覆盖上去 —— 前者的改动静默丢失（无日志、无法自诊断）。
///
/// `mutate` 在写锁内收到**当前**配置的 owned 副本，只改自己那段字段即可；
/// 返回 `Err(msg)` → 400 且配置未动。成功后返回**落盘后的权威配置**，供
/// 调用方做进程级快照热更新与构造响应。
pub async fn update_admin_config(
    state: &AppState,
    headers: &HeaderMap,
    mutate: impl FnOnce(&mut AppConfig) -> Result<(), String>,
) -> Result<AppConfig, (StatusCode, Json<Value>)> {
    // 鉴权（返回值不再当配置快照用 —— 它可能已被并发写者超越）
    verify_admin(state, headers).await?;
    match state.config_manager.try_update(mutate).await {
        Ok(()) => Ok(state.config_manager.get().await),
        Err(crate::config::ConfigUpdateError::Rejected(message)) => {
            Err(error_response(&message, StatusCode::BAD_REQUEST))
        }
        Err(crate::config::ConfigUpdateError::Persist(error)) => Err(error_response(
            &format!("配置保存失败: {error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        )),
    }
}

/// 从请求中提取会话 token
pub fn extract_session_token(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get("authorization") {
        if let Ok(auth_str) = auth.to_str() {
            if let Some(token) = auth_str.strip_prefix("Bearer ") {
                return Some(token.to_string());
            }
        }
    }
    if let Some(cookie) = headers.get("cookie") {
        if let Ok(cookie_str) = cookie.to_str() {
            for part in cookie_str.split(';') {
                let part = part.trim();
                if let Some(value) = part.strip_prefix("session=") {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

/// 从会话解析管理员 ID（无效会话回退为 "unknown"）
pub async fn admin_id_from_session(state: &AppState, headers: &HeaderMap) -> String {
    if let Some(token) = extract_session_token(headers) {
        let config = state.config_manager.get().await;
        let session_store = SessionStore::new(
            &config.admin.session_secret,
            config.admin.session_ttl_hours.max(1),
        );
        if let Some(sess) = session_store.validate_session(&token) {
            return sess.email;
        }
    }
    "unknown".to_string()
}

/// 工具结果文本上限（字符）：防止大列表/长日志把 LLM 上下文撑爆。
pub const TOOL_RESULT_MAX_CHARS: usize = 16_384;

/// 截断工具结果（按字符、保留 UTF-8 边界），超限时追加说明。
pub fn truncate_tool_text(text: String) -> String {
    let total = text.chars().count();
    if total <= TOOL_RESULT_MAX_CHARS {
        return text;
    }
    let truncated: String = text.chars().take(TOOL_RESULT_MAX_CHARS).collect();
    format!("{truncated}\n…（结果过长，已截断 {TOOL_RESULT_MAX_CHARS}/{total} 字符）")
}

/// 记录审计日志（原 `pub(crate) fn record_audit`，保持可见性语义）
pub fn record_audit(
    state: &AppState,
    admin_id: &str,
    action: &str,
    target: &str,
    before: Option<Value>,
    after: Option<Value>,
) {
    state
        .log_store
        .record_audit(admin_id, action, target, before, after);
}

/// 分页默认页码
pub fn default_page() -> usize {
    1
}

/// 分页默认每页条数
pub fn default_size() -> usize {
    20
}

#[cfg(test)]
mod tests {
    #[test]
    fn admin_user_filter_never_widens_an_unmatched_account_query() {
        let lookup = |email: &str| (email == "known@example.test").then(|| "owner-id".into());
        assert!(super::resolve_admin_user_filter(None, lookup)
            .unwrap()
            .is_none());
        assert_eq!(
            super::resolve_admin_user_filter(Some(" known@example.test "), lookup).unwrap(),
            Some("owner-id".to_owned())
        );
        assert_eq!(
            super::resolve_admin_user_filter(Some("historical-id"), lookup).unwrap(),
            Some("historical-id".to_owned())
        );
        let failure = super::resolve_admin_user_filter(Some("unknown@example.test"), lookup);
        assert_eq!(failure.unwrap_err().0, axum::http::StatusCode::NOT_FOUND);
    }

    use super::*;

    /// 三态反序列化探针（字段形状与 `PriceBody` / `PriceRequest` 的
    /// `official_*` 一致）。
    #[derive(serde::Deserialize)]
    struct TriStateProbe {
        #[serde(default, deserialize_with = "deserialize_tri_state")]
        value: Option<Option<f64>>,
    }

    /// 缺键 / 显式 null / 有值三种形态必须可区分：把「缺键」也当成清空
    /// 就是官方价被 UI 保存静默清空的根因。
    #[test]
    fn tri_state_deserializer_distinguishes_missing_null_and_value() {
        let missing: TriStateProbe = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.value, None, "缺键 = 不动");
        let cleared: TriStateProbe = serde_json::from_str(r#"{"value":null}"#).unwrap();
        assert_eq!(cleared.value, Some(None), "显式 null = 清空");
        let set: TriStateProbe = serde_json::from_str(r#"{"value":3.5}"#).unwrap();
        assert_eq!(set.value, Some(Some(3.5)), "有值 = 覆盖");
    }

    /// 合并语义：缺键保留旧值、显式 null 清空、有值覆盖。
    #[test]
    fn tri_state_merge_keeps_old_value_when_key_missing() {
        assert_eq!(merge_tri_state(Some(2.0), None), Some(2.0), "缺键保留旧值");
        assert_eq!(
            merge_tri_state(Some(2.0), Some(None)),
            None,
            "显式 null 清空"
        );
        assert_eq!(merge_tri_state(Some(2.0), Some(Some(4.0))), Some(4.0));
        assert_eq!(merge_tri_state::<f64>(None, None), None);
    }

    #[test]
    fn gate_opens_when_no_password_change_required() {
        assert!(password_change_gate("/api/users", false));
        assert!(password_change_gate("/anything/else", false));
    }

    #[test]
    fn gate_allows_whitelist_when_password_change_required() {
        for path in [
            "/api/auth/change-password",
            "/api/auth/change-password?x=1",
            "/api/auth/logout",
            "/api/users/me",
            "/livez",
            "/metrics",
            "/metrics/",
        ] {
            assert!(
                password_change_gate(path, true),
                "whitelist path should pass: {path}"
            );
        }
    }

    #[test]
    fn gate_blocks_other_admin_paths_when_password_change_required() {
        for path in [
            "/api/users",
            "/api/channels",
            "/api/settings",
            "/api-docs/openapi.json",
            "/swagger-ui",
        ] {
            assert!(
                !password_change_gate(path, true),
                "non-whitelist path must be blocked: {path}"
            );
        }
    }

    #[test]
    fn password_change_required_response_has_code_and_403() {
        let (status, body) = password_change_required();
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body.0["success"], Value::Bool(false));
        assert_eq!(
            body.0["code"],
            Value::String("PASSWORD_CHANGE_REQUIRED".into())
        );
    }

    #[test]
    fn metrics_scraper_user_agents_are_recognized() {
        let mut headers = HeaderMap::new();
        headers.insert("user-agent", "Prometheus/2.53.0".parse().unwrap());
        assert!(is_metrics_scrape(&headers));

        let mut headers = HeaderMap::new();
        headers.insert(
            "accept",
            "application/openmetrics-text; version=1.0.0"
                .parse()
                .unwrap(),
        );
        assert!(is_metrics_scrape(&headers));

        let mut headers = HeaderMap::new();
        headers.insert("user-agent", "Mozilla/5.0".parse().unwrap());
        assert!(!is_metrics_scrape(&headers));
    }

    /// 从源码里截出某个 `pub async fn <name>` 的函数体（括号配对，忽略花括号外的结束）。
    fn fn_body<'a>(src: &'a str, name: &str) -> &'a str {
        let needle = format!("pub async fn {name}(");
        let start = src
            .find(&needle)
            .unwrap_or_else(|| panic!("源码里找不到函数 {name}"));
        let open = src[start..]
            .find('{')
            .map(|i| start + i)
            .unwrap_or_else(|| panic!("函数 {name} 没有函数体"));
        let mut depth = 0usize;
        for (idx, ch) in src[open..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        return &src[open..open + idx + 1];
                    }
                }
                _ => {}
            }
        }
        panic!("函数 {name} 的括号不配对");
    }

    /// 全局单键配置的**写侧**必须走 `verify_admin`，读侧保持 `verify_user`。
    ///
    /// 缺陷形态：这几个键全站单份（所有用户共用），写成 `verify_user` 时
    /// 任何登录用户都能覆盖全站设置。本判据同时钉住两件事——
    /// ① 写侧提权（`verify_admin`）；② 读侧**不**被误提权（正向前提，
    /// 否则「全都改成 admin」也能骗过只查写侧的守卫）。
    #[test]
    fn global_config_writes_require_admin() {
        let image = include_str!("image_compress.rs");
        let put_image = fn_body(image, "handle_put_image_compress");
        assert!(
            put_image.contains("verify_admin"),
            "PUT /api/image-compress 必须 admin 鉴权：{}",
            put_image
        );
        assert!(
            !put_image.contains("verify_user"),
            "PUT /api/image-compress 不得用 verify_user：{}",
            put_image
        );
        // 正向对照：读侧仍是登录即可
        let get_image = fn_body(image, "handle_get_image_compress");
        assert!(
            get_image.contains("verify_user"),
            "GET /api/image-compress 应保持 verify_user：{}",
            get_image
        );

        let assistant = include_str!("assistant_config.rs");
        let put_assistant = fn_body(assistant, "handle_put_assistant_config");
        assert!(
            put_assistant.contains("verify_admin"),
            "PUT /api/assistant/config 必须 admin 鉴权：{}",
            put_assistant
        );
        assert!(
            !put_assistant.contains("verify_user"),
            "PUT /api/assistant/config 不得用 verify_user：{}",
            put_assistant
        );
        let get_assistant = fn_body(assistant, "handle_get_assistant_config");
        assert!(
            get_assistant.contains("verify_user"),
            "GET /api/assistant/config 应保持 verify_user：{}",
            get_assistant
        );
    }

    /// 管理面 handler 不得用「`verify_user` + 手写 `is_admin()`」绕开
    /// 首登强制改密门禁——`verify_admin` 内才有 `must_change_password`
    /// 那一层，手写组合会让未改密的管理员继续操作管理面。
    #[test]
    fn admin_endpoints_use_verify_admin_not_manual_is_admin() {
        let tickets = include_str!("tickets.rs");
        let reply = fn_body(tickets, "handle_admin_reply_ticket");
        assert!(
            reply.contains("verify_admin"),
            "POST /api/admin/tickets/reply 必须走 verify_admin：{reply}"
        );
        assert!(
            !reply.contains("verify_user"),
            "不得用 verify_user + is_admin() 组合（绕过改密门禁）：{reply}"
        );
        // 消息行的 user_id 必须是用户 UUID，不是会话邮箱
        assert!(
            reply.contains("get_by_email"),
            "管理员回复要把会话邮箱换成用户 id 再落库：{reply}"
        );
    }
}
