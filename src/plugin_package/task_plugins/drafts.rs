//! FileStore-backed **disabled draft** store for task plugin scripts.
//!
//! Imported or edited single-file task scripts land here as drafts. Drafts are
//! deliberately *not* plugin-center installs:
//!
//! - they are never listed in the executable `plugins` array of
//!   `/api/task-plugins` (only in `drafts`), so `resolve_enabled_plugin` can
//!   never resolve them and the scheduler never runs them;
//! - approval stays where it already lives: plugin-center sources, install
//!   approvals and signed/digest-verified artifacts (`center::check_approval`);
//! - every read re-parses the stored single-file script through
//!   `TaskPluginView::parse_script`, so a corrupt draft fails closed instead of
//!   being served as valid metadata.
//!
//! Key space (shared `FileStore`, no schema change):
//! - `plugin_task_draft:v1:<plugin-id>` → [`DraftRecord`].
//!
//! Secrets: a draft stores only the script (header + body). Task job values and
//! encrypted secrets live in [`super::store::TaskStore`] and are never copied
//! into drafts, exported content or API responses.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::types::{valid_slug, TaskPluginView, TaskRefusal};
use crate::storage::FileStore;

const DRAFT_PREFIX: &str = "plugin_task_draft:v1:";

fn draft_key(id: &str) -> String {
    format!("{DRAFT_PREFIX}{id}")
}

pub(crate) fn sha256_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// One imported/edited version of a draft task plugin. `raw_script` is the
/// canonical single-file script (`TaskPluginView::serialize_single_file`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DraftVersion {
    pub version: String,
    /// Draft-wide monotonic revision at the time this version was last saved.
    pub revision: u64,
    pub raw_script: String,
    pub sha256: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub updated_by: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DraftRecord {
    pub id: String,
    /// Monotonic revision of the whole draft (bumped on every import/edit/version change).
    pub revision: u64,
    pub active_version: String,
    pub versions: BTreeMap<String, DraftVersion>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub updated_by: String,
}

/// Version-level outcome of a draft write, used for HTTP 409 fencing.
#[derive(Debug, thiserror::Error)]
pub(crate) enum DraftError {
    #[error("{0}")]
    Input(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("task draft storage is unavailable")]
    Storage,
    #[error("task draft state is corrupt")]
    Corrupt,
}

impl From<TaskRefusal> for DraftError {
    fn from(value: TaskRefusal) -> Self {
        match value {
            TaskRefusal::Input(message) => DraftError::Input(message),
            TaskRefusal::NotFound(message) => DraftError::NotFound(message),
            TaskRefusal::Conflict(message) => DraftError::Conflict(message),
            TaskRefusal::Storage => DraftError::Storage,
            TaskRefusal::Corrupt => DraftError::Corrupt,
        }
    }
}

#[derive(Clone)]
pub(crate) struct TaskDraftStore {
    store: Arc<FileStore>,
}

impl TaskDraftStore {
    pub(crate) fn new(store: Arc<FileStore>) -> Self {
        Self { store }
    }

    pub(crate) fn list(&self) -> anyhow::Result<Vec<DraftRecord>> {
        let keys = self
            .store
            .list(DRAFT_PREFIX)
            .map_err(|_| anyhow::Error::from(DraftError::Storage))?;
        let mut records = Vec::new();
        for key in keys {
            let record = self
                .store
                .get::<DraftRecord>(&key)
                .map_err(|_| anyhow::Error::from(DraftError::Corrupt))?;
            if let Some(record) = record {
                // Re-validate the active script on every read: a draft whose
                // stored script no longer parses is corrupt, not valid metadata.
                if record.active_version_invalid() {
                    return Err(anyhow::Error::from(DraftError::Corrupt));
                }
                records.push(record);
            }
        }
        records.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(records)
    }

    pub(crate) fn get(&self, id: &str) -> anyhow::Result<Option<DraftRecord>> {
        if !valid_slug(id) {
            return Ok(None);
        }
        self.store
            .get::<DraftRecord>(&draft_key(id))
            .map_err(|_| anyhow::Error::from(DraftError::Corrupt))
    }

