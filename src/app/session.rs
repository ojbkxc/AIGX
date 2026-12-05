use crate::config::ConfigManager;
use crate::user::{Role, UserStore};

/// 确保配置中存在非空的 session_secret，否则生成随机 UUID 并持久化。
///
/// 修复场景：当 config.admin.session_secret 为空（默认初始状态）时，
/// handle_login 临时生成随机 UUID 作为 secret 签名 session token 返回给客户端，
/// 但该 secret 未持久化，后续 verify_admin/verify_user 仍用空 secret 创建 SessionStore，
/// HMAC 签名不匹配，所有需鉴权的接口返回 401。
///
/// 本函数在启动时一次性补齐并持久化 secret，确保签名与验证使用同一密钥。
pub(crate) async fn ensure_session_secret(config_manager: &ConfigManager) {
    let config = config_manager.get().await;
    if !config.admin.session_secret.is_empty() {
        return;
    }
    let mut new_config = config.clone();
    new_config.admin.session_secret = uuid::Uuid::new_v4().to_string();
    match config_manager.update(new_config).await {
        Ok(_) => tracing::info!("Generated and persisted empty session_secret on first startup"),
        Err(e) => tracing::error!("Failed to persist generated session_secret: {e}"),
    }
}

/// 确保默认管理员账户存在（仅首次启动时创建）
///
/// 首次启动（系统中尚不存在任何 Admin 角色用户）时自动创建内置管理员账户：
/// - 邮箱：`admin@gmail.com`
/// - 用户名：`admin`
/// - 密码：**首次启动随机生成**（18 字节随机数 → base64url 24 字符，
///   `Aigx-` 前缀），仅一次性打印到 stdout/日志，不写入配置文件、不落库。
///
/// 此前密码写死 `123456`：写死的弱口令一旦泄露（仓库/文档/截图）即等于
/// 管理员账号泄露，首登强制改密只是兜底。已存在 Admin 用户时直接跳过，
/// 绝不删除或重建已存在的管理员。
///
/// 邮箱常量在 `crate::user::DEFAULT_ADMIN_EMAIL`（users.rs 锁定逻辑共用）。
const DEFAULT_ADMIN_USERNAME: &str = "admin";

/// 生成一次性默认管理员密码：18 字节随机数 → base64url（24 字符），
/// `Aigx-` 前缀便于肉眼识别。每次调用结果不同。
fn generate_default_admin_password() -> String {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    let mut bytes = [0u8; 18];
    getrandom::getrandom(&mut bytes).expect("系统随机源不可用，无法生成默认管理员密码");
    format!("Aigx-{}", URL_SAFE_NO_PAD.encode(bytes))
}

pub(crate) fn ensure_default_admin(user_store: &UserStore) {
    // 检查是否已存在任意 Admin 角色用户；若已存在则跳过，绝不删除/重建
    let has_admin = user_store.list().iter().any(|u| u.role == Role::Admin);
    if has_admin {
        tracing::info!("Admin account already exists, skip default admin initialization");
        return;
    }

    // 随机一次性密码：不写配置文件、不落库，仅本次启动打印一次
    let password = generate_default_admin_password();

    // 创建内置管理员账户
    match user_store.create_with_username(
        crate::user::DEFAULT_ADMIN_EMAIL,
        DEFAULT_ADMIN_USERNAME,
        &password,
        Role::Admin,
        0,
    ) {
        Ok(user) => {
            // 标记「首次登录必须改密」：一次性密码同样不应长期使用，
            // 前端登录后据此强制跳转改密页。
            if let Err(e) = user_store.update(&user.id, |u| {
                u.must_change_password = true;
            }) {
                tracing::warn!("Failed to set must_change_password for default admin: {e}");
            }
            tracing::warn!(
                "First-time setup: built-in admin account created with a RANDOM one-time password. \
                 email={} | username={} | password={} \
                 — PLEASE LOGIN AND CHANGE THE PASSWORD IMMEDIATELY. \
                 This password is not stored anywhere and will not be shown again.",
                crate::user::DEFAULT_ADMIN_EMAIL,
                DEFAULT_ADMIN_USERNAME,
                password,
            );
        }
        Err(e) => {
            tracing::error!("Failed to create default admin account: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::FileStore;
    use crate::user::{Role, UserStore};
    use std::sync::Arc;

    /// P0：一次性随机密码——格式（前缀 + 长度 + base64url 字符集）与唯一性。
    #[test]
    fn default_admin_password_is_random_and_wellformed() {
        let p1 = generate_default_admin_password();
        let p2 = generate_default_admin_password();
        assert!(p1.starts_with("Aigx-"), "格式：{p1}");
        assert_eq!(
            p1.len(),
            "Aigx-".len() + 24,
            "18 字节随机数 base64url = 24 字符：{p1}"
        );
        assert!(
            p1.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "仅 base64url 字符集：{p1}"
        );
        assert_ne!(p1, p2, "两次生成必须不同（随机）");
        assert_ne!(p1, "123456", "不得再是写死的弱口令");
    }

    /// P0：首次启动建号——随机密码可登录、强制首登改密；二次调用不重复建号。
    #[test]
    fn ensure_default_admin_creates_random_password_admin_once() {
        let dir = std::env::temp_dir().join(format!("aigx-main-admin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(FileStore::new(dir.join("data")));
        let user_store = UserStore::new(store);

        ensure_default_admin(&user_store);
        let users = user_store.list();
        assert_eq!(users.len(), 1, "首次启动建一个管理员");
        let admin = &users[0];
        assert_eq!(admin.role, Role::Admin);
        assert_eq!(admin.email, crate::user::DEFAULT_ADMIN_EMAIL);
        assert!(admin.must_change_password, "一次性密码必须强制首登改密");
        // 旧写死口令不得再可登录
        assert!(
            user_store
                .authenticate(crate::user::DEFAULT_ADMIN_EMAIL, "123456")
                .is_none(),
            "写死的 123456 不得再可登录"
        );

        // 二次调用跳过（不重复建号、不覆盖已有管理员）
        ensure_default_admin(&user_store);
        assert_eq!(user_store.list().len(), 1, "已有管理员时跳过");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
