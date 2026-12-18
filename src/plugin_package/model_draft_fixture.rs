//! Durable private model snapshot contract. Test-only; no guest or API access.
use crate::storage::sqlite::SqliteStore;
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const SCHEMA: u8 = 1;
const MAX_SCOPE_ID: usize = 96;
const MAX_MODELS: usize = 512;
const MAX_MODEL_ID: usize = 256;
const MAX_MODEL_BYTES: usize = 96 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    tenant: String,
    provider: String,
    account: String,
}

impl Scope {
    fn key(&self) -> Result<String> {
        for part in [&self.tenant, &self.provider, &self.account] {
            ensure!(
                (1..=MAX_SCOPE_ID).contains(&part.len())
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
                Refusal::Scope
            );
        }
        // Excluding ':' prevents tuple collisions. Store opaque application
        // handles, never a user's email, upstream login identifier, or secret.
        Ok(format!(
            "plugin_model_drafts:v1:{}:{}:{}",
            self.tenant, self.provider, self.account
        ))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Pin {
    generation: u64,
    digest: [u8; 32],
}

impl Pin {
    fn valid(self) -> bool {
        self.generation != 0 && self.digest != [0; 32]
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Slot {
    schema: u8,
    scope: Scope,
    pin: Pin,
    revision: u64,
    models: Option<Vec<String>>,
}

// Only authored by the hypothetical trusted account controller, not guest JSON.
#[derive(Clone, Debug)]
struct Observation {
    scope: Scope,
    pin: Pin,
    revision: u64,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
enum Refusal {
    #[error("invalid internal draft scope")]
    Scope,
    #[error("invalid package or account generation pin")]
    Pin,
    #[error("draft account not registered")]
    Unknown,
    #[error("draft account already registered")]
    Existing,
    #[error("draft schema or row identity invalid")]
    Stored,
    #[error("draft observation is stale")]
    Stale,
    #[error("invalid model IDs or snapshot exceeds bounds")]
    Models,
    #[error("draft revision exhausted")]
    Exhausted,
}

fn valid_models(ids: &[String]) -> bool {
    if ids.len() > MAX_MODELS {
        return false;
    }
    let mut seen = BTreeSet::new();
    let mut total = 0;
    for id in ids {
        if !(1..=MAX_MODEL_ID).contains(&id.len())
            || id.trim() != id
            || id.chars().any(char::is_control)
            || !seen.insert(id.as_str())
        {
            return false;
        }
        total += id.len();
        if total > MAX_MODEL_BYTES {
            return false;
        }
    }
    true
}

fn register(store: &SqliteStore, scope: Scope, pin: Pin) -> Result<()> {
    let key = scope.key()?;
    ensure!(pin.valid(), Refusal::Pin);
    ensure!(
        store.put_if_absent(
            &key,
            &Slot {
                schema: SCHEMA,
                scope,
                pin,
                revision: 0,
                models: None,
            }
        )?,
        Refusal::Existing
    );
    Ok(())
}

fn check(slot: Option<Slot>, scope: &Scope, pin: Pin) -> Result<Slot> {
    let slot = slot.ok_or(Refusal::Unknown)?;
    ensure!(
        slot.schema == SCHEMA && slot.scope == *scope && slot.pin.valid(),
        Refusal::Stored
    );
    ensure!(slot.pin == pin, Refusal::Stale);
    ensure!(
        slot.models.as_ref().is_none_or(|ids| valid_models(ids)),
        Refusal::Stored
    );
    Ok(slot)
}

fn read(store: &SqliteStore, scope: Scope, pin: Pin) -> Result<(Observation, Option<Vec<String>>)> {
    ensure!(pin.valid(), Refusal::Pin);
    let slot = check(store.get(&scope.key()?)?, &scope, pin)?;
    Ok((
        Observation {
            scope,
            pin,
            revision: slot.revision,
        },
        slot.models,
    ))
}

fn change(
    store: &SqliteStore,
    seen: Observation,
    update: impl FnOnce(&mut Slot) + Send + 'static,
) -> Result<u64> {
    let key = seen.scope.key()?;
    let slot = store.mutate_with_writes::<Slot, _>(&key, move |old| {
        let mut slot = check(old, &seen.scope, seen.pin)?;
        ensure!(slot.revision == seen.revision, Refusal::Stale);
        slot.revision = slot.revision.checked_add(1).ok_or(Refusal::Exhausted)?;
        update(&mut slot);
        Ok((slot, Vec::new()))
    })?;
    Ok(slot.revision)
}

fn stage(store: &SqliteStore, seen: Observation, models: Vec<String>) -> Result<u64> {
    ensure!(valid_models(&models), Refusal::Models);
    change(store, seen, move |slot| slot.models = Some(models))
}

// Simulated host-owned lifecycle event in the test. Keep its row so revision
// numbers cannot become current again through delete and re-create.
fn rotate(store: &SqliteStore, seen: Observation, pin: Pin) -> Result<u64> {
    ensure!(
        pin.valid() && pin.generation > seen.pin.generation,
        Refusal::Pin
    );
    change(store, seen, move |slot| {
        slot.pin = pin;
        slot.models = None;
    })
}

fn scope(tenant: &str) -> Scope {
    Scope {
        tenant: tenant.into(),
        provider: "provider-a".into(),
        account: "account-a".into(),
    }
}
const PIN: Pin = Pin {
    generation: 1,
    digest: [17; 32],
};

#[test]
fn separate_sqlite_handles_reopen_with_one_commit_and_deny_stale_revision() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("draft-fixture.db");
    let a = SqliteStore::open(path.clone()).unwrap();
    let b = SqliteStore::open(path.clone()).unwrap();
    let scope = scope("tenant-a");
    register(&a, scope.clone(), PIN).unwrap();
    let (x, empty) = read(&a, scope.clone(), PIN).unwrap();
    let (y, _) = read(&b, scope.clone(), PIN).unwrap();
    assert!(empty.is_none());
    assert_eq!((x.revision, y.revision), (0, 0));
    let barrier = std::sync::Barrier::new(2);
    let outcomes = std::thread::scope(|threads| {
        let barrier = &barrier;
        let left_store = &a;
        let right_store = &b;
        let left = threads.spawn(move || {
            barrier.wait();
            stage(left_store, x, vec!["left".into()])
        });
        let right = threads.spawn(move || {
            barrier.wait();
            stage(right_store, y, vec!["right".into()])
        });
        [left.join().unwrap(), right.join().unwrap()]
    });
    let mut winner = None;
    let mut stale = 0;
    for (name, outcome) in ["left", "right"].into_iter().zip(outcomes) {
        match outcome {
            Ok(1) => assert!(winner.replace(name).is_none()),
            Err(error) if error.downcast_ref::<Refusal>() == Some(&Refusal::Stale) => stale += 1,
            result => panic!("unexpected compare-and-swap result: {result:?}"),
        }
    }
    assert_eq!(stale, 1);
    drop((a, b));
    let db = SqliteStore::open(path).unwrap();
    let (readback, models) = read(&db, scope, PIN).unwrap();
    assert_eq!(readback.revision, 1);
    assert_eq!(models.unwrap(), [winner.unwrap().to_owned()]);
}

#[test]
fn isolates_same_id_per_tenant_and_pin_changes_invalidate_inflight_drafts() {
    let dir = tempfile::tempdir().unwrap();
    let db = SqliteStore::open(dir.path().join("draft-fixture.db")).unwrap();
    let a = scope("tenant-a");
    let b = scope("tenant-b");
    register(&db, a.clone(), PIN).unwrap();
    register(&db, b.clone(), PIN).unwrap();
    let (a0, _) = read(&db, a.clone(), PIN).unwrap();
    let (b0, _) = read(&db, b.clone(), PIN).unwrap();
    stage(&db, a0, vec!["same-model".into(), "A-only".into()]).unwrap();
    stage(&db, b0, vec!["same-model".into(), "B-only".into()]).unwrap();
    let (a1, _) = read(&db, a.clone(), PIN).unwrap();
    let next = Pin {
        generation: 2,
        digest: [31; 32],
    };
    assert_eq!(rotate(&db, a1.clone(), next).unwrap(), 2);
    assert_eq!(
        stage(&db, a1, vec!["late".into()])
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(&Refusal::Stale)
    );
    assert_eq!(
        read(&db, a.clone(), PIN)
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(&Refusal::Stale)
    );
    let (a2, models) = read(&db, a.clone(), next).unwrap();
    assert!(models.is_none());
    assert_eq!(
        stage(&db, a2.clone(), vec![" ".into()])
            .unwrap_err()
            .downcast_ref::<Refusal>(),
        Some(&Refusal::Models)
    );
    assert_eq!(stage(&db, a2, vec![]).unwrap(), 3);
    assert!(read(&db, a, next).unwrap().1.unwrap().is_empty());
    let (b1, models) = read(&db, b, PIN).unwrap();
    assert_eq!(b1.revision, 1);
    assert_eq!(
        models.unwrap(),
        ["same-model".to_owned(), "B-only".to_owned()]
    );
}
