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
pub(crate) enum Status {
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

/// Offline records only; this does not attest the module bytes, relay, or grant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)] // The read-only response intentionally hides digest fields from callers.
pub(crate) struct VerifiedPin {
    pub(crate) id: &'static str,
    pub(crate) version: &'static str,
    pub(crate) target: &'static str,
    pub(crate) catalog_sha256: [u8; 32],
    pub(crate) archive_sha256: [u8; 32],
    pub(crate) archive_bytes: u64,
}

fn select_pin(locks: &[Lock], receipts: &[Receipt]) -> Result<VerifiedPin, Status> {
    let mut same_release = locks
        .iter()
        .filter(|lock| lock.has_release_key(ID, VERSION, TARGET));
    let lock = same_release.next().ok_or(Status::MissingSourceLock)?;
    // The source-lock store writes at most one row per key. Reject corrupted
    // duplicates before comparing the archive, even if an exact row exists.
    if same_release.next().is_some() {
        return Err(Status::MissingSourceLock);
    }
    let catalog_sha256 = lock
        .matching_archive_catalog_digest(ARCHIVE, ARCHIVE_BYTES)
        .ok_or(Status::MissingSourceLock)?;
    if !receipts
        .iter()
        .any(|receipt| receipt.matches_pinned_provider(ID, VERSION, ARCHIVE))
    {
        return Err(Status::MissingDigestMatchedReceipt);
    }
    let archive_sha256 = super::parse_expected_digest(ARCHIVE).ok_or(Status::MissingSourceLock)?;
    Ok(VerifiedPin {
        id: ID,
        version: VERSION,
        target: TARGET,
        catalog_sha256,
        archive_sha256,
        archive_bytes: ARCHIVE_BYTES,
    })
}

pub(crate) fn read_verified_provider_info_pin(
    store: &FileStore,
) -> anyhow::Result<Result<VerifiedPin, Status>> {
    let locks = source_locks::list(store)?;
    let receipts = receipts::list(store)?;
    Ok(select_pin(&locks, &receipts))
}

fn evidence_from_pin(pin: Result<VerifiedPin, Status>) -> Evidence {
    match pin {
        Ok(pin) => Evidence {
            id: pin.id,
            version: pin.version,
            status: Status::EvidenceVerifiedRunnerUnavailable,
        },
        Err(status) => Evidence {
            id: ID,
            version: VERSION,
            status,
        },
    }
}

pub(crate) fn read(store: &FileStore) -> anyhow::Result<Evidence> {
    Ok(evidence_from_pin(read_verified_provider_info_pin(store)?))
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

    fn classify(locks: &[Lock], receipts: &[Receipt]) -> Status {
        evidence_from_pin(select_pin(locks, receipts)).status
    }

    #[test]
    fn pin_preserves_the_actual_catalog_digest_and_ignores_other_releases() {
        use sha2::{Digest, Sha256};
        let actual: [u8; 32] = Sha256::digest(br#"{"plugins":[]}"#).into();
        let mut selected = lock();
        selected["catalog_sha256"] = json!(hex::encode(actual));
        let exact: Lock = serde_json::from_value(selected.clone()).unwrap();
        selected["version"] = json!("0.1.0-beta.0");
        let older: Lock = serde_json::from_value(selected).unwrap();
        let receipt: Receipt = serde_json::from_value(receipt()).unwrap();
        let verified = select_pin(&[older, exact], &[receipt]).unwrap();
        assert_eq!(
            (verified.id, verified.version, verified.target),
            (ID, VERSION, TARGET)
        );
        assert_eq!(verified.catalog_sha256, actual);
        assert_eq!(hex::encode(verified.archive_sha256), ARCHIVE);
        assert_eq!(verified.archive_bytes, ARCHIVE_BYTES);
        assert_eq!(
            serde_json::to_value(evidence_from_pin(Ok(verified))).unwrap(),
            json!({
                "id": ID, "version": VERSION, "status": "evidence_verified_runner_unavailable"
            })
        );
    }

    #[test]
    fn duplicate_release_key_cannot_be_resolved_by_order_or_archive_match() {
        let exact: Lock = serde_json::from_value(lock()).unwrap();
        let receipt: Receipt = serde_json::from_value(receipt()).unwrap();
        for alternative in [
            lock(),
            {
                let mut x = lock();
                x["catalog_sha256"] = json!("cd".repeat(32));
                x
            },
            {
                let mut x = lock();
                x["archive_sha256"] = json!("ef".repeat(32));
                x
            },
        ] {
            let other: Lock = serde_json::from_value(alternative).unwrap();
            for locks in [[exact.clone(), other.clone()], [other, exact.clone()]] {
                assert_eq!(
                    select_pin(&locks, std::slice::from_ref(&receipt)),
                    Err(Status::MissingSourceLock)
                );
            }
        }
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
