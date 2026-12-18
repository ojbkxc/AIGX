//! Explicit, CAS-guarded resolution and rollback for duplicate price rows.
//!
//! Duplicate case variants are legacy rows keyed by distinct physical storage
//! keys (`price:Foo` vs `price:foo`). The catalog exits that are allowed to
//! reject ambiguity (`find_unique_price` / `delete_price`) must not be reused:
//! they would refuse to clean up the group. Every mutation here operates on
//! exact physical keys under the catalog write lock, never infers a winner and
//! is guarded by a SHA-256 snapshot of the complete raw rows.

use super::{ModelPrice, PricingStore};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;

use crate::log::AuditLogStore;

pub(crate) const ACTION_RESOLVE: &str = "price.conflict.resolve";
pub(crate) const ACTION_ROLLBACK: &str = "price.conflict.rollback";

const MAX_STORAGE_KEY_BYTES: usize = 512;
const MAX_REASON_BYTES: usize = 512;

/// Frontend `pricingNameKey`: trim then ASCII lowercase only.
pub(crate) fn pricing_name_key(name: &str) -> String {
    name.trim().to_ascii_lowercase()
}

pub(crate) fn valid_snapshot_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// One physical price row: storage key (the suffix after `price:`) plus the
/// complete raw `ModelPrice` payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct ConflictCandidate {
    pub(crate) storage_key: String,
    #[serde(flatten)]
    pub(crate) price: ModelPrice,
}

#[derive(Debug, Serialize)]
pub(crate) struct PriceConflictView {
    pub(crate) model_key: String,
    pub(crate) display_name: String,
    pub(crate) classification: &'static str,
    pub(crate) diff_fields: Vec<&'static str>,
    pub(crate) snapshot_sha256: String,
    pub(crate) candidates: Vec<ConflictCandidate>,
}

#[derive(Debug, Serialize)]
pub(crate) struct ResolvePriceConflictView {
    pub(crate) model_key: String,
    pub(crate) kept: ConflictCandidate,
    pub(crate) before: Vec<ConflictCandidate>,
    pub(crate) after: Vec<ConflictCandidate>,
    pub(crate) removed: Vec<ConflictCandidate>,
    pub(crate) audit_id: String,
    pub(crate) snapshot_sha256_after: String,
}

#[derive(Debug, Serialize)]
pub(crate) struct RollbackPriceConflictView {
    pub(crate) model_key: String,
    pub(crate) before: Vec<ConflictCandidate>,
    pub(crate) after: Vec<ConflictCandidate>,
    pub(crate) restored: Vec<ConflictCandidate>,
    pub(crate) audit_id: String,
}

#[derive(Debug)]
pub(crate) struct ConflictAudit {
    pub(crate) action: &'static str,
    pub(crate) target: String,
    pub(crate) before: Value,
    pub(crate) after: Value,
}

#[derive(Debug)]
pub(crate) enum PriceConflictError {
    Invalid(String),
    Conflict(String),
    Internal(anyhow::Error),
}

impl PriceConflictError {
    fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict(message.into())
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    fn internal(error: impl Into<anyhow::Error>) -> Self {
        Self::Internal(error.into())
    }
}

impl std::fmt::Display for PriceConflictError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Conflict(message) => f.write_str(message),
            Self::Internal(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for PriceConflictError {}

impl From<anyhow::Error> for PriceConflictError {
    fn from(error: anyhow::Error) -> Self {
        Self::Internal(error)
    }
}

#[derive(Debug, Deserialize)]
pub struct ResolvePriceConflictRequest {
    pub(crate) model: String,
    pub(crate) keep_model_name: String,
    pub(crate) expected_snapshot_sha256: String,
    #[serde(default)]
    pub(crate) reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RollbackPriceConflictRequest {
    pub(crate) audit_id: String,
    pub(crate) expected_snapshot_sha256: String,
    #[serde(default)]
    pub(crate) reason: Option<String>,
}

/// Shape stored in the resolve audit `after` payload and parsed back by
/// rollback. Extra keys (e.g. `reason`) are tolerated on parse.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct ResolveAuditAfter {
    pub(crate) kept_model_name: String,
    pub(crate) kept: ConflictCandidate,
    pub(crate) removed: Vec<ConflictCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

/// Validated evidence extracted from a `price.conflict.resolve` audit row.
#[derive(Debug, Clone)]
pub(crate) struct ResolveAuditRecord {
    pub(crate) model_key: String,
    pub(crate) kept: ConflictCandidate,
    pub(crate) removed: Vec<ConflictCandidate>,
}

fn valid_storage_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAX_STORAGE_KEY_BYTES && !key.chars().any(char::is_control)
}

fn normalize_reason(reason: Option<String>) -> Result<Option<String>, PriceConflictError> {
    match reason {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.len() > MAX_REASON_BYTES || trimmed.chars().any(char::is_control) {
                return Err(PriceConflictError::invalid(
                    "备注过长或包含控制字符（上限 512 字节）",
                ));
            }
            Ok(Some(trimmed))
        }
    }
}

