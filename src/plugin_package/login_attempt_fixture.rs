//! Transactional login metadata fixture. The bounded book is not a production
//! schema or a way to coordinate boot ownership across replicas.
use crate::storage::sqlite::SqliteStore;
use anyhow::{anyhow, ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use uuid::Uuid;

const BOOK: &str = "fixture:plugin_login_attempts:v1";
const TTL: u64 = 30;
const MAX_ROWS: usize = 16;
type Boot = [u8; 16];

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct Scope {
    tenant: u64,
    administrator: u64,
    session_generation: u64,
    provider: String,
    account: u64,
    package_digest: [u8; 32],
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
enum Phase {
    Pending,
    Revoked,
    Consumed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct Row {
    boot: Boot,
    owner: Scope,
    deadline: u64,
    revision: u64,
    phase: Phase,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Book {
    boot: Boot,
    rows: BTreeMap<String, Row>,
}

#[derive(Debug, thiserror::Error)]
#[error("attempt unavailable")]
struct Unavailable;

fn rotate_boot(db: &SqliteStore) -> Result<Boot> {
    let boot = *Uuid::new_v4().as_bytes();
    db.mutate_with_writes::<Book, _>(BOOK, |old| {
        let mut book = old.unwrap_or_else(|| Book {
            boot,
            rows: BTreeMap::new(),
        });
        book.boot = boot;
        Ok((book, Vec::new()))
    })?;
    Ok(boot)
}

fn begin(
    db: &SqliteStore,
    boot: Boot,
    owner: Scope,
    clock: impl FnOnce() -> u64,
) -> Result<String> {
    let id = Uuid::new_v4().simple().to_string();
    db.mutate_with_writes::<Book, _>(BOOK, |previous| {
        let mut book = previous.ok_or(Unavailable)?;
        ensure!(book.boot == boot, Unavailable);
        ensure!(
            book.rows.len() < MAX_ROWS && !book.rows.contains_key(&id),
            "fixture capacity or collision"
        );
        let deadline = clock()
            .checked_add(TTL)
            .ok_or_else(|| anyhow!("fixture time overflow"))?;
        book.rows.insert(
            id.clone(),
            Row {
                boot,
                owner,
                deadline,
                revision: 0,
                phase: Phase::Pending,
            },
        );
        Ok((book, Vec::new()))
    })?;
    Ok(id)
}

#[derive(Clone, Copy)]
enum Transition {
    Revoke,
    Consume,
}

fn identity_key(id: &str) -> String {
    format!("fixture:plugin_login_identity:v1:{id}")
}

fn finish(
    db: &SqliteStore,
    boot: Boot,
    target: (&str, &Scope, u64),
    action: Transition,
    clock: impl FnOnce() -> u64,
) -> Result<()> {
    let (id, owner, expected) = target;
    ensure!(
        id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        Unavailable
    );
    db.mutate_with_writes::<Book, _>(BOOK, |previous| {
        let mut book = previous.ok_or(Unavailable)?;
        ensure!(book.boot == boot, Unavailable);
        let row = book.rows.get_mut(id).ok_or(Unavailable)?;
        // Clock is sampled under the write lock; the deadline itself is expired.
        ensure!(
            row.boot == boot
                && &row.owner == owner
                && row.revision == expected
                && row.phase == Phase::Pending
                && clock() < row.deadline,
            Unavailable
        );
        row.revision = row
            .revision
            .checked_add(1)
            .ok_or_else(|| anyhow!("revision overflow"))?;
        let writes = match action {
            Transition::Revoke => {
                row.phase = Phase::Revoked;
                Vec::new()
            }
            Transition::Consume => {
                row.phase = Phase::Consumed;
                // Fixed synthetic identity; no externally supplied response data.
                vec![(
                    identity_key(id),
                    json!({"kind":"synthetic_offline_identity","account":row.owner.account}),
                )]
            }
        };
        Ok((book, writes))
    })?;
    Ok(())
}

fn scope() -> Scope {
    Scope {
        tenant: 1,
        administrator: 9,
        session_generation: 3,
        provider: "offline-fixture".into(),
        account: 7,
        package_digest: [23; 32],
    }
}

fn row(db: &SqliteStore, id: &str) -> Row {
    db.get::<Book>(BOOK)
        .unwrap()
        .unwrap()
        .rows
        .remove(id)
        .unwrap()
}

fn unavailable(result: Result<()>) {
    assert!(result.unwrap_err().downcast_ref::<Unavailable>().is_some());
}

#[test]
fn revocation_fences_late_results_and_requires_exact_scope_pin_revision() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = SqliteStore::open(dir.path().join("login-attempt.db"))?;
    let owner = scope();
    let boot = rotate_boot(&db)?;
    let id = begin(&db, boot, owner.clone(), || 100)?;
    for other in [
        Scope {
            tenant: 2,
            ..owner.clone()
        },
        Scope {
            session_generation: 4,
            ..owner.clone()
        },
        Scope {
            package_digest: [24; 32],
            ..owner.clone()
        },
    ] {
        unavailable(finish(
            &db,
            boot,
            (&id, &other, 0),
            Transition::Consume,
            || 101,
        ));
    }
    unavailable(finish(
        &db,
        boot,
        (&id, &owner, 1),
        Transition::Revoke,
        || 101,
    ));
    assert_eq!(row(&db, &id).revision, 0);
    finish(&db, boot, (&id, &owner, 0), Transition::Revoke, || 129)?;
    for revision in [0, 1] {
        unavailable(finish(
            &db,
            boot,
            (&id, &owner, revision),
            Transition::Consume,
            || 129,
        ));
    }
    assert_eq!(row(&db, &id).phase, Phase::Revoked);
    assert_eq!(row(&db, &id).revision, 1);
    assert!(db.get::<Value>(&identity_key(&id))?.is_none());
    Ok(())
}

#[test]
fn exact_expiry_and_reopen_fence_pending_attempts_in_both_connections() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("login-attempt.db");
    let original = SqliteStore::open(path.clone())?;
    let owner = scope();
    let old_boot = rotate_boot(&original)?;
    let expired = begin(&original, old_boot, owner.clone(), || 100)?;
    unavailable(finish(
        &original,
        old_boot,
        (&expired, &owner, 0),
        Transition::Consume,
        || 130,
    ));
    assert_eq!(row(&original, &expired).phase, Phase::Pending);
    let old = begin(&original, old_boot, owner.clone(), || 131)?;
    let reopened = SqliteStore::open(path)?;
    let fresh_boot = rotate_boot(&reopened)?;
    unavailable(finish(
        &original,
        old_boot,
        (&old, &owner, 0),
        Transition::Consume,
        || 132,
    ));
    unavailable(finish(
        &reopened,
        fresh_boot,
        (&old, &owner, 0),
        Transition::Consume,
        || 132,
    ));
    assert!(reopened.get::<Value>(&identity_key(&old))?.is_none());
    assert!(begin(&original, old_boot, owner.clone(), || 132)
        .unwrap_err()
        .downcast_ref::<Unavailable>()
        .is_some());
    let fresh = begin(&reopened, fresh_boot, owner.clone(), || 132)?;
    finish(
        &reopened,
        fresh_boot,
        (&fresh, &owner, 0),
        Transition::Consume,
        || 161,
    )?;
    assert_eq!(row(&reopened, &fresh).phase, Phase::Consumed);
    Ok(())
}

#[test]
fn sqlite_has_one_winner_and_secondary_insert_conflict_rolls_back() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("login-attempt.db");
    let first = SqliteStore::open(path.clone())?;
    let second = SqliteStore::open(path)?;
    let owner = scope();
    let boot = rotate_boot(&first)?;
    let id = begin(&first, boot, owner.clone(), || 100)?;
    let barrier = std::sync::Barrier::new(2);
    let run = |db: &SqliteStore| {
        barrier.wait();
        finish(db, boot, (&id, &owner, 0), Transition::Consume, || 101)
    };
    let winners = std::thread::scope(|threads| {
        let a = threads.spawn(|| run(&first));
        let b = run(&second);
        [a.join().unwrap(), b]
    });
    assert_eq!(winners.iter().filter(|r| r.is_ok()).count(), 1);
    assert!(winners
        .iter()
        .filter_map(|r| r.as_ref().err())
        .all(|e| e.downcast_ref::<Unavailable>().is_some()));
    assert_eq!(row(&second, &id).phase, Phase::Consumed);
    assert_eq!(row(&second, &id).revision, 1);
    assert_eq!(
        second.get::<Value>(&identity_key(&id))?,
        Some(json!({"kind":"synthetic_offline_identity","account":7}))
    );
    let conflict = begin(&first, boot, owner.clone(), || 100)?;
    second.put(&identity_key(&conflict), &json!("fixture-conflict"))?;
    let failure = finish(
        &first,
        boot,
        (&conflict, &owner, 0),
        Transition::Consume,
        || 101,
    )
    .unwrap_err();
    assert!(failure.downcast_ref::<Unavailable>().is_none());
    assert_eq!(row(&second, &conflict).phase, Phase::Pending);
    assert_eq!(row(&second, &conflict).revision, 0);
    assert_eq!(
        second.get::<Value>(&identity_key(&conflict))?,
        Some(json!("fixture-conflict"))
    );
    Ok(())
}
