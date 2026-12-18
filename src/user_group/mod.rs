//! 用户分组 — 用户组 + 分组计费倍率 + 组内模型权限。
//!
//! 参照 new-api user.go 的 group 字段 + controller/group.go 的分组倍率设计。
//! 与 pricing 模块配合：最终费用 = 基础费用 * model_ratio * group_ratio，
//! 其中 group_ratio 由本模块的 UserGroup.ratio 提供（也可在 pricing 的 RatioConfig 中配置）。

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;

use crate::api::auth::normalize_model_list;
use crate::storage::FileStore;

/// 用户分组定义。
///
/// 参照 new-api group：name/ratio/allowed_models。ratio 为计费倍率（1.0=原价）。
/// allowed_models 为组内模型权限白名单（None 与 Some(空) 均表示不限，对齐 new-api）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserGroup {
    /// 分组名（唯一键）
    pub name: String,
    /// Optional family policy; omission preserves the stored setting on group edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpt_access: Option<bool>,
    /// 计费倍率（1.0=原价）
    #[serde(default = "default_ratio")]
    pub ratio: f64,
    /// 组内模型权限白名单（None=不限）
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    /// 是否应用全局破甲控制台规则，兼容旧分组。
    #[serde(default = "default_purge_enabled")]
    pub purge_enabled: bool,
    /// 描述
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_purge_enabled() -> bool {
    true
}

fn default_ratio() -> f64 {
    1.0
}

impl UserGroup {
    pub fn new(name: impl Into<String>, ratio: f64) -> Self {
        let now = chrono::Utc::now().timestamp();
        Self {
            name: name.into(),
            ratio,
            purge_enabled: true,
            gpt_access: None,
            allowed_models: None,
            description: String::new(),
            created_at: now,
            updated_at: now,
        }
    }

    /// 组内是否允许使用指定模型。
    ///
    /// 判据统一走 [`allow_list_allows`]：`None` 与 `Some(vec![])` 均表示不限
    /// （对齐 new-api：空列表 = 全部放行），列表匹配大小写不敏感。
    pub fn allows_model(&self, model: &str) -> bool {
        allow_list_allows(self.allowed_models.as_deref(), model)
    }
}

/// 组白名单判据（纯函数，客户出口共用）。
///
/// `None` 与空列表表示不限；否则**大小写不敏感**匹配。历史上
/// `/api/models/available` 与 `/api/models/manage` 各自写过大小写敏感的
/// `a == m`，与数据面 `allows_model` 口径不一致 —— 管理员在白名单里写
/// `GLM-4` 时价格页可见、数据面可调，但下拉/manage 视图看不到。所有出口
/// 只走本函数，禁止再内联比较。
pub fn allow_list_allows(list: Option<&[String]>, model: &str) -> bool {
    match list {
        None => true,
        Some(items) => items.is_empty() || items.iter().any(|m| m.eq_ignore_ascii_case(model)),
    }
}

/// 用户分组存储。
///
/// key 前缀 `user_group:`，以分组名为键。默认分组 "default" 自动创建。
pub struct UserGroupStore {
    groups: RwLock<HashMap<String, UserGroup>>,
    store: Arc<FileStore>,
}

#[derive(Debug)]
pub enum GroupWriteError {
    InvalidName,
    NameMismatch,
    AlreadyExists,
    NotFound,
    Storage(anyhow::Error),
}

impl UserGroupStore {
    pub fn new(store: Arc<FileStore>) -> Self {
        let s = Self {
            groups: RwLock::new(HashMap::new()),
            store,
        };
        let _ = s.load();
        s.ensure_default();
        s
    }

    /// 从存储加载分组
    pub fn load(&self) -> anyhow::Result<()> {
        let keys = self.store.list("user_group:")?;
        let mut groups = HashMap::with_capacity(keys.len());
        for key in &keys {
            if let Some(g) = self.store.get::<UserGroup>(key)? {
                groups.insert(g.name.clone(), g);
            }
        }
        *self.groups.write() = groups;
        Ok(())
    }

    /// 确保默认分组存在
    fn ensure_default(&self) {
        if !self.groups.read().contains_key("default") {
            let g = UserGroup::new("default", 1.0);
            if let Err(e) = self.store.put("user_group:default", &g) {
                tracing::error!("Failed to persist default user_group: {}", e);
            }
            self.groups.write().insert("default".to_string(), g);
        }
    }

    fn persist(&self, g: &UserGroup) -> anyhow::Result<()> {
        self.store.put(&format!("user_group:{}", g.name), g)?;
        Ok(())
    }

    /// 列出所有分组
    pub fn list(&self) -> Vec<UserGroup> {
        let mut all: Vec<UserGroup> = self.groups.read().values().cloned().collect();
        all.sort_by(|a, b| a.name.cmp(&b.name));
        all
    }