/// Recursively sort JSON object keys so the same raw value always serializes
/// to the same bytes regardless of map insertion order.
fn canonical_value(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map.into_iter().collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(
                entries
                    .into_iter()
                    .map(|(key, value)| (key, canonical_value(value)))
                    .collect(),
            )
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonical_value).collect()),
        other => other,
    }
}

fn canonical_json(value: &Value) -> anyhow::Result<String> {
    serde_json::to_string(&canonical_value(value.clone())).map_err(anyhow::Error::from)
}

fn candidates_value(candidates: &[ConflictCandidate]) -> anyhow::Result<Value> {
    let mut sorted = candidates.to_vec();
    sorted.sort_by(|a, b| a.storage_key.cmp(&b.storage_key));
    serde_json::to_value(&sorted).map_err(anyhow::Error::from)
}

/// SHA-256 over the canonical JSON array of the complete raw rows sorted by
/// physical `storage_key`.
pub(crate) fn group_snapshot_sha256(candidates: &[ConflictCandidate]) -> anyhow::Result<String> {
    let value = candidates_value(candidates)?;
    let canonical = canonical_json(&value)?;
    Ok(format!("{:x}", Sha256::digest(canonical.as_bytes())))
}

fn collect_groups(
    prices: &HashMap<String, ModelPrice>,
) -> BTreeMap<String, Vec<ConflictCandidate>> {
    let mut groups: BTreeMap<String, Vec<ConflictCandidate>> = BTreeMap::new();
    for (storage_key, price) in prices {
        let key = pricing_name_key(&price.model_name);
        groups.entry(key).or_default().push(ConflictCandidate {
            storage_key: storage_key.clone(),
            price: price.clone(),
        });
    }
    for candidates in groups.values_mut() {
        candidates.sort_by(|a, b| a.storage_key.cmp(&b.storage_key));
    }
    groups
}

fn visible_diff_fields(candidates: &[ConflictCandidate]) -> Vec<&'static str> {
    let Some(first) = candidates.first() else {
        return Vec::new();
    };
    let reference = &first.price;
    let all =
        |predicate: &dyn Fn(&ModelPrice) -> bool| candidates.iter().all(|c| predicate(&c.price));
    let mut diff = Vec::new();
    if !all(&|p| p.input_price == reference.input_price) {
        diff.push("input_price");
    }
    if !all(&|p| p.output_price == reference.output_price) {
        diff.push("output_price");
    }
    if !all(&|p| p.cache_price == reference.cache_price) {
        diff.push("cache_price");
    }
    if !all(&|p| p.count_price == reference.count_price) {
        diff.push("count_price");
    }
    if !all(&|p| p.price_type == reference.price_type) {
        diff.push("price_type");
    }
    if !all(&|p| p.listed == reference.listed) {
        diff.push("listed");
    }
    diff
}

fn build_conflict_view(
    model_key: String,
    candidates: Vec<ConflictCandidate>,
) -> anyhow::Result<PriceConflictView> {
    let diff_fields = visible_diff_fields(&candidates);
    let classification = if diff_fields.is_empty() {
        "same"
    } else {
        "different"
    };
    let display_name = candidates
        .first()
        .map(|candidate| candidate.price.model_name.clone())
        .unwrap_or_default();
    let snapshot_sha256 = group_snapshot_sha256(&candidates)?;
    Ok(PriceConflictView {
        model_key,
        display_name,
        classification,
        diff_fields,
        snapshot_sha256,
        candidates,
    })
}

/// Parse and validate the `after` payload of a resolve audit row without
/// touching the catalog. Mismatched actions/targets or cross-group rows are
/// rejected so rollback can only replay the exact recorded group.
pub(crate) fn parse_resolve_audit(
    action: &str,
    target: &str,
    after_json: Option<&str>,
) -> Result<ResolveAuditRecord, PriceConflictError> {
    if action != ACTION_RESOLVE {
        return Err(PriceConflictError::conflict(
            "审计记录不是冲突售价解析操作，不能用于回退",
        ));
    }
    let model_key = pricing_name_key(target);
    if model_key.is_empty() || model_key != target {
        return Err(PriceConflictError::conflict(
            "审计记录的目标不是规范模型键，不能用于回退",
        ));
    }
    let raw = after_json
        .ok_or_else(|| PriceConflictError::conflict("审计记录缺少解析结果，不能用于回退"))?;
    let after: ResolveAuditAfter = serde_json::from_str(raw)
        .map_err(|_| PriceConflictError::conflict("审计记录的解析结果无效，不能用于回退"))?;
    let kept = after.kept;
    if !valid_storage_key(&kept.storage_key)
        || kept.price.model_name != after.kept_model_name
        || pricing_name_key(&kept.price.model_name) != model_key
    {
        return Err(PriceConflictError::conflict(
            "审计记录的保留项与目标模型不一致，不能用于回退",
        ));
    }
    if after.removed.is_empty() {
        return Err(PriceConflictError::conflict(
            "审计记录没有记录被删除的重复项，不能用于回退",
        ));
    }
    let mut removed = after.removed;
    removed.sort_by(|a, b| a.storage_key.cmp(&b.storage_key));
    let mut seen = std::collections::HashSet::new();
    seen.insert(kept.storage_key.as_str());
    for candidate in &removed {
        if !valid_storage_key(&candidate.storage_key)
            || !seen.insert(candidate.storage_key.as_str())
            || pricing_name_key(&candidate.price.model_name) != model_key
        {
            return Err(PriceConflictError::conflict(
                "审计记录包含重复或越界的待恢复项，不能用于回退",
            ));
        }
    }
    Ok(ResolveAuditRecord {
        model_key,
        kept,
        removed,
    })
}

