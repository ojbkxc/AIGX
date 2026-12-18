//! Read-only evidence for the one pinned CodeArts preview. Not authorization.
use super::{
    receipts::{self, Receipt},
    source_match::source_locks::{self, Lock},
};
use crate::storage::FileStore;
use serde::Serialize;

pub(crate) const ID: &str = "agent2api-wasm-codearts";
pub(crate) const VERSION: &str = "0.1.0-beta.1";
pub(crate) const TARGET: &str = "wasm32-unknown-unknown";
pub(crate) const ARCHIVE: &str = "ba0df16bd0a579ef0ea6d71408dd07d4cccb39e2d65357d784d045cd0194f5c1";
pub(crate) const ARCHIVE_BYTES: u64 = 706_865;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    MissingSourceLock,
    MissingDigestMatchedReceipt,
    EvidenceVerifiedRunnerUnavailable,
}

#[derive(Serialize)]
pub(crate) struct Evidence {
    id: &'static str,
    version: &'static str,
    status: Status,
}

fn classify(locks: &[Lock], receipts: &[Receipt]) -> Status {
    if !locks
        .iter()
        .any(|lock| lock.matches_archive(ID, VERSION, TARGET, ARCHIVE, ARCHIVE_BYTES))
    {
        return Status::MissingSourceLock;
    }
    if !receipts
        .iter()
        .any(|receipt| receipt.matches_pinned_provider(ID, VERSION, ARCHIVE))
    {
        return Status::MissingDigestMatchedReceipt;
    }
    Status::EvidenceVerifiedRunnerUnavailable
}

pub(crate) fn read(store: &FileStore) -> anyhow::Result<Evidence> {
    let locks = source_locks::list(store)?;
    let receipts = receipts::list(store)?;
    Ok(Evidence {
        id: ID,
        version: VERSION,
        status: classify(&locks, &receipts),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn lock() -> Value {
        json!({"id": ID, "version": VERSION, "target": TARGET,
            "archive_sha256": ARCHIVE, "archive_bytes": ARCHIVE_BYTES,
            "catalog_sha256": "ab".repeat(32)})
    }

    fn receipt() -> Value {
        json!({"id": ID, "version": VERSION, "kind": "provider_wasm",
            "sha256": ARCHIVE, "state": "inspected_pending", "expected_digest_matched": true})
    }

    #[test]
    fn exact_archive_and_explicitly_matched_provider_evidence_are_both_required() {
        let exact_lock: Lock = serde_json::from_value(lock()).unwrap();
        let exact_receipt: Receipt = serde_json::from_value(receipt()).unwrap();
        assert_eq!(
            classify(&[], std::slice::from_ref(&exact_receipt)),
            Status::MissingSourceLock
        );
        assert_eq!(
            classify(std::slice::from_ref(&exact_lock), &[]),
            Status::MissingDigestMatchedReceipt
        );
        for (key, bad) in [
            ("id", json!("codearts")),
            ("version", json!("1.0.0")),
            ("target", json!("other")),
            ("archive_sha256", json!("ff".repeat(32))),
            ("archive_bytes", json!(ARCHIVE_BYTES - 1)),
            ("catalog_sha256", json!("invalid")),
        ] {
            let mut wrong = lock();
            wrong[key] = bad;
            let wrong: Lock = serde_json::from_value(wrong).unwrap();
            assert_eq!(
                classify(&[wrong], std::slice::from_ref(&exact_receipt)),
                Status::MissingSourceLock,
                "{key}"
            );
        }
        for (key, bad) in [
            ("kind", json!("scheduled_task")),
            ("id", json!("codearts")),
            ("version", json!("1.0.0")),
            ("sha256", json!("ff".repeat(32))),
            ("expected_digest_matched", json!(false)),
        ] {
            let mut wrong = receipt();
            wrong[key] = bad;
            let wrong: Receipt = serde_json::from_value(wrong).unwrap();
            assert_eq!(
                classify(std::slice::from_ref(&exact_lock), &[wrong]),
                Status::MissingDigestMatchedReceipt,
                "{key}"
            );
        }
        assert_eq!(
            classify(&[exact_lock], &[exact_receipt]),
            Status::EvidenceVerifiedRunnerUnavailable
        );
        let result = Evidence {
            id: ID,
            version: VERSION,
            status: Status::EvidenceVerifiedRunnerUnavailable,
        };
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"id": ID, "version": VERSION,
            "status": "evidence_verified_runner_unavailable"})
        );
    }
}
