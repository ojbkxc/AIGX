//! Synthetic SQLite admission model, not the production scheduler or Postgres.
//! A durable claim permits at most one dispatch attempt; it proves no external effect.
use std::{path::Path, sync::Barrier, time::Duration};

use rusqlite::{params, Connection, TransactionBehavior};

const DUE: i64 = 1_800_000_000_000;
const NEXT: i64 = DUE + super::MINUTE_MS;
const SCOPE: (&str, &str, &str) = ("tenant-a", "account-a", "checkin");
const PIN: &str = "package-a";
const NEW_PIN: &str = "package-b";

const SCHEMA: &str = "
    CREATE TABLE schedules (
        tenant TEXT NOT NULL,
        account TEXT NOT NULL,
        task TEXT NOT NULL,
        revision INTEGER NOT NULL,
        package_pin TEXT NOT NULL,
        due_utc_ms INTEGER NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        PRIMARY KEY (tenant, account, task)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE slot_claims (
        tenant TEXT NOT NULL,
        account TEXT NOT NULL,
        task TEXT NOT NULL,
        due_utc_ms INTEGER NOT NULL,
        claimed_revision INTEGER NOT NULL,
        package_pin TEXT NOT NULL,
        PRIMARY KEY (tenant, account, task, due_utc_ms)
    ) STRICT, WITHOUT ROWID;";

const ELIGIBLE: &str = "SELECT EXISTS (
    SELECT 1 FROM schedules
    WHERE tenant = ?1 AND account = ?2 AND task = ?3 AND revision = ?4
      AND package_pin = ?5 AND due_utc_ms = ?6 AND enabled = 1
)";
const INSERT_CLAIM: &str = "INSERT INTO slot_claims
    (tenant, account, task, claimed_revision, package_pin, due_utc_ms)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT (tenant, account, task, due_utc_ms) DO NOTHING";

#[derive(Debug, PartialEq, Eq)]
enum Claim {
    Admitted,
    Ineligible,
    AlreadyClaimed,
}

fn connect(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    db
}

fn fixture(path: &Path) -> Connection {
    let db = connect(path);
    db.execute_batch(SCHEMA).unwrap();
    db.execute(
        "INSERT INTO schedules VALUES (?1, ?2, ?3, 1, ?4, ?5, 1)",
        params![SCOPE.0, SCOPE.1, SCOPE.2, PIN, DUE],
    )
    .unwrap();
    db
}

fn claim(
    db: &mut Connection,
    scope: (&str, &str, &str),
    revision: i64,
    pin: &str,
    due: i64,
) -> rusqlite::Result<Claim> {
    // Eligibility and uniqueness are checked under the same write reservation.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let bindings = params![scope.0, scope.1, scope.2, revision, pin, due];
    let eligible: bool = tx.query_row(ELIGIBLE, bindings, |row| row.get(0))?;
    let outcome = if !eligible {
        Claim::Ineligible
    } else if tx.execute(INSERT_CLAIM, bindings)? == 1 {
        Claim::Admitted
    } else {
        Claim::AlreadyClaimed
    };
    tx.commit()?;
    Ok(outcome)
}

#[test]
fn two_independent_connections_admit_only_one_dispatch_for_the_same_slot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("slots.sqlite3");
    drop(fixture(&path));
    let barrier = Barrier::new(2);
    let attempt = || {
        let mut db = connect(&path);
        barrier.wait();
        claim(&mut db, SCOPE, 1, PIN, DUE).unwrap()
    };
    let outcomes = std::thread::scope(|scope| {
        let a = scope.spawn(&attempt);
        let b = scope.spawn(&attempt);
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert!(outcomes.contains(&Claim::Admitted));
    assert!(outcomes.contains(&Claim::AlreadyClaimed));
    let count: i64 = connect(&path)
        .query_row("SELECT COUNT(*) FROM slot_claims", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn ambiguous_claim_stays_spent_after_reopen_even_with_a_new_revision() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("slots.sqlite3");
    let mut db = fixture(&path);
    for scope in [
        ("other", SCOPE.1, SCOPE.2),
        (SCOPE.0, "other", SCOPE.2),
        (SCOPE.0, SCOPE.1, "other"),
    ] {
        assert_eq!(
            claim(&mut db, scope, 1, PIN, DUE).unwrap(),
            Claim::Ineligible
        );
    }
    assert_eq!(
        claim(&mut db, SCOPE, 2, PIN, DUE).unwrap(),
        Claim::Ineligible
    );
    assert_eq!(
        claim(&mut db, SCOPE, 1, NEW_PIN, DUE).unwrap(),
        Claim::Ineligible
    );
    assert_eq!(
        claim(&mut db, SCOPE, 1, PIN, DUE + 1).unwrap(),
        Claim::Ineligible
    );
    assert_eq!(claim(&mut db, SCOPE, 1, PIN, DUE).unwrap(), Claim::Admitted);
    // Simulate process loss after persisting admission: no effect receipt exists.
    drop(db);
    let mut db = connect(&path);
    assert_eq!(
        claim(&mut db, SCOPE, 1, PIN, DUE).unwrap(),
        Claim::AlreadyClaimed
    );
    db.execute(
        "UPDATE schedules SET revision = 2, package_pin = ?1",
        [NEW_PIN],
    )
    .unwrap();
    assert_eq!(
        claim(&mut db, SCOPE, 1, PIN, DUE).unwrap(),
        Claim::Ineligible
    );
    assert_eq!(
        claim(&mut db, SCOPE, 2, PIN, DUE).unwrap(),
        Claim::Ineligible
    );
    assert_eq!(
        claim(&mut db, SCOPE, 2, NEW_PIN, DUE).unwrap(),
        Claim::AlreadyClaimed
    );
    db.execute("UPDATE schedules SET due_utc_ms = ?1, enabled = 0", [NEXT])
        .unwrap();
    assert_eq!(
        claim(&mut db, SCOPE, 2, NEW_PIN, NEXT).unwrap(),
        Claim::Ineligible
    );
    db.execute("UPDATE schedules SET enabled = 1", []).unwrap();
    assert_eq!(
        claim(&mut db, SCOPE, 2, NEW_PIN, NEXT).unwrap(),
        Claim::Admitted
    );
    assert_eq!(
        claim(&mut db, SCOPE, 2, NEW_PIN, NEXT).unwrap(),
        Claim::AlreadyClaimed
    );
}