impl PricingStore {
    /// Read every group (>=2 raw rows) sharing the frontend `pricingNameKey`.
    /// Pure read: never guesses a winner or mutates storage.
    pub(crate) fn list_price_conflicts(&self) -> anyhow::Result<Vec<PriceConflictView>> {
        let prices = self.prices.read();
        anyhow::ensure!(
            self.price_catalog_loaded.load(Ordering::Relaxed),
            "定价目录未成功加载"
        );
        let mut conflicts = Vec::new();
        for (model_key, candidates) in collect_groups(&prices) {
            if candidates.len() < 2 {
                continue;
            }
            conflicts.push(build_conflict_view(model_key, candidates)?);
        }
        Ok(conflicts)
    }

    /// Resolve one conflict group under the catalog write lock: CAS on the
    /// complete raw group snapshot, explicit exact `keep_model_name`, exact
    /// physical-key deletion of every other row, and a mandatory audit write.
    ///
    /// The audit writer runs while the write lock is held. If it fails, all
    /// store and in-memory deletions are reverted before returning the error
    /// (fail closed: no row is removed without a durable audit).
    pub(crate) fn resolve_price_conflict<F>(
        &self,
        request: ResolvePriceConflictRequest,
        write_audit: F,
    ) -> Result<ResolvePriceConflictView, PriceConflictError>
    where
        F: FnOnce(ConflictAudit) -> anyhow::Result<String>,
    {
        let model_key = pricing_name_key(&request.model);
        if model_key.is_empty() {
            return Err(PriceConflictError::invalid("model 不能为空"));
        }
        if request.keep_model_name.is_empty() {
            return Err(PriceConflictError::invalid("keep_model_name 不能为空"));
        }
        if !valid_snapshot_sha256(&request.expected_snapshot_sha256) {
            return Err(PriceConflictError::invalid(
                "expected_snapshot_sha256 必须是 64 位十六进制 SHA-256",
            ));
        }
        let reason = normalize_reason(request.reason)?;

        let mut prices = self.prices.write();
        if !self.price_catalog_loaded.load(Ordering::Relaxed) {
            return Err(PriceConflictError::internal(anyhow::anyhow!(
                "定价目录未成功加载"
            )));
        }
        let before = collect_groups(&prices)
            .remove(&model_key)
            .unwrap_or_default();
        if before.len() < 2 {
            return Err(PriceConflictError::conflict(
                "当前同名定价组不存在多个冲突记录，请刷新后核对",
            ));
        }
        let before_sha = group_snapshot_sha256(&before)?;
        if !before_sha.eq_ignore_ascii_case(&request.expected_snapshot_sha256) {
            return Err(PriceConflictError::conflict(
                "冲突组快照已变化，请刷新后重新核对",
            ));
        }
        let mut matching = before
            .iter()
            .filter(|candidate| candidate.price.model_name == request.keep_model_name);
        let kept = matching.next().cloned();
        let ambiguous = matching.next().is_some();
        let kept = match kept {
            Some(kept) if !ambiguous => kept,
            _ => {
                return Err(PriceConflictError::conflict(
                    "keep_model_name 必须精确且唯一匹配组内一条记录，不能猜价",
                ))
            }
        };
        let removed: Vec<ConflictCandidate> = before
            .iter()
            .filter(|candidate| candidate.storage_key != kept.storage_key)
            .cloned()
            .collect();
        if removed.is_empty() {
            return Err(PriceConflictError::conflict("该组没有需要删除的重复记录"));
        }

        let before_value = candidates_value(&before)?;
        let after_doc = ResolveAuditAfter {
            kept_model_name: kept.price.model_name.clone(),
            kept: kept.clone(),
            removed: removed.clone(),
            reason,
        };
        let after_value = serde_json::to_value(&after_doc).map_err(anyhow::Error::from)?;
        let snapshot_sha256_after = group_snapshot_sha256(std::slice::from_ref(&kept))?;

        let mut deleted: Vec<&ConflictCandidate> = Vec::with_capacity(removed.len());
        for candidate in &removed {
            match self
                .store
                .delete(&format!("price:{}", candidate.storage_key))
            {
                Ok(()) => deleted.push(candidate),
                Err(error) => {
                    for previous in &deleted {
                        let _ = self
                            .store
                            .put(&format!("price:{}", previous.storage_key), &previous.price);
                    }
                    return Err(PriceConflictError::internal(anyhow::anyhow!(
                        "删除冲突定价记录失败，未保留任何删除：{error}"
                    )));
                }
            }
        }
        for candidate in &removed {
            prices.remove(&candidate.storage_key);
        }

        let audit = write_audit(ConflictAudit {
            action: ACTION_RESOLVE,
            target: model_key.clone(),
            before: before_value,
            after: after_value,
        });
        let audit_id = match audit {
            Ok(audit_id) => audit_id,
            Err(error) => {
                let mut restore_error: Option<anyhow::Error> = None;
                for candidate in &removed {
                    if let Err(restore) = self.store.put(
                        &format!("price:{}", candidate.storage_key),
                        &candidate.price,
                    ) {
                        restore_error = Some(restore);
                    }
                }
                for candidate in &removed {
                    prices.insert(candidate.storage_key.clone(), candidate.price.clone());
                }
                return Err(PriceConflictError::internal(match restore_error {
                    None => anyhow::anyhow!("写入冲突解析审计失败，已回滚删除：{error}"),
                    Some(restore) => {
                        anyhow::anyhow!("写入冲突解析审计失败且回滚失败：{error}; {restore}")
                    }
                }));
            }
        };

        Ok(ResolvePriceConflictView {
            model_key,
            kept: kept.clone(),
            before,
            after: vec![kept],
            removed,
            audit_id,
            snapshot_sha256_after,
        })
    }