    /// Parse `raw_script` (reusing the task-plugin header validation) and
    /// upsert it as a disabled draft version. When `expected_id` is set the
    /// parsed header id must match (update path). `expected_revision` (when
    /// set) fences concurrent edits with a 409 conflict.
    pub(crate) fn save_script(
        &self,
        actor: &str,
        raw_script: &str,
        expected_id: Option<&str>,
        expected_revision: Option<u64>,
    ) -> anyhow::Result<DraftRecord> {
        let view = TaskPluginView::parse_script(raw_script).map_err(DraftError::Input)?;
        if let Some(expected_id) = expected_id {
            if view.id != expected_id {
                return Err(DraftError::Input(format!(
                    "脚本头部 id「{}」与目标草稿「{expected_id}」不一致",
                    view.id
                ))
                .into());
            }
        }
        let canonical = view.serialize_single_file();
        let sha = sha256_hex(&canonical);
        let id = view.id.clone();
        let version = view.version.clone();
        let now = crate::clock::now_ms();
        let actor = actor.to_string();
        // `FileStore::mutate` requires a `Send + 'static` closure on the SQLite
        // backend, so own the optional expected id instead of borrowing it.
        let expected_id = expected_id.map(str::to_string);
        let key = draft_key(&id);
        let record = self
            .store
            .mutate::<DraftRecord, _>(&key, move |existing| {
                if let Some(expected) = expected_revision {
                    match &existing {
                        Some(current) if current.revision != expected => {
                            return Err(DraftError::Conflict(
                                "草稿版本已变化，请刷新后重试".to_string(),
                            )
                            .into());
                        }
                        None if expected != 0 => {
                            return Err(DraftError::Conflict(
                                "草稿不存在或已被删除，请刷新后重试".to_string(),
                            )
                            .into());
                        }
                        _ => {}
                    }
                }
                let is_update = expected_id.is_some();
                if is_update && existing.is_none() {
                    return Err(DraftError::NotFound("草稿不存在".to_string()).into());
                }
                let mut record = existing.unwrap_or_else(|| DraftRecord {
                    id: id.clone(),
                    revision: 0,
                    active_version: version.clone(),
                    versions: BTreeMap::new(),
                    created_at: now,
                    updated_at: now,
                    updated_by: actor.clone(),
                });
                record.revision += 1;
                record.active_version = version.clone();
                record.updated_at = now;
                record.updated_by = actor.clone();
                match record.versions.get_mut(&version) {
                    Some(existing_version) => {
                        existing_version.raw_script = canonical.clone();
                        existing_version.sha256 = sha.clone();
                        existing_version.revision = record.revision;
                        existing_version.updated_at = now;
                        existing_version.updated_by = actor.clone();
                    }
                    None => {
                        record.versions.insert(
                            version.clone(),
                            DraftVersion {
                                version: version.clone(),
                                revision: record.revision,
                                raw_script: canonical.clone(),
                                sha256: sha.clone(),
                                created_at: now,
                                updated_at: now,
                                updated_by: actor.clone(),
                            },
                        );
                    }
                }
                Ok(record)
            })
            .map_err(|error| {
                if error.downcast_ref::<DraftError>().is_some() {
                    error
                } else {
                    anyhow::Error::from(DraftError::Storage)
                }
            })?;
        Ok(record)
    }

    pub(crate) fn activate_version(
        &self,
        actor: &str,
        id: &str,
        version: &str,
    ) -> anyhow::Result<DraftRecord> {
        if !valid_slug(id) {
            return Err(DraftError::NotFound("草稿不存在".to_string()).into());
        }
        let now = crate::clock::now_ms();
        let actor = actor.to_string();
        let version = version.to_string();
        let record = self
            .store
            .mutate::<DraftRecord, _>(&draft_key(id), move |existing| {
                let mut record =
                    existing.ok_or_else(|| DraftError::NotFound("草稿不存在".to_string()))?;
                if !record.versions.contains_key(&version) {
                    return Err(DraftError::NotFound(format!("草稿版本「{version}」不存在")).into());
                }
                if record.active_version != version {
                    record.revision += 1;
                    record.active_version = version;
                    record.updated_at = now;
                    record.updated_by = actor;
                }
                Ok(record)
            })
            .map_err(|error| {
                if error.downcast_ref::<DraftError>().is_some() {
                    error
                } else {
                    anyhow::Error::from(DraftError::Storage)
                }
            })?;
        Ok(record)
    }

