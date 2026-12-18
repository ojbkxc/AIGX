//! In-memory acceptance fixture for private account catalog staging only.
use std::collections::{btree_map::Entry, BTreeMap, BTreeSet};

const MAX_MODELS: usize = 512;
const MAX_ID_BYTES: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Scope(&'static str, &'static str, &'static str); // tenant, provider, account

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pin {
    generation: u64,
    digest: [u8; 32],
}

#[derive(Debug, PartialEq, Eq)]
enum Reject {
    UnknownAccount,
    AlreadyRegistered,
    Stale,
    InvalidGeneration,
    InvalidModels,
    RevisionExhausted,
}

struct Slot {
    pin: Pin,
    revision: u64,
    models: Option<Vec<String>>,
}

#[derive(Default)]
struct Staged(BTreeMap<Scope, Slot>);

impl Staged {
    // Only the test's account lifecycle invokes this; staging cannot register.
    fn register(&mut self, scope: Scope, pin: Pin) -> Result<(), Reject> {
        match self.0.entry(scope) {
            Entry::Occupied(_) => Err(Reject::AlreadyRegistered),
            Entry::Vacant(slot) => {
                slot.insert(Slot {
                    pin,
                    revision: 0,
                    models: None,
                });
                Ok(())
            }
        }
    }

    fn checked_slot(&mut self, scope: Scope, pin: Pin, rev: u64) -> Result<&mut Slot, Reject> {
        let slot = self.0.get_mut(&scope).ok_or(Reject::UnknownAccount)?;
        if slot.pin != pin || slot.revision != rev {
            return Err(Reject::Stale);
        }
        Ok(slot)
    }

    // Lifecycle changes invalidate old work even with unchanged module bytes.
    fn rotate(&mut self, scope: Scope, current: Pin, rev: u64, next: Pin) -> Result<u64, Reject> {
        let slot = self.checked_slot(scope, current, rev)?;
        if next.generation <= current.generation {
            return Err(Reject::InvalidGeneration);
        }
        let revision = rev.checked_add(1).ok_or(Reject::RevisionExhausted)?;
        *slot = Slot {
            pin: next,
            revision,
            models: None,
        };
        Ok(revision)
    }

    fn stage(&mut self, scope: Scope, pin: Pin, rev: u64, models: &[&str]) -> Result<u64, Reject> {
        let slot = self.checked_slot(scope, pin, rev)?;
        if models.len() > MAX_MODELS {
            return Err(Reject::InvalidModels);
        }
        let mut seen = BTreeSet::new();
        for id in models.iter().copied() {
            if id.is_empty()
                || id.len() > MAX_ID_BYTES
                || id.trim() != id
                || id.chars().any(char::is_control)
                || !seen.insert(id)
            {
                return Err(Reject::InvalidModels);
            }
        }
        let revision = rev.checked_add(1).ok_or(Reject::RevisionExhausted)?;
        slot.models = Some(models.iter().map(|id| (*id).to_owned()).collect());
        slot.revision = revision;
        Ok(revision)
    }

    fn read(&self, scope: Scope, pin: Pin) -> Option<&[String]> {
        self.0
            .get(&scope)
            .filter(|slot| slot.pin == pin)?
            .models
            .as_deref()
    }
}

const A: Scope = Scope("tenant-a", "provider-a", "account-a");
const B: Scope = Scope("tenant-a", "provider-a", "account-b");
const OTHER_TENANT: Scope = Scope("tenant-b", "provider-a", "account-a");
const OTHER_PROVIDER: Scope = Scope("tenant-a", "provider-b", "account-a");
const PIN: Pin = Pin {
    generation: 1,
    digest: [17; 32],
};

#[test]
fn writes_require_authoritative_pin_and_exact_revision() {
    let mut db = Staged::default();
    assert_eq!(db.stage(A, PIN, 0, &["first"]), Err(Reject::UnknownAccount));
    db.register(A, PIN).unwrap();
    assert_eq!(db.stage(A, PIN, 0, &["first"]), Ok(1));
    assert_eq!(db.stage(A, PIN, 0, &["lost"]), Err(Reject::Stale));
    let wrong_digest = Pin {
        digest: [29; 32],
        ..PIN
    };
    let new_generation = Pin {
        generation: 2,
        ..PIN
    };
    assert_eq!(db.register(A, wrong_digest), Err(Reject::AlreadyRegistered));
    assert_eq!(
        db.stage(A, wrong_digest, 1, &["takeover"]),
        Err(Reject::Stale)
    );
    assert_eq!(
        db.stage(A, new_generation, 1, &["takeover"]),
        Err(Reject::Stale)
    );
    assert_eq!(
        db.rotate(A, PIN, 1, wrong_digest),
        Err(Reject::InvalidGeneration)
    );
    assert_eq!(db.read(A, PIN).unwrap(), ["first".to_owned()]);
    assert_eq!(db.rotate(A, PIN, 1, new_generation), Ok(2));
    assert!(db.read(A, PIN).is_none() && db.read(A, new_generation).is_none());
    assert_eq!(db.stage(A, PIN, 2, &["late"]), Err(Reject::Stale));
    assert_eq!(
        db.stage(A, new_generation, 1, &["late"]),
        Err(Reject::Stale)
    );
    assert_eq!(db.stage(A, new_generation, 2, &["current"]), Ok(3));
    let replacement = Pin {
        generation: 3,
        digest: [29; 32],
    };
    assert_eq!(db.rotate(A, new_generation, 3, replacement), Ok(4));
    assert!(db.read(A, new_generation).is_none());
    assert_eq!(
        db.stage(A, new_generation, 4, &["old package"]),
        Err(Reject::Stale)
    );
    assert_eq!(db.stage(A, replacement, 4, &["new package"]), Ok(5));
}

#[test]
fn scopes_hold_separate_ordered_exact_catalogs() {
    let mut db = Staged::default();
    for scope in [A, B, OTHER_TENANT, OTHER_PROVIDER] {
        db.register(scope, PIN).unwrap();
        assert!(db.read(scope, PIN).is_none());
        assert_eq!(db.stage(scope, PIN, 0, &["shared"]), Ok(1));
    }
    assert_eq!(
        db.stage(A, PIN, 1, &["shared", "Shared", "family/name:version"]),
        Ok(2)
    );
    assert_eq!(
        db.read(A, PIN).unwrap(),
        ["shared", "Shared", "family/name:version"].map(str::to_owned)
    );
    for scope in [B, OTHER_TENANT, OTHER_PROVIDER] {
        assert_eq!(db.read(scope, PIN).unwrap(), ["shared".to_owned()]);
    }
}

#[test]
fn invalid_catalog_preserves_previous_draft_and_revision() {
    let mut db = Staged::default();
    db.register(A, PIN).unwrap();
    assert_eq!(db.stage(A, PIN, 0, &["good"]), Ok(1));
    let long = "x".repeat(MAX_ID_BYTES + 1);
    let too_many = vec!["x"; MAX_MODELS + 1];
    for invalid in [
        &["x", "x"][..],
        &[""],
        &[" x"],
        &["x\n"],
        &["x\0y"],
        &[long.as_str()],
        too_many.as_slice(),
    ] {
        assert_eq!(db.stage(A, PIN, 1, invalid), Err(Reject::InvalidModels));
    }
    assert_eq!(db.read(A, PIN).unwrap(), ["good".to_owned()]);
    assert_eq!(db.stage(A, PIN, 1, &[]), Ok(2)); // Explicit empty catalog isn't uninitialized.
    assert!(db.read(A, PIN).unwrap().is_empty());
}