    /// Revert one resolved conflict under the catalog write lock. The current
    /// group must match the caller's CAS snapshot and be exactly the kept row
    /// recorded in the resolve audit; removed physical keys must be free.
    pub(crate) fn rollback_price_conflict<F>(
        &self,
        request: RollbackPriceConflictRequest,
        audit: ResolveAuditRecord,
        write_audit: F,
    ) -> Result<RollbackPriceConflictView, PriceConflictError>
    where
        F: FnOnce(ConflictAudit) -> anyhow::Result<String>,
    {
        if request.audit_id.trim().is_empty() {
            return Err(PriceConflictError::invalid("audit_id 不能为空"));
        }
        if !valid_snapshot_sha256(&request.expected_snapshot_sha256) {
            return Err(PriceConflictError::invalid(
                "expected_snapshot_sha256 必须是 64 位十六进制 SHA-256",
            ));
        }
        let reason = normalize_reason(request.reason)?;

        let mut prices = self.prices.write();
        if !self.price_catalog_loaded.load(Ordering::Relaxed) {
            return Err(PriceConflictError::internal(anyhow::anyhow!(
                "定价目录未成功加载"
            )));
        }
        let current = collect_groups(&prices)
            .remove(&audit.model_key)
            .unwrap_or_default();
        let current_sha = group_snapshot_sha256(&current)?;
        if !current_sha.eq_ignore_ascii_case(&request.expected_snapshot_sha256) {
            return Err(PriceConflictError::conflict(
                "当前冲突组快照与预期不一致，不能回退",
            ));
        }
        if current.len() != 1 || current[0] != audit.kept {
            return Err(PriceConflictError::conflict(
                "当前同名定价状态与解析审计不一致，不能回退",
            ));
        }
        for candidate in &audit.removed {
            if prices.contains_key(&candidate.storage_key) {
                return Err(PriceConflictError::conflict(
                    "待恢复的物理定价记录已存在，不能覆盖",
                ));
            }
        }

        let mut after: Vec<ConflictCandidate> = current.clone();
        after.extend(audit.removed.iter().cloned());
        after.sort_by(|a, b| a.storage_key.cmp(&b.storage_key));
        let before_value = candidates_value(&current)?;
        let after_value = candidates_value(&after)?;
        let audit_before = serde_json::json!({
            "candidates": before_value,
            "reason": reason.clone(),
        });
        let audit_after = serde_json::json!({
            "candidates": after_value,
            "reason": reason,
        });

        let mut restored: Vec<&ConflictCandidate> = Vec::with_capacity(audit.removed.len());
        for candidate in &audit.removed {
            match self.store.put(
                &format!("price:{}", candidate.storage_key),
                &candidate.price,
            ) {
                Ok(()) => restored.push(candidate),
                Err(error) => {
                    for previous in &restored {
                        let _ = self
                            .store
                            .delete(&format!("price:{}", previous.storage_key));
                    }
                    return Err(PriceConflictError::internal(anyhow::anyhow!(
                        "恢复冲突定价记录失败，未保留任何恢复：{error}"
                    )));
                }
            }
        }
        for candidate in &audit.removed {
            prices.insert(candidate.storage_key.clone(), candidate.price.clone());
        }

        let written = write_audit(ConflictAudit {
            action: ACTION_ROLLBACK,
            target: audit.model_key.clone(),
            before: audit_before,
            after: audit_after,
        });
        let audit_id = match written {
            Ok(audit_id) => audit_id,
            Err(error) => {
                let mut revert_error: Option<anyhow::Error> = None;
                for candidate in &audit.removed {
                    if let Err(revert) = self
                        .store
                        .delete(&format!("price:{}", candidate.storage_key))
                    {
                        revert_error = Some(revert);
                    }
                    prices.remove(&candidate.storage_key);
                }
                return Err(PriceConflictError::internal(match revert_error {
                    None => anyhow::anyhow!("写入冲突回退审计失败，已撤销恢复：{error}"),
                    Some(revert) => {
                        anyhow::anyhow!("写入冲突回退审计失败且撤销恢复失败：{error}; {revert}")
                    }
                }));
            }
        };

        Ok(RollbackPriceConflictView {
            model_key: audit.model_key,
            before: current,
            after: after.clone(),
            restored: audit.removed,
            audit_id,
        })
    }
}