    pub(crate) fn delete_version(
        &self,
        actor: &str,
        id: &str,
        version: &str,
    ) -> anyhow::Result<DraftRecord> {
        if !valid_slug(id) {
            return Err(DraftError::NotFound("草稿不存在".to_string()).into());
        }
        let now = crate::clock::now_ms();
        let actor = actor.to_string();
        let version = version.to_string();
        let record = self
            .store
            .mutate::<DraftRecord, _>(&draft_key(id), move |existing| {
                let mut record =
                    existing.ok_or_else(|| DraftError::NotFound("草稿不存在".to_string()))?;
                if !record.versions.contains_key(&version) {
                    return Err(DraftError::NotFound(format!("草稿版本「{version}」不存在")).into());
                }
                if record.versions.len() <= 1 {
                    return Err(DraftError::Conflict(
                        "不能删除草稿的最后一个版本；如需移除请删除整个草稿".to_string(),
                    )
                    .into());
                }
                record.versions.remove(&version);
                if record.active_version == version {
                    let next = record
                        .versions
                        .values()
                        .max_by(|a, b| {
                            a.updated_at
                                .cmp(&b.updated_at)
                                .then_with(|| a.version.cmp(&b.version))
                        })
                        .map(|entry| entry.version.clone())
                        .ok_or(DraftError::Corrupt)?;
                    record.active_version = next;
                }
                record.revision += 1;
                record.updated_at = now;
                record.updated_by = actor;
                Ok(record)
            })
            .map_err(|error| {
                if error.downcast_ref::<DraftError>().is_some() {
                    error
                } else {
                    anyhow::Error::from(DraftError::Storage)
                }
            })?;
        Ok(record)
    }

    /// Delete the whole draft. Returns `Ok(false)` when no draft exists.
    pub(crate) fn delete(&self, id: &str) -> anyhow::Result<bool> {
        if !valid_slug(id) {
            return Ok(false);
        }
        let key = draft_key(id);
        let existing = self
            .store
            .get::<DraftRecord>(&key)
            .map_err(|_| anyhow::Error::from(DraftError::Corrupt))?;
        if existing.is_none() {
            return Ok(false);
        }
        self.store
            .delete(&key)
            .map_err(|_| anyhow::Error::from(DraftError::Storage))?;
        Ok(true)
    }
}

impl DraftRecord {
    pub(crate) fn active_version_entry(&self) -> Option<&DraftVersion> {
        self.versions.get(&self.active_version)
    }

    fn active_version_invalid(&self) -> bool {
        match self.active_version_entry() {
            Some(entry) => TaskPluginView::parse_script(&entry.raw_script).is_err(),
            None => true,
        }
    }

    /// Re-parsed view of the active draft version (re-validates the header).
    pub(crate) fn active_view(&self) -> anyhow::Result<TaskPluginView> {
        let entry = self
            .active_version_entry()
            .ok_or_else(|| anyhow::Error::from(DraftError::Corrupt))?;
        TaskPluginView::parse_script(&entry.raw_script)
            .map_err(|_| anyhow::Error::from(DraftError::Corrupt))
    }
}

#[cfg(all(test, feature = "sqlite-kv"))]
mod tests {
    use super::*;