    /// 获取分组
    pub fn get(&self, name: &str) -> Option<UserGroup> {
        self.groups.read().get(name).cloned()
    }

    pub(crate) fn gpt_access(&self, name: &str) -> Option<bool> {
        self.groups
            .read()
            .get(name)
            .and_then(|group| group.gpt_access)
    }

    /// Create only. Exact keys remain case-sensitive for all existing bindings;
    /// reject new case variants to avoid visually duplicate group IDs.
    pub fn create(
        &self,
        mut group: UserGroup,
        enabled: Option<bool>,
    ) -> Result<UserGroup, GroupWriteError> {
        if group.name.trim().is_empty() {
            return Err(GroupWriteError::InvalidName);
        }
        let mut groups = self.groups.write();
        if groups
            .keys()
            .any(|name| name.eq_ignore_ascii_case(&group.name))
        {
            return Err(GroupWriteError::AlreadyExists);
        }
        group.purge_enabled = enabled.unwrap_or(true);
        if group.created_at == 0 {
            group.created_at = chrono::Utc::now().timestamp();
        }
        self.save(&mut groups, group)
    }

    /// Update only, using the existing exact billing and binding key.
    pub fn update(
        &self,
        name: &str,
        mut group: UserGroup,
        enabled: Option<bool>,
    ) -> Result<UserGroup, GroupWriteError> {
        if name != group.name {
            return Err(GroupWriteError::NameMismatch);
        }
        let mut groups = self.groups.write();
        let existing = groups.get(name).ok_or(GroupWriteError::NotFound)?;
        group.created_at = existing.created_at;
        group.gpt_access = group.gpt_access.or(existing.gpt_access);
        group.purge_enabled = enabled.unwrap_or(existing.purge_enabled);
        self.save(&mut groups, group)
    }

    fn save(
        &self,
        groups: &mut HashMap<String, UserGroup>,
        mut group: UserGroup,
    ) -> Result<UserGroup, GroupWriteError> {
        group.updated_at = chrono::Utc::now().timestamp();
        group.allowed_models = normalize_model_list(group.allowed_models.take());
        self.persist(&group).map_err(GroupWriteError::Storage)?;
        groups.insert(group.name.clone(), group.clone());
        Ok(group)
    }

    pub fn purge_enabled(&self, name: &str) -> bool {
        let key = if name.is_empty() { "default" } else { name };
        self.groups.read().get(key).is_none_or(|g| g.purge_enabled)
    }

    /// 删除分组（default 不可删）
    pub fn remove(&self, name: &str) -> anyhow::Result<()> {
        if name == "default" {
            anyhow::bail!("cannot delete default group");
        }
        let mut groups = self.groups.write();
        self.store.delete(&format!("user_group:{name}"))?;
        groups.remove(name);
        Ok(())
    }

    /// 获取分组的计费倍率（不存在返回 1.0）
    #[allow(dead_code)] // 预留/线表符号（见 main.rs 债务清单）
    pub fn ratio(&self, name: &str) -> f64 {
        self.groups.read().get(name).map(|g| g.ratio).unwrap_or(1.0)
    }

