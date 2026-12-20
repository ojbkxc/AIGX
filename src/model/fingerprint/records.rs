//! 模型行为指纹探测结果的持久化存储（写入 AIGX FileStore KV）。
//!
//! 移植自 Agent2API v3.7.4（`ba2afa31f8b6f81df4b37682f774e7399563aa49`）
//! `server/src/server/core/fingerprint/records.rs`，存储载体由本地 SQLite `kv`
//! 表改为 AIGX 统一的 FileStore（SQLite/PG/JSON 三后端），语义保持一致：
//!
//!   1. 探测完成后将结果固化，刷新页面或重启服务后依然保留展示；
//!   2. 再次手动探测成功时，新结果覆盖并更新同一 `(provider, model)` 的旧标记；
//!   3. 拒绝写入 `error` 等失败态，确保探测失败、超时或取消时不会清除或冲掉已有标记；
//!   4. 记录生成该标记时的 `bank_built_at`，参考库更新后前端可据此温和提示过期而不丢弃旧标记。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::storage::FileStore;

const RECORDS_KEY: &str = "model_fingerprint_records";

const ALLOWED_VERDICTS: &[&str] = &[
    "match",
    "mismatch",
    "drift",
    "blind",
    "not_model",
    "unscorable",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedFingerprintRecord {
    pub provider: String,
    pub model: String,
    pub verdict: String,
    #[serde(default)]
    pub top_model: String,
    #[serde(default)]
    pub probability: Option<f64>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub reference_model: Option<String>,
    #[serde(default)]
    pub bank_built_at: String,
    #[serde(default)]
    pub updated_at_ms: i64,
}

/// 记录写入/删除失败：校验错误与存储错误分开，HTTP 层据此映射 400 / 500。
#[derive(Debug)]
pub enum RecordError {
    Invalid(String),
    Storage(String),
}

impl std::fmt::Display for RecordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Storage(message) => f.write_str(message),
        }
    }
}

fn record_key(provider: &str, model: &str) -> String {
    format!("{}\u{0001}{}", provider.trim(), model.trim())
}

fn normalize_record(
    mut record: SavedFingerprintRecord,
) -> Result<SavedFingerprintRecord, RecordError> {
    record.provider = record.provider.trim().to_string();
    record.model = record.model.trim().to_string();
    record.verdict = record.verdict.trim().to_string();
    record.top_model = record.top_model.trim().to_string();
    record.summary = record.summary.trim().to_string();
    record.bank_built_at = record.bank_built_at.trim().to_string();
    record.reference_model = record
        .reference_model
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if record.provider.is_empty() || record.model.is_empty() {
        return Err(RecordError::Invalid(
            "provider 与 model 不能为空".to_string(),
        ));
    }
    if !ALLOWED_VERDICTS.contains(&record.verdict.as_str()) {
        return Err(RecordError::Invalid(format!(
            "不支持固化 verdict={}（失败或超时结果不会覆盖已有指纹标记）",
            record.verdict
        )));
    }
    if record
        .probability
        .is_some_and(|probability| !probability.is_finite())
    {
        record.probability = None;
    }
    if record.updated_at_ms <= 0 {
        record.updated_at_ms = crate::clock::now_ms();
    }
    Ok(record)
}

/// 读取全部已固化的指纹标记（按更新时间倒序）。
pub fn list(store: &FileStore) -> Result<Vec<SavedFingerprintRecord>, String> {
    let map: BTreeMap<String, SavedFingerprintRecord> = store
        .get(RECORDS_KEY)
        .map_err(|err| format!("读取指纹记录失败：{err}"))?
        .unwrap_or_default();
    let mut items: Vec<SavedFingerprintRecord> = map.into_values().collect();
    items.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
    Ok(items)
}

