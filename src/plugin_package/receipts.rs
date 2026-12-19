//! Transactional, bounded metadata for offline plugin inspection. No runtime state.
#![allow(dead_code)] // Explicit administrative save action is not wired yet.

use serde::{Deserialize, Serialize};

use super::{parse_expected_digest, ExpectedDigest, Inspection, Layout};
use crate::storage::FileStore;

const KEY: &str = "plugin_inspection_receipts:v1";
const MAX_RECORDS: usize = 128;
const MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    ProviderWasm,
    ScheduledTask,
    LocalCollector,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    InspectedPending,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Receipt {
    kind: Kind,
    id: String,
    version: String,
    sha256: String,
    expected_digest_matched: bool,
    state: State,
}

impl Receipt {
    pub(crate) fn matches_pinned_provider(&self, id: &str, version: &str, digest: &str) -> bool {
        self.kind == Kind::ProviderWasm
            && self.state == State::InspectedPending
            && self.id == id
            && self.version == version
            && self.sha256 == digest
            && self.expected_digest_matched
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    schema: u8,
    entries: Vec<Receipt>,
}

impl Book {
    fn empty() -> Self {
        Self {
            schema: 1,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum Refusal {
    #[error("inspection did not recognize a package or digest did not match")]
    Invalid,
    #[error("inspection receipt conflicts with an existing artifact")]
    Conflict,
    #[error("inspection receipt storage limit reached")]
    Capacity,
    #[error("inspection receipt storage schema not supported")]
    Schema,
    #[error("identical receipt already recorded")]
    Existing(Receipt),
}

fn project(i: &Inspection) -> Result<Receipt, Refusal> {
    if !matches!(i.layout, Layout::Recognized)
        || !i.findings.is_empty()
        || matches!(i.expected_digest, ExpectedDigest::Mismatch)
    {
        return Err(Refusal::Invalid);
    }
    let (kind, id, version) = match (&i.pack, &i.scheduled_task, &i.local_collector) {
        (Some(p), None, None) => (Kind::ProviderWasm, &p.id, &p.version),
        (None, Some(p), None) => (Kind::ScheduledTask, &p.id, &p.version),
        (None, None, Some(p)) => (Kind::LocalCollector, &p.id, &p.version),
        _ => return Err(Refusal::Invalid),
    };
    if !super::valid_id(id) || !super::valid_version(version) {
        return Err(Refusal::Invalid);
    }
    let sha256 = parse_expected_digest(&i.sha256).ok_or(Refusal::Invalid)?;
    Ok(Receipt {
        kind,
        id: id.clone(),
        version: version.clone(),
        sha256: hex::encode(sha256),
        expected_digest_matched: matches!(i.expected_digest, ExpectedDigest::Matched),
        state: State::InspectedPending,
    })
}

pub(crate) fn list(store: &FileStore) -> anyhow::Result<Vec<Receipt>> {
    let book = store.get::<Book>(KEY)?.unwrap_or_else(Book::empty);
    anyhow::ensure!(book.schema == 1, Refusal::Schema);
    anyhow::ensure!(
        book.entries.len() <= MAX_RECORDS && serde_json::to_vec(&book)?.len() <= MAX_BYTES,
        Refusal::Capacity
    );
    Ok(book.entries)
}

/// Project local inspection before any write. The seeded existing row lets the
/// backend transaction serialize both first writers and concurrent updates.
pub(crate) fn record(store: &FileStore, inspection: &Inspection) -> anyhow::Result<Receipt> {
    let desired = project(inspection)?;
    let created = desired.clone();
    store.put_if_absent(KEY, &Book::empty())?;
    match store.mutate_with_writes::<Book, _>(KEY, move |old| {
        let mut book = old.ok_or(Refusal::Schema)?;
        anyhow::ensure!(book.schema == 1, Refusal::Schema);
        if let Some(existing) = book.entries.iter().find(|r| {
            (r.kind, r.id.as_str(), r.version.as_str())
                == (desired.kind, desired.id.as_str(), desired.version.as_str())
        }) {
            if existing.sha256 == desired.sha256 {
                return Err(Refusal::Existing(existing.clone()).into());
            }
            return Err(Refusal::Conflict.into());
        }
        anyhow::ensure!(book.entries.len() < MAX_RECORDS, Refusal::Capacity);
        book.entries.push(desired);
        anyhow::ensure!(
            serde_json::to_vec(&book)?.len() <= MAX_BYTES,
            Refusal::Capacity
        );
        Ok((book, Vec::new()))
    }) {
        Ok(_) => Ok(created),
        Err(e) => match e.downcast::<Refusal>() {
            Ok(Refusal::Existing(original)) => Ok(original),
            Ok(other) => Err(other.into()),
            Err(other) => Err(other),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::{inspect, PackageKind};
    use sha2::{Digest, Sha256};
    use std::io::{Cursor, Write};

    fn fixture(version: &str, extra: &[u8]) -> Vec<u8> {
        fixture_with_claim(version, extra, None)
    }

    fn fixture_with_claim(version: &str, extra: &[u8], claim: Option<&str>) -> Vec<u8> {
        let mut a = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let o = zip::write::SimpleFileOptions::default();
        a.start_file("pack.json", o).unwrap();
        write!(a, r#"{{"id":"test-fixture","version":"{version}","protocol":1,"providers":[{{"id":"fixture"}}],"entry":{{"wasm32-unknown-unknown":"private/path.wasm"}}}}"#).unwrap();
        a.start_file("wasm.json", o).unwrap();
        let mut manifest = serde_json::json!({
            "abi": 1, "requires": [], "origins": [], "extra": "raw-secret-fixture"
        });
        if let Some(format) = claim {
            manifest["signature"] = serde_json::json!({
                "format": format, "keyId": "synthetic-publisher"
            });
        }
        serde_json::to_writer(&mut a, &manifest).unwrap();
        a.start_file("private/path.wasm", o).unwrap();
        a.write_all(b"\0asm\x01\0\0\0").unwrap();
        a.write_all(extra).unwrap();
        a.finish().unwrap().into_inner()
    }

    #[test]
    fn matching_archive_pin_never_promotes_unsigned_or_unsupported_publisher_claim() {
        for claim in [None, Some("fixture-unsupported-format")] {
            let bytes = fixture_with_claim("1.0.0", b"", claim);
            let digest = Sha256::digest(&bytes);
            let inspection = inspect(&bytes, Some(digest.into()), PackageKind::ProviderWasm)
                .expect("bounded synthetic archive");
            let dir = tempfile::tempdir().unwrap();
            let store = FileStore::open(dir.path().to_owned()).unwrap();
            let receipt = record(&store, &inspection).unwrap();
            assert!(receipt.matches_pinned_provider("test-fixture", "1.0.0", &inspection.sha256));
            let value = serde_json::to_value(&receipt).unwrap();
            assert_eq!(value["state"], "inspected_pending");
            assert!(value.get("publisher_verified").is_none());
            assert!(value.get("authorization").is_none());
            assert_eq!(list(&store).unwrap(), vec![receipt]);

            let mut with_claim = value;
            with_claim["publisher_verified"] = serde_json::json!(true);
            assert!(serde_json::from_value::<Receipt>(with_claim).is_err());
        }
    }

    #[test]
    fn first_evidence_is_immutable() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        assert!(list(&store).unwrap().is_empty());
        let bytes = fixture("1.0.0", b"");
        let first = record(
            &store,
            &inspect(&bytes, None, PackageKind::ProviderWasm).unwrap(),
        )
        .unwrap();
        assert!(!first.expected_digest_matched);
        let verified = inspect(
            &bytes,
            Some(Sha256::digest(&bytes).into()),
            PackageKind::ProviderWasm,
        )
        .unwrap();
        assert_eq!(record(&store, &verified).unwrap(), first);
        let different =
            inspect(&fixture("1.0.0", b"diff"), None, PackageKind::ProviderWasm).unwrap();
        assert!(matches!(
            record(&store, &different)
                .unwrap_err()
                .downcast::<Refusal>(),
            Ok(Refusal::Conflict)
        ));
        drop(store);
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let book: Book = store.get(KEY).unwrap().unwrap();
        assert_eq!(list(&store).unwrap(), vec![first.clone()]);
        assert_eq!(book.entries, [first]);
        let text = serde_json::to_string(&book).unwrap();
        assert!(
            !text.contains("private")
                && !text.contains("raw-secret")
                && text.contains("inspected_pending")
        );
    }

    #[test]
    fn invalid_or_full_book_cannot_write() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileStore::open(dir.path().to_owned()).unwrap();
        let bytes = fixture("1.0.0", b"");
        for i in [
            inspect(b"invalid", None, PackageKind::ProviderWasm).unwrap(),
            inspect(&bytes, Some([0; 32]), PackageKind::ProviderWasm).unwrap(),
        ] {
            assert!(record(&store, &i).is_err());
        }
        assert!(store.get::<Book>(KEY).unwrap().is_none());
        let good = inspect(&bytes, None, PackageKind::ProviderWasm).unwrap();
        let template = project(&good).unwrap();
        let entries = (0..MAX_RECORDS)
            .map(|n| Receipt {
                version: format!("2.0.{n}"),
                ..template.clone()
            })
            .collect();
        store.put(KEY, &Book { schema: 1, entries }).unwrap();
        assert!(matches!(
            record(&store, &good).unwrap_err().downcast::<Refusal>(),
            Ok(Refusal::Capacity)
        ));
        assert_eq!(
            store.get::<Book>(KEY).unwrap().unwrap().entries.len(),
            MAX_RECORDS
        );
    }

    #[test]
    fn concurrent_handles_never_replace_the_first_artifact() {
        let dir = tempfile::tempdir().unwrap();
        let left = FileStore::open(dir.path().to_owned()).unwrap();
        let right = FileStore::open(dir.path().to_owned()).unwrap();
        let barrier = std::sync::Barrier::new(2);
        fn attempt(
            store: &FileStore,
            barrier: &std::sync::Barrier,
            marker: u8,
        ) -> anyhow::Result<Receipt> {
            let bytes = fixture("1.0.0", &[marker]);
            let i = inspect(&bytes, None, PackageKind::ProviderWasm).unwrap();
            barrier.wait();
            record(store, &i)
        }
        let result = std::thread::scope(|t| {
            let a = t.spawn(|| attempt(&left, &barrier, 0x61));
            let b = t.spawn(|| attempt(&right, &barrier, 0x62));
            [a.join().unwrap(), b.join().unwrap()]
        });
        let mut saved = None;
        let mut conflicts = 0;
        for entry in result {
            match entry {
                Ok(r) => assert!(saved.replace(r).is_none()),
                Err(e) => match e.downcast::<Refusal>() {
                    Ok(Refusal::Conflict) => conflicts += 1,
                    other => panic!("expected an immutable identity conflict, got {other:?}"),
                },
            }
        }
        assert_eq!(conflicts, 1);
        let book: Book = left.get(KEY).unwrap().unwrap();
        assert_eq!(book.entries, [saved.unwrap()]);
    }
}