    /// 检查分组是否允许使用指定模型
    pub fn allows_model(&self, group: &str, model: &str) -> bool {
        match self.groups.read().get(group) {
            Some(g) => g.allows_model(model),
            None => true, // 未知分组不限
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> UserGroupStore {
        UserGroupStore::new(Arc::new(FileStore::new(
            TempDir::new().unwrap().path().to_path_buf(),
        )))
    }

    #[test]
    fn purge_group_compatibility_and_updates() {
        let legacy: UserGroup = serde_json::from_str(r#"{"name":"legacy"}"#).unwrap();
        assert!(legacy.purge_enabled);
        let dir = TempDir::new().unwrap();
        let store = UserGroupStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        assert!(store.create(legacy.clone(), None).unwrap().purge_enabled);
        assert!(
            !store
                .update("legacy", legacy.clone(), Some(false))
                .unwrap()
                .purge_enabled
        );
        assert!(
            !store
                .update("legacy", legacy.clone(), None)
                .unwrap()
                .purge_enabled
        );
        store.load().unwrap();
        assert!(!store.purge_enabled("legacy"));
        assert!(store.purge_enabled("default"));
        assert!(
            store
                .update("legacy", legacy.clone(), Some(true))
                .unwrap()
                .purge_enabled
        );
    }

    #[test]
    fn omitted_family_policy_on_group_edit_preserves_previous_decision() {
        let dir = TempDir::new().unwrap();
        let groups = UserGroupStore::new(Arc::new(FileStore::new(dir.path().to_path_buf())));
        assert_eq!(groups.gpt_access("default"), None);
        let mut default = groups.get("default").unwrap();
        default.gpt_access = Some(false);
        groups.update("default", default, None).unwrap();
        groups
            .update("default", UserGroup::new("default", 1.0), None)
            .unwrap();
        groups.load().unwrap();
        assert_eq!(groups.gpt_access("default"), Some(false));
        let mut plus = UserGroup::new("Plus", 1.0);
        plus.gpt_access = Some(true);
        groups.create(plus, None).unwrap();
        assert_eq!(groups.gpt_access("Plus"), Some(true));
        assert_eq!(groups.gpt_access("plus"), None);
    }

    #[test]
    fn default_group_exists() {
        let s = store();
        assert!(s.get("default").is_some());
        assert_eq!(s.ratio("default"), 1.0);
    }

    #[test]
    fn create_and_ratio() {
        let s = store();
        s.create(UserGroup::new("vip", 0.5), None).unwrap();
        assert_eq!(s.ratio("vip"), 0.5);
    }

    #[test]
    fn edit_preserves_exact_key_creation_time_and_group_count() {
        let dir = TempDir::new().unwrap();
        let files = Arc::new(FileStore::new(dir.path().to_path_buf()));
        let store = UserGroupStore::new(Arc::clone(&files));
        let mut existing = UserGroup::new("ViP+Team", 0.5);
        existing.created_at = 123;
        store.create(existing, None).unwrap();
        let updated = store
            .update("ViP+Team", UserGroup::new("ViP+Team", 0.8), None)
            .unwrap();
        assert_eq!(updated.created_at, 123);
        assert_eq!(updated.name, "ViP+Team");
        assert!(matches!(
            store.update("ViP+Team", UserGroup::new("New", 2.0), None),
            Err(GroupWriteError::NameMismatch)
        ));
        assert!(matches!(
            store.update("vip+team", UserGroup::new("vip+team", 2.0), None),
            Err(GroupWriteError::NotFound)
        ));
        assert!(matches!(
            store.create(UserGroup::new("VIP+TEAM", 2.0), None),
            Err(GroupWriteError::AlreadyExists)
        ));
        let reopened = UserGroupStore::new(files);
        assert_eq!(reopened.ratio("ViP+Team"), 0.8);
        assert_eq!(reopened.list().len(), 2); // default + exactly one custom group
    }

    #[test]
    fn cannot_delete_default() {
        let s = store();
        assert!(s.remove("default").is_err());
    }

    #[test]
    fn allowed_models() {
        let s = store();
        let mut g = UserGroup::new("restricted", 1.0);
        g.allowed_models = Some(vec!["gpt-4".to_string()]);
        s.create(g, None).unwrap();
        assert!(s.allows_model("restricted", "gpt-4"));
        assert!(!s.allows_model("restricted", "gpt-3.5"));
    }

    #[test]
    fn empty_allowed_models_means_unrestricted() {
        let s = store();
        let mut g = UserGroup::new("open", 1.0);
        g.allowed_models = Some(vec![]);
        s.create(g, None).unwrap();
        assert!(s.allows_model("open", "gpt-4"));
        assert!(s.allows_model("open", "gpt-3.5"));
    }

    #[test]
    fn create_normalizes_empty_allowed_models() {
        let s = store();
        let mut g = UserGroup::new("normalized", 1.0);
        g.allowed_models = Some(vec![]);
        let saved = s.create(g, None).unwrap();
        assert!(saved.allowed_models.is_none());
        assert!(s.allows_model("normalized", "gpt-4"));
    }

    /// 白名单纯判据（客户出口共用）：None / 空 = 不限；非空时大小写不敏感。
    /// 历史上 channels.rs / model_manage.rs 各写过大小写敏感的 `==`，
    /// 与数据面 `allows_model` 口径分裂（2026-12 审计）。
    #[test]
    fn allow_list_allows_is_case_insensitive() {
        assert!(allow_list_allows(None, "anything"));
        let empty: Vec<String> = Vec::new();
        assert!(allow_list_allows(Some(&empty), "anything"));
        let list = vec!["GLM-4".to_string()];
        assert!(
            allow_list_allows(Some(&list), "glm-4"),
            "大小写变体必须命中（清单输出小写、白名单保留原始大小写）"
        );
        assert!(!allow_list_allows(Some(&list), "gpt-4o"));
    }

    /// `UserGroup::allows_model` 与纯函数同判据。
    #[test]
    fn group_allows_model_is_case_insensitive() {
        let mut g = UserGroup::new("vip", 1.0);
        g.allowed_models = Some(vec!["GLM-4".to_string()]);
        assert!(g.allows_model("glm-4"));
        assert!(!g.allows_model("gpt-4o"));
    }
}