    const SCRIPT: &str = r#"/* @agent2api-task-plugin
{
  "id": "draft-a",
  "name": "草稿 A",
  "version": "%VERSION%",
  "defaultCron": "0 9 * * *",
  "permissions": { "domains": ["example.com"], "notify": false, "captcha": false },
  "fields": [ { "key": "account", "label": "账号", "type": "text", "required": true } ],
  "actions": [ { "id": "check", "label": "检测", "variant": "outline", "placement": "footer" } ],
  "statusFields": [ { "key": "state", "label": "状态" } ]
}
*/

export async function onSchedule(ctx) {
  ctx.log('ok');
  return { message: 'ok' };
}
"#;

    fn script(version: &str) -> String {
        SCRIPT.replace("%VERSION%", version)
    }

    fn store() -> (TaskDraftStore, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let file_store = FileStore::open(dir.path().to_path_buf()).unwrap();
        (TaskDraftStore::new(Arc::new(file_store)), dir)
    }

    #[test]
    fn import_creates_disabled_draft_with_versions_and_no_secrets() {
        let (drafts, _dir) = store();
        let record = drafts
            .save_script("admin", &script("0.1.0"), None, None)
            .unwrap();
        assert_eq!(record.id, "draft-a");
        assert_eq!(record.revision, 1);
        assert_eq!(record.active_version, "0.1.0");
        assert_eq!(record.versions.len(), 1);
        let entry = record.active_version_entry().unwrap();
        assert!(entry.raw_script.contains("@agent2api-task-plugin"));
        // Drafts live in their own key space and never write task-job/secrets keys.
        let keys = drafts.store.list("").unwrap();
        assert!(!keys.is_empty());
        assert!(keys
            .iter()
            .all(|key| key.starts_with("plugin_task_draft:v1:")));
        let listed = drafts.list().unwrap();
        assert_eq!(listed.len(), 1);
    }

    #[test]
    fn new_version_is_added_activated_and_old_version_kept() {
        let (drafts, _dir) = store();
        drafts
            .save_script("admin", &script("0.1.0"), None, None)
            .unwrap();
        let record = drafts
            .save_script("admin", &script("0.2.0"), None, None)
            .unwrap();
        assert_eq!(record.revision, 2);
        assert_eq!(record.active_version, "0.2.0");
        assert_eq!(record.versions.len(), 2);

        let activated = drafts
            .activate_version("admin", "draft-a", "0.1.0")
            .unwrap();
        assert_eq!(activated.active_version, "0.1.0");
        assert_eq!(activated.revision, 3);
    }

    #[test]
    fn update_rejects_mismatched_id_and_stale_revision() {
        let (drafts, _dir) = store();
        drafts
            .save_script("admin", &script("0.1.0"), None, None)
            .unwrap();
        let other = script("0.3.0").replace("draft-a", "draft-b");
        let error = drafts
            .save_script("admin", &other, Some("draft-a"), None)
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<DraftError>(),
            Some(DraftError::Input(_))
        ));
        let error = drafts
            .save_script("admin", &script("0.2.0"), Some("draft-a"), Some(99))
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<DraftError>(),
            Some(DraftError::Conflict(_))
        ));
    }

    #[test]
    fn delete_version_keeps_last_version_and_switches_active() {
        let (drafts, _dir) = store();
        drafts
            .save_script("admin", &script("0.1.0"), None, None)
            .unwrap();
        drafts
            .save_script("admin", &script("0.2.0"), None, None)
            .unwrap();
        let after = drafts.delete_version("admin", "draft-a", "0.2.0").unwrap();
        assert_eq!(after.active_version, "0.1.0");
        assert_eq!(after.versions.len(), 1);
        let error = drafts
            .delete_version("admin", "draft-a", "0.1.0")
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<DraftError>(),
            Some(DraftError::Conflict(_))
        ));
        assert!(drafts.delete("draft-a").unwrap());
        assert!(!drafts.delete("draft-a").unwrap());
    }

    #[test]
    fn parse_failure_is_rejected_and_never_stored() {
        let (drafts, _dir) = store();
        assert!(drafts
            .save_script("admin", "not a task plugin", None, None)
            .is_err());
        assert!(drafts.list().unwrap().is_empty());
    }
}