/// Handler-side helper: persist a conflict audit row and return its id. A
/// write failure propagates as `Err` so the catalog mutation is rolled back.
pub(crate) fn write_conflict_audit(
    audits: &AuditLogStore,
    admin_id: &str,
    audit: ConflictAudit,
) -> anyhow::Result<String> {
    let mut entry = crate::log::AuditLog::new(admin_id, audit.action, audit.target);
    entry.before = Some(serde_json::to_string(&audit.before)?);
    entry.after = Some(serde_json::to_string(&audit.after)?);
    let saved = audits.add(entry)?;
    Ok(saved.id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pricing::{MIGRATION_FLAG_KEY, PRICING_SEEDED_KEY};
    use crate::storage::FileStore;
    use std::sync::Arc;
    use tempfile::TempDir;

    fn seeded_store(rows: &[(&str, ModelPrice)]) -> PricingStore {
        let store = Arc::new(FileStore::new(TempDir::new().unwrap().path().to_path_buf()));
        store.put(PRICING_SEEDED_KEY, &true).unwrap();
        store.put(MIGRATION_FLAG_KEY, &true).unwrap();
        for (key, price) in rows {
            store.put(&format!("price:{key}"), price).unwrap();
        }
        PricingStore::new(store)
    }

    fn price(name: &str, input: f64, output: f64) -> ModelPrice {
        let mut value = ModelPrice::new(name, input, output);
        value.created_at = 1_700_000_000;
        value.updated_at = 1_700_000_100;
        value
    }

    fn write_ok(
        sink: Arc<std::sync::Mutex<Vec<ConflictAudit>>>,
    ) -> impl FnOnce(ConflictAudit) -> anyhow::Result<String> {
        move |audit| {
            sink.lock().unwrap().push(audit);
            Ok("audit-1".to_string())
        }
    }

    #[test]
    fn lists_case_conflict_groups_with_classification_diff_and_snapshot() {
        let mut same_a = price("Foo", 10.0, 20.0);
        same_a.official_input_price = Some(9.0);
        let mut same_b = price("foo", 10.0, 20.0);
        same_b.official_input_price = Some(8.5);
        same_b.updated_at += 5;
        let mut diff_b = price("bar ", 4.0, 8.0);
        diff_b.listed = false;
        let store = seeded_store(&[
            ("Foo", same_a.clone()),
            ("foo", same_b.clone()),
            ("Bar", price("Bar", 1.0, 2.0)),
            ("bar ", diff_b.clone()),
            ("solo", price("solo", 1.0, 2.0)),
        ]);
        let conflicts = store.list_price_conflicts().unwrap();
        assert_eq!(conflicts.len(), 2);
        let foo = conflicts
            .iter()
            .find(|group| group.model_key == "foo")
            .unwrap();
        assert_eq!(foo.display_name, "Foo");
        assert_eq!(foo.classification, "same");
        assert!(foo.diff_fields.is_empty());
        assert_eq!(
            foo.candidates
                .iter()
                .map(|candidate| candidate.storage_key.as_str())
                .collect::<Vec<_>>(),
            vec!["Foo", "foo"]
        );
        assert_eq!(
            foo.snapshot_sha256,
            group_snapshot_sha256(&[
                ConflictCandidate {
                    storage_key: "Foo".into(),
                    price: same_a,
                },
                ConflictCandidate {
                    storage_key: "foo".into(),
                    price: same_b,
                },
            ])
            .unwrap()
        );
        let bar = conflicts
            .iter()
            .find(|group| group.model_key == "bar")
            .unwrap();
        // Storage keys sort "Bar" before "bar " (ASCII 'B' < 'b').
        assert_eq!(bar.display_name, "Bar");
        assert_eq!(bar.classification, "different");
        assert_eq!(
            bar.diff_fields,
            vec!["input_price", "output_price", "listed"]
        );
        assert_eq!(bar.candidates.len(), 2);
        assert_ne!(bar.snapshot_sha256, foo.snapshot_sha256);
    }

    #[test]
    fn resolve_requires_cas_exact_keep_and_only_deletes_its_group() {
        let store = seeded_store(&[
            ("Foo", price("Foo", 10.0, 20.0)),
            ("foo", price("foo", 12.0, 24.0)),
            ("Foobar", price("Foobar", 1.0, 2.0)),
            ("foobar", price("foobar", 1.0, 2.0)),
        ]);
        let conflicts = store.list_price_conflicts().unwrap();
        let foo = conflicts
            .iter()
            .find(|group| group.model_key == "foo")
            .unwrap();
        let original_sha = foo.snapshot_sha256.clone();

        let wrong_sha = store.resolve_price_conflict(
            ResolvePriceConflictRequest {
                model: "Foo".into(),
                keep_model_name: "Foo".into(),
                expected_snapshot_sha256: "0".repeat(64),
                reason: None,
            },
            |_| -> anyhow::Result<String> { panic!("audit must not run on CAS failure") },
        );
        assert!(matches!(wrong_sha, Err(PriceConflictError::Conflict(_))));
        assert_eq!(store.list_price_conflicts().unwrap().len(), 2);

        for keep in ["FOO", "Foo ", "missing"] {
            let error = store.resolve_price_conflict(
                ResolvePriceConflictRequest {
                    model: "foo".into(),
                    keep_model_name: keep.into(),
                    expected_snapshot_sha256: original_sha.clone(),
                    reason: None,
                },
                |_| -> anyhow::Result<String> { panic!("audit must not run on keep mismatch") },
            );
            assert!(
                matches!(error, Err(PriceConflictError::Conflict(_))),
                "{keep}"
            );
            assert_eq!(store.list_price_conflicts().unwrap().len(), 2);
        }

        let audits = Arc::new(std::sync::Mutex::new(Vec::new()));
        let resolved = store
            .resolve_price_conflict(
                ResolvePriceConflictRequest {
                    model: "foo".into(),
                    keep_model_name: "Foo".into(),
                    expected_snapshot_sha256: original_sha.clone(),
                    reason: Some("  keep canonical casing  ".into()),
                },
                write_ok(audits.clone()),
            )
            .unwrap();
        assert_eq!(resolved.model_key, "foo");
        assert_eq!(resolved.kept.storage_key, "Foo");
        assert_eq!(resolved.before.len(), 2);
        assert_eq!(resolved.after.len(), 1);
        assert_eq!(resolved.removed.len(), 1);
        assert_eq!(resolved.removed[0].storage_key, "foo");
        assert_eq!(resolved.audit_id, "audit-1");
        assert_eq!(
            resolved.snapshot_sha256_after,
            group_snapshot_sha256(std::slice::from_ref(&resolved.kept)).unwrap()
        );
        assert_eq!(store.get_price("Foo").unwrap().input_price, 10.0);

        // The physical duplicate row is gone; the untouched "Foobar" group
        // still has both of its rows.
        let stored_keys: Vec<String> = store.store.list("price:").unwrap().into_iter().collect();
        assert!(stored_keys.iter().any(|key| key == "price:Foo"));
        assert!(!stored_keys.iter().any(|key| key == "price:foo"));
        assert_eq!(
            store
                .list_price_conflicts()
                .unwrap()
                .iter()
                .map(|group| group.model_key.as_str())
                .collect::<Vec<_>>(),
            vec!["foobar"]
        );

        let audits = audits.lock().unwrap();
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].action, ACTION_RESOLVE);
        assert_eq!(audits[0].target, "foo");
        assert_eq!(audits[0].before.as_array().unwrap().len(), 2);
        assert_eq!(audits[0].after["kept_model_name"], "Foo");
        assert_eq!(audits[0].after["kept"]["storage_key"], "Foo");
        assert_eq!(audits[0].after["removed"][0]["storage_key"], "foo");
        assert_eq!(audits[0].after["reason"], "keep canonical casing");

        // A second resolve against the stale snapshot is rejected.
        let stale = store.resolve_price_conflict(
            ResolvePriceConflictRequest {
                model: "foo".into(),
                keep_model_name: "Foo".into(),
                expected_snapshot_sha256: original_sha,
                reason: None,
            },
            |_| -> anyhow::Result<String> { panic!("stale resolve must not audit") },
        );
        assert!(matches!(stale, Err(PriceConflictError::Conflict(_))));
    }

    #[test]
    fn resolve_is_fail_closed_when_audit_write_fails() {
        let store = seeded_store(&[
            ("Foo", price("Foo", 10.0, 20.0)),
            ("foo", price("foo", 12.0, 24.0)),
        ]);
        let sha = store.list_price_conflicts().unwrap()[0]
            .snapshot_sha256
            .clone();
        let error = store.resolve_price_conflict(
            ResolvePriceConflictRequest {
                model: "foo".into(),
                keep_model_name: "Foo".into(),
                expected_snapshot_sha256: sha,
                reason: None,
            },
            |_| Err(anyhow::anyhow!("audit storage unavailable")),
        );
        assert!(matches!(error, Err(PriceConflictError::Internal(_))));
        // Both raw rows remain persisted and visible to conflict detection.
        let keys = store.store.list("price:").unwrap();
        assert!(keys.iter().any(|key| key == "price:Foo"));
        assert!(keys.iter().any(|key| key == "price:foo"));
        let conflicts = store.list_price_conflicts().unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].candidates.len(), 2);
        // Reloading from disk also sees both rows with original values.
        store.load().unwrap();
        assert_eq!(store.list_price_conflicts().unwrap()[0].candidates.len(), 2);
    }

    #[test]
    fn rollback_restores_exact_rows_only_with_matching_cas_and_audit() {
        let store = seeded_store(&[
            ("Foo", price("Foo", 10.0, 20.0)),
            ("foo", price("foo", 12.0, 24.0)),
        ]);
        let original = store.list_price_conflicts().unwrap().remove(0);
        let original_sha = original.snapshot_sha256.clone();
        let audits = Arc::new(std::sync::Mutex::new(Vec::new()));
        let resolved = store
            .resolve_price_conflict(
                ResolvePriceConflictRequest {
                    model: "foo".into(),
                    keep_model_name: "Foo".into(),
                    expected_snapshot_sha256: original_sha.clone(),
                    reason: None,
                },
                write_ok(audits.clone()),
            )
            .unwrap();
        let resolve_audit = audits.lock().unwrap().remove(0);
        let after_json = serde_json::to_string(&resolve_audit.after).unwrap();
        let record = parse_resolve_audit(
            resolve_audit.action,
            &resolve_audit.target,
            Some(&after_json),
        )
        .unwrap();

        // Wrong current snapshot -> 409 and no write.
        let wrong = store.rollback_price_conflict(
            RollbackPriceConflictRequest {
                audit_id: resolved.audit_id.clone(),
                expected_snapshot_sha256: original_sha.clone(),
                reason: None,
            },
            record.clone(),
            |_| -> anyhow::Result<String> { panic!("rollback must not audit on CAS failure") },
        );
        assert!(matches!(wrong, Err(PriceConflictError::Conflict(_))));
        assert!(store
            .store
            .get::<ModelPrice>("price:foo")
            .unwrap()
            .is_none());

        // Tampered kept row -> current SHA differs from snapshot_sha256_after.
        let mut changed = resolved.kept.clone();
        changed.price.input_price = 99.0;
        store.store.put("price:Foo", &changed.price).unwrap();
        store.load().unwrap();
        let tampered = store.rollback_price_conflict(
            RollbackPriceConflictRequest {
                audit_id: resolved.audit_id.clone(),
                expected_snapshot_sha256: resolved.snapshot_sha256_after.clone(),
                reason: None,
            },
            record.clone(),
            |_| -> anyhow::Result<String> { panic!("rollback must not audit on tamper") },
        );
        assert!(matches!(tampered, Err(PriceConflictError::Conflict(_))));
        // Restore the kept row for the successful rollback path.
        store.store.put("price:Foo", &resolved.kept.price).unwrap();
        store.load().unwrap();

        // Another row occupying a removed physical key (even for a different
        // model identity) must block the rollback without being overwritten.
        store
            .store
            .put("price:foo", &price("Other", 1.0, 2.0))
            .unwrap();
        store.load().unwrap();
        let occupied = store.rollback_price_conflict(
            RollbackPriceConflictRequest {
                audit_id: resolved.audit_id.clone(),
                expected_snapshot_sha256: resolved.snapshot_sha256_after.clone(),
                reason: None,
            },
            record.clone(),
            |_| -> anyhow::Result<String> { panic!("rollback must not audit when key exists") },
        );
        assert!(matches!(occupied, Err(PriceConflictError::Conflict(_))));
        assert_eq!(
            store
                .store
                .get::<ModelPrice>("price:foo")
                .unwrap()
                .unwrap()
                .input_price,
            1.0
        );
        store.store.delete("price:foo").unwrap();
        store.load().unwrap();

        let rollback_audits = Arc::new(std::sync::Mutex::new(Vec::new()));
        let rolled = store
            .rollback_price_conflict(
                RollbackPriceConflictRequest {
                    audit_id: resolved.audit_id.clone(),
                    expected_snapshot_sha256: resolved.snapshot_sha256_after.clone(),
                    reason: Some("restore audit".into()),
                },
                record,
                write_ok(rollback_audits.clone()),
            )
            .unwrap();
        assert_eq!(rolled.model_key, "foo");
        assert_eq!(rolled.before.len(), 1);
        assert_eq!(rolled.before[0].storage_key, "Foo");
        assert_eq!(rolled.restored.len(), 1);
        assert_eq!(rolled.restored[0].storage_key, "foo");
        assert_eq!(rolled.restored[0].price, original.candidates[1].price);
        assert_eq!(rolled.after.len(), 2);
        assert_eq!(rolled.audit_id, "audit-1");

        // Both physical rows and all raw fields (timestamps, official prices)
        // are restored, and the group snapshot returns to the original value.
        let conflicts_after_rollback = store.list_price_conflicts().unwrap();
        assert_eq!(conflicts_after_rollback.len(), 1);
        assert_eq!(conflicts_after_rollback[0].snapshot_sha256, original_sha);
        assert_eq!(conflicts_after_rollback[0].candidates.len(), 2);

        let audits = rollback_audits.lock().unwrap();
        assert_eq!(audits.len(), 1);
        assert_eq!(audits[0].action, ACTION_ROLLBACK);
        assert_eq!(audits[0].target, "foo");
        assert_eq!(audits[0].before["candidates"].as_array().unwrap().len(), 1);
        assert_eq!(audits[0].after["candidates"].as_array().unwrap().len(), 2);
        assert_eq!(audits[0].after["reason"], "restore audit");
    }

    #[test]
    fn rollback_is_fail_closed_when_audit_write_fails() {
        let store = seeded_store(&[
            ("Foo", price("Foo", 10.0, 20.0)),
            ("foo", price("foo", 12.0, 24.0)),
        ]);
        let original_sha = store.list_price_conflicts().unwrap()[0]
            .snapshot_sha256
            .clone();
        let resolved = store
            .resolve_price_conflict(
                ResolvePriceConflictRequest {
                    model: "foo".into(),
                    keep_model_name: "Foo".into(),
                    expected_snapshot_sha256: original_sha,
                    reason: None,
                },
                write_ok(Arc::new(std::sync::Mutex::new(Vec::new()))),
            )
            .unwrap();
        let record = ResolveAuditRecord {
            model_key: "foo".into(),
            kept: resolved.kept.clone(),
            removed: resolved.removed.clone(),
        };
        let error = store.rollback_price_conflict(
            RollbackPriceConflictRequest {
                audit_id: resolved.audit_id.clone(),
                expected_snapshot_sha256: resolved.snapshot_sha256_after.clone(),
                reason: None,
            },
            record,
            |_| Err(anyhow::anyhow!("audit unavailable")),
        );
        assert!(matches!(error, Err(PriceConflictError::Internal(_))));
        assert!(store
            .store
            .get::<ModelPrice>("price:foo")
            .unwrap()
            .is_none());
        assert!(store
            .store
            .get::<ModelPrice>("price:Foo")
            .unwrap()
            .is_some());
    }

    #[test]
    fn parse_resolve_audit_rejects_wrong_action_target_and_cross_group_rows() {
        let kept = ConflictCandidate {
            storage_key: "Foo".into(),
            price: price("Foo", 1.0, 2.0),
        };
        let removed = vec![ConflictCandidate {
            storage_key: "foo".into(),
            price: price("foo", 1.0, 2.0),
        }];
        let valid = ResolveAuditAfter {
            kept_model_name: "Foo".into(),
            kept: kept.clone(),
            removed: removed.clone(),
            reason: None,
        };
        let raw = serde_json::to_string(&valid).unwrap();
        assert!(parse_resolve_audit(ACTION_RESOLVE, "foo", Some(&raw)).is_ok());
        assert!(parse_resolve_audit("price.remove", "foo", Some(&raw)).is_err());
        assert!(parse_resolve_audit(ACTION_RESOLVE, "Foo", Some(&raw)).is_err());
        assert!(parse_resolve_audit(ACTION_RESOLVE, "other", Some(&raw)).is_err());
        assert!(parse_resolve_audit(ACTION_RESOLVE, "foo", None).is_err());

        let mut wrong_name = valid;
        wrong_name.kept_model_name = "FOO".into();
        assert!(parse_resolve_audit(
            ACTION_RESOLVE,
            "foo",
            Some(&serde_json::to_string(&wrong_name).unwrap())
        )
        .is_err());

        let mut cross_group = removed;
        cross_group[0].price.model_name = "bar".into();
        let bad = ResolveAuditAfter {
            kept_model_name: "Foo".into(),
            kept,
            removed: cross_group,
            reason: None,
        };
        assert!(parse_resolve_audit(
            ACTION_RESOLVE,
            "foo",
            Some(&serde_json::to_string(&bad).unwrap())
        )
        .is_err());

        let empty = ResolveAuditAfter {
            kept_model_name: "Foo".into(),
            kept: ConflictCandidate {
                storage_key: "Foo".into(),
                price: price("Foo", 1.0, 2.0),
            },
            removed: Vec::new(),
            reason: None,
        };
        assert!(parse_resolve_audit(
            ACTION_RESOLVE,
            "foo",
            Some(&serde_json::to_string(&empty).unwrap())
        )
        .is_err());
    }
}