/// 固化或覆盖单条指纹标记。拒绝 `error` 等非有效结论，避免失败/超时冲掉已有记录。
pub fn upsert(
    store: &FileStore,
    record: SavedFingerprintRecord,
) -> Result<SavedFingerprintRecord, RecordError> {
    let saved = normalize_record(record)?;
    let key = record_key(&saved.provider, &saved.model);
    let to_insert = saved.clone();
    store
        .mutate::<BTreeMap<String, SavedFingerprintRecord>, _>(RECORDS_KEY, move |existing| {
            let mut map = existing.unwrap_or_default();
            map.insert(key, to_insert);
            Ok(map)
        })
        .map_err(|err| RecordError::Storage(format!("写入指纹记录失败：{err}")))?;
    Ok(saved)
}

/// 手动清除单条已固化的指纹标记。
pub fn delete(store: &FileStore, provider: &str, model: &str) -> Result<bool, RecordError> {
    let p = provider.trim();
    let m = model.trim();
    if p.is_empty() || m.is_empty() {
        return Err(RecordError::Invalid(
            "provider 与 model 不能为空".to_string(),
        ));
    }
    let key = record_key(p, m);
    let removed = Arc::new(AtomicBool::new(false));
    let removed_flag = Arc::clone(&removed);
    store
        .mutate::<BTreeMap<String, SavedFingerprintRecord>, _>(RECORDS_KEY, move |existing| {
            let mut map = existing.unwrap_or_default();
            removed_flag.store(map.remove(&key).is_some(), Ordering::SeqCst);
            Ok(map)
        })
        .map_err(|err| RecordError::Storage(format!("删除指纹记录失败：{err}")))?;
    Ok(removed.load(Ordering::SeqCst))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(tag: &str) -> (tempfile::TempDir, FileStore) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("aigx-fingerprint-records-{tag}-"))
            .tempdir()
            .unwrap();
        let store = FileStore::open(dir.path().to_path_buf()).unwrap();
        (dir, store)
    }

    fn sample(
        provider: &str,
        model: &str,
        verdict: &str,
        bank_built_at: &str,
    ) -> SavedFingerprintRecord {
        SavedFingerprintRecord {
            provider: provider.to_string(),
            model: model.to_string(),
            verdict: verdict.to_string(),
            top_model: "Claude Opus 4.6".to_string(),
            probability: Some(0.95),
            summary: "行为指纹一致".to_string(),
            reference_model: Some("claude-opus-4-6".to_string()),
            bank_built_at: bank_built_at.to_string(),
            updated_at_ms: 1_766_000_000_000,
        }
    }

    #[test]
    fn save_and_reload_persists_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        {
            let store = FileStore::open(path.clone()).unwrap();
            let saved = upsert(
                &store,
                sample("anthropic", "claude-opus-4-6", "match", "2026-12-18"),
            )
            .expect("upsert should succeed");
            assert_eq!(saved.verdict, "match");
            assert_eq!(saved.bank_built_at, "2026-12-18");
        }

        let reopened = FileStore::open(path).unwrap();
        let items = list(&reopened).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].provider, "anthropic");
        assert_eq!(items[0].model, "claude-opus-4-6");
        assert_eq!(items[0].top_model, "Claude Opus 4.6");
        assert_eq!(items[0].bank_built_at, "2026-12-18");
    }

    #[test]
    fn reprobe_overwrites_existing_record() {
        let (_dir, store) = temp_store("overwrite");
        upsert(
            &store,
            sample("relay-a", "claude-sonnet-4-6", "mismatch", "2026-12-10"),
        )
        .unwrap();

        let mut updated = sample("relay-a", "claude-sonnet-4-6", "match", "2026-12-18");
        updated.top_model = "Claude Sonnet 4.6".to_string();
        updated.updated_at_ms = 1_766_100_000_000;
        upsert(&store, updated).unwrap();

        let items = list(&store).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].verdict, "match");
        assert_eq!(items[0].top_model, "Claude Sonnet 4.6");
        assert_eq!(items[0].bank_built_at, "2026-12-18");
    }

    #[test]
    fn error_verdict_is_rejected_and_preserves_existing() {
        let (_dir, store) = temp_store("error-reject");
        upsert(
            &store,
            sample("relay-a", "gpt-5.2-codex", "drift", "2026-12-10"),
        )
        .unwrap();

        let err = upsert(
            &store,
            sample("relay-a", "gpt-5.2-codex", "error", "2026-12-18"),
        )
        .unwrap_err();
        assert!(matches!(err, RecordError::Invalid(_)));

        let items = list(&store).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].verdict, "drift");
        assert_eq!(items[0].bank_built_at, "2026-12-10");
    }

    #[test]
    fn delete_removes_only_target_record() {
        let (_dir, store) = temp_store("delete");
        upsert(&store, sample("p1", "m1", "match", "2026-12-18")).unwrap();
        upsert(&store, sample("p1", "m2", "blind", "2026-12-18")).unwrap();

        assert!(delete(&store, "p1", "m1").unwrap());
        assert!(!delete(&store, "p1", "m1").unwrap());

        let items = list(&store).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].model, "m2");
    }

    #[test]
    fn empty_identity_is_rejected_and_list_sorted_by_updated_at() {
        let (_dir, store) = temp_store("validation");
        assert!(matches!(
            upsert(&store, sample(" ", "m", "match", "")),
            Err(RecordError::Invalid(_))
        ));
        assert!(matches!(
            delete(&store, "", "m"),
            Err(RecordError::Invalid(_))
        ));
        assert!(list(&store).unwrap().is_empty());

        let mut older = sample("p", "older", "match", "2026-12-10");
        older.updated_at_ms = 1_000;
        let mut newer = sample("p", "newer", "blind", "2026-12-18");
        newer.updated_at_ms = 2_000;
        upsert(&store, older).unwrap();
        upsert(&store, newer).unwrap();
        let items = list(&store).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].model, "newer");
        assert_eq!(items[1].model, "older");
    }

    #[test]
    fn missing_updated_at_is_filled_with_current_clock() {
        let (_dir, store) = temp_store("clock");
        let mut record = sample("p", "m", "match", "2026-12-18");
        record.updated_at_ms = 0;
        let saved = upsert(&store, record).unwrap();
        assert!(saved.updated_at_ms > 0);
    }

    #[test]
    fn saved_record_json_matches_frontend_contract() {
        let record = sample("anthropic", "claude-opus-4-6", "match", "2026-12-18");
        let json = serde_json::to_value(&record).unwrap();
        for key in [
            "provider",
            "model",
            "verdict",
            "top_model",
            "probability",
            "summary",
            "reference_model",
            "bank_built_at",
            "updated_at_ms",
        ] {
            assert!(json.get(key).is_some(), "serialized record missing {key}");
        }

        // 前端保存 payload：可选字段可缺省，也可显式传 null。
        let minimal: SavedFingerprintRecord = serde_json::from_value(serde_json::json!({
            "provider": "p",
            "model": "m",
            "verdict": "blind"
        }))
        .unwrap();
        assert_eq!(minimal.top_model, "");
        assert_eq!(minimal.probability, None);
        assert_eq!(minimal.reference_model, None);
        assert_eq!(minimal.bank_built_at, "");
        assert_eq!(minimal.updated_at_ms, 0);

        let full: SavedFingerprintRecord = serde_json::from_value(serde_json::json!({
            "provider": "anthropic",
            "model": "claude-opus-4-6",
            "verdict": "match",
            "top_model": "Claude Opus 4.6",
            "probability": null,
            "summary": "行为指纹一致",
            "reference_model": null,
            "bank_built_at": "2026-12-18",
            "updated_at_ms": 1_766_000_000_000_i64
        }))
        .unwrap();
        assert_eq!(full.probability, None);
        assert_eq!(full.reference_model, None);
        assert_eq!(full.updated_at_ms, 1_766_000_000_000);
    }

    #[test]
    fn corrupt_kv_payload_surfaces_as_list_error() {
        // 与 A2A 返回空列表的有意分叉：损坏的存储必须报错（HTTP 500），
        // 让前端知道标记读取失败，而不是误以为「没有已固化标记」。
        let (_dir, store) = temp_store("corrupt");
        store
            .put(RECORDS_KEY, &serde_json::json!({ "not": "a record map" }))
            .unwrap();
        assert!(list(&store).is_err());
    }
}
