//! Single-use in-memory authorization for fixed CodeArts provider.info only.
//! Currently exercised in tests only. There is no endpoint or worker binding.
use super::grant::Owner;
use crate::plugin_package::codearts_preview::{
    ARCHIVE as ARCHIVE_SHA, ARCHIVE_BYTES, ID, TARGET, VERSION,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const LIMIT: Duration = Duration::from_secs(30);
const PREFIX: &str = "ca1-";
pub(super) const WASM_SHA: &str =
    "fbc3af1c45cabebe910e405ba301262b73aac5bbc7fa0c65775d843190b08760";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    CodeArtsProviderInfoV1,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Evidence {
    action: Action,
    source: (&'static str, &'static str, &'static str),
    catalog_sha256: [u8; 32],
    archive_sha256: [u8; 32],
    archive_bytes: u64,
    wasm_sha256: [u8; 32],
}

impl Evidence {
    // A future adapter must only construct this from verified server-side records.
    pub(super) fn from_verified_records(
        id: &str,
        version: &str,
        target: &str,
        catalog_sha256: [u8; 32],
        archive_sha256: [u8; 32],
        archive_bytes: u64,
        wasm_sha256: [u8; 32],
    ) -> Option<Self> {
        ((id, version, target) == (ID, VERSION, TARGET)
            && hex::encode(archive_sha256) == ARCHIVE_SHA
            && archive_bytes == ARCHIVE_BYTES
            && hex::encode(wasm_sha256) == WASM_SHA)
            .then_some(Self {
                action: Action::CodeArtsProviderInfoV1,
                source: (ID, VERSION, TARGET),
                catalog_sha256,
                archive_sha256,
                archive_bytes,
                wasm_sha256,
            })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Error {
    Busy,
    Missing,
    Expired,
    StaleEvidence,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Generation(Uuid);
impl Generation {
    fn wire(self) -> String {
        format!("{PREFIX}{}", self.0)
    }
    fn parse(wire: &str) -> Option<Self> {
        let raw = wire.strip_prefix(PREFIX)?;
        if raw.len() != 36 {
            return None;
        }
        let uuid = Uuid::parse_str(raw).ok()?;
        (uuid.get_version_num() == 4 && uuid.to_string() == raw).then_some(Self(uuid))
    }
}

pub(super) fn is_canonical_grant(wire: &str) -> bool {
    Generation::parse(wire).is_some()
}

pub(super) struct Issued {
    pub(super) grant: String,
    pub(super) expires_in_millis: u64,
}

#[derive(Clone, Copy)]
struct Clock {
    wall: SystemTime,
    monotonic: Instant,
}
impl Clock {
    fn now() -> Self {
        Self {
            wall: SystemTime::now(),
            monotonic: Instant::now(),
        }
    }
}

struct Pending {
    user: String,
    session: String,
    session_expires_at: i64,
    session_deadline: SystemTime,
    generation: Generation,
    deadline: Instant,
    evidence: Evidence,
}

impl Pending {
    fn belongs(&self, owner: &Owner<'_>) -> bool {
        self.user == owner.user
            && self.session == owner.session
            && self.session_expires_at == owner.expires_at
    }
    fn remaining(&self, clock: Clock) -> Option<Duration> {
        let wall = self.session_deadline.duration_since(clock.wall).ok()?;
        let mono = self.deadline.checked_duration_since(clock.monotonic)?;
        let ttl = wall.min(mono);
        (!ttl.is_zero()).then_some(ttl)
    }
    fn issued(&self, ttl: Duration) -> Issued {
        Issued {
            grant: self.generation.wire(),
            expires_in_millis: ttl.as_millis() as u64,
        }
    }
}

pub(super) struct Book(parking_lot::Mutex<Option<Pending>>);
impl Book {
    pub(super) const fn new() -> Self {
        Self(parking_lot::Mutex::new(None))
    }

    pub(super) fn issue(
        &self,
        owner: &Owner<'_>,
        fresh: impl FnOnce() -> Option<Evidence>,
    ) -> Result<Issued, Error> {
        self.issue_at(owner, fresh, Clock::now)
    }

    fn issue_at(
        &self,
        owner: &Owner<'_>,
        fresh: impl FnOnce() -> Option<Evidence>,
        clock: impl FnOnce() -> Clock,
    ) -> Result<Issued, Error> {
        let mut slot = self.0.lock();
        let evidence = fresh().ok_or(Error::StaleEvidence)?;
        let now = clock();
        let session_deadline = UNIX_EPOCH
            .checked_add(Duration::from_secs(
                u64::try_from(owner.expires_at).map_err(|_| Error::Expired)?,
            ))
            .ok_or(Error::Expired)?;
        let ttl = session_deadline
            .duration_since(now.wall)
            .map_err(|_| Error::Expired)?
            .min(LIMIT);
        if ttl.is_zero() {
            return Err(Error::Expired);
        }
        if let Some((old, remaining)) = slot
            .as_ref()
            .and_then(|p| p.remaining(now).map(|ttl| (p, ttl)))
        {
            if !old.belongs(owner) {
                return Err(Error::Busy);
            }
            if old.evidence != evidence {
                return Err(Error::StaleEvidence);
            }
            return Ok(old.issued(remaining)); // Never extend an existing grant.
        }
        let pending = Pending {
            user: owner.user.to_owned(),
            session: owner.session.to_owned(),
            session_expires_at: owner.expires_at,
            session_deadline,
            generation: Generation(Uuid::new_v4()),
            deadline: now.monotonic.checked_add(ttl).ok_or(Error::Expired)?,
            evidence,
        };
        let issued = pending.issued(ttl);
        *slot = Some(pending);
        Ok(issued)
    }

    fn revoke(&self, owner: &Owner<'_>, wire: &str) -> bool {
        let Some(generation) = Generation::parse(wire) else {
            return false;
        };
        let mut slot = self.0.lock();
        let Some(p) = slot
            .as_ref()
            .filter(|p| p.generation == generation && p.belongs(owner))
        else {
            return false;
        };
        let was_pending = p.remaining(Clock::now()).is_some();
        *slot = None;
        was_pending
    }

    pub(super) fn consume(
        &self,
        owner: &Owner<'_>,
        wire: &str,
        fresh: impl FnOnce() -> Option<Evidence>,
    ) -> Result<(), Error> {
        self.consume_at(owner, wire, fresh, Clock::now)
    }

    fn consume_at(
        &self,
        owner: &Owner<'_>,
        wire: &str,
        fresh: impl FnOnce() -> Option<Evidence>,
        clock: impl FnOnce() -> Clock,
    ) -> Result<(), Error> {
        let generation = Generation::parse(wire).ok_or(Error::Missing)?;
        let mut slot = self.0.lock();
        let p = slot
            .as_ref()
            .filter(|p| p.generation == generation && p.belongs(owner))
            .ok_or(Error::Missing)?;
        // This callback is synchronous, non-reentrant and must not do external I/O.
        // A future caller must hold worker capacity before consuming.
        let evidence = fresh();
        let valid = p.remaining(clock()).is_some();
        let still_matches = evidence == Some(p.evidence);
        *slot = None;
        if !valid {
            Err(Error::Expired)
        } else if !still_matches {
            Err(Error::StaleEvidence)
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn pin(byte: u8) -> Evidence {
        let mut archive = [0; 32];
        let mut wasm = [0; 32];
        hex::decode_to_slice(ARCHIVE_SHA, &mut archive).unwrap();
        hex::decode_to_slice(WASM_SHA, &mut wasm).unwrap();
        assert!(Evidence::from_verified_records(
            ID,
            VERSION,
            TARGET,
            [byte; 32],
            archive,
            ARCHIVE_BYTES - 1,
            wasm
        )
        .is_none());
        assert!(Evidence::from_verified_records(
            ID,
            VERSION,
            TARGET,
            [byte; 32],
            archive,
            ARCHIVE_BYTES,
            [0; 32]
        )
        .is_none());
        Evidence::from_verified_records(
            ID,
            VERSION,
            TARGET,
            [byte; 32],
            archive,
            ARCHIVE_BYTES,
            wasm,
        )
        .unwrap()
    }
    fn owner(session: &str, expires_at: i64) -> Owner<'_> {
        Owner {
            user: "admin",
            session,
            expires_at,
        }
    }
    fn clock(ms: u64, monotonic: Instant) -> Clock {
        Clock {
            wall: UNIX_EPOCH + Duration::from_millis(ms),
            monotonic,
        }
    }

    #[test]
    fn wrong_owner_action_and_stale_catalog_cannot_redeem_or_revive() {
        let b = Book::new();
        let who = owner("one", 60);
        let now = clock(1000, Instant::now());
        let g = b.issue_at(&who, || Some(pin(1)), || now).unwrap();
        assert_eq!(g.expires_in_millis, 30_000);
        assert!(Uuid::parse_str(&g.grant).is_err());
        assert_eq!(
            b.consume_at(&who, &g.grant[PREFIX.len()..], || panic!(), || now),
            Err(Error::Missing)
        );
        assert_eq!(
            b.consume_at(&owner("two", 60), &g.grant, || panic!(), || now),
            Err(Error::Missing)
        );
        assert_eq!(
            b.consume_at(&owner("one", 61), &g.grant, || panic!(), || now),
            Err(Error::Missing)
        );
        assert_eq!(
            b.issue_at(&owner("two", 60), || Some(pin(1)), || now).err(),
            Some(Error::Busy)
        );
        assert_eq!(
            b.issue_at(&who, || Some(pin(2)), || now).err(),
            Some(Error::StaleEvidence)
        );
        assert_eq!(
            b.consume_at(&who, &g.grant, || Some(pin(2)), || now),
            Err(Error::StaleEvidence)
        );
        let next = b.issue_at(&who, || Some(pin(1)), || now).unwrap();
        assert_ne!(next.grant, g.grant);
        assert_eq!(
            b.consume_at(&who, &g.grant, || panic!(), || now),
            Err(Error::Missing)
        );
        assert_eq!(
            b.consume_at(&who, &next.grant, || Some(pin(1)), || now),
            Ok(())
        );
    }

    #[test]
    fn duplicate_issue_does_not_extend_or_round_up_past_session_end() {
        let b = Book::new();
        let who = owner("one", 2);
        let t0 = Instant::now();
        let first = b
            .issue_at(&who, || Some(pin(1)), || clock(1750, t0))
            .unwrap();
        assert_eq!(first.expires_in_millis, 250);
        let same = b
            .issue_at(
                &who,
                || Some(pin(1)),
                || clock(1900, t0 + Duration::from_millis(150)),
            )
            .unwrap();
        assert_eq!(same.grant, first.grant);
        assert_eq!(same.expires_in_millis, 100);
        assert_eq!(
            b.consume_at(&who, &same.grant, || Some(pin(1)), || clock(2000, t0)),
            Err(Error::Expired)
        );
        let next = b
            .issue_at(&who, || Some(pin(1)), || clock(1750, t0))
            .unwrap();
        assert_eq!(
            b.consume_at(
                &who,
                &next.grant,
                || Some(pin(1)),
                || clock(1700, t0 + Duration::from_millis(250))
            ),
            Err(Error::Expired)
        );
    }

    #[test]
    fn revoke_and_concurrent_consume_select_only_the_matching_generation() {
        let b = Book::new();
        let expires_at = (SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 90) as i64;
        let who = owner("one", expires_at);
        let first = b.issue(&who, || Some(pin(1))).unwrap();
        assert!(!b.revoke(&owner("two", expires_at), &first.grant));
        assert!(b.revoke(&who, &first.grant));
        assert_eq!(
            b.consume(&who, &first.grant, || panic!()),
            Err(Error::Missing)
        );
        let grant = b.issue(&who, || Some(pin(1))).unwrap().grant;
        let barrier = Barrier::new(2);
        let accepted = std::thread::scope(|scope| {
            let trial = || {
                barrier.wait();
                b.consume(&who, &grant, || Some(pin(1))).is_ok()
            };
            let one = scope.spawn(trial);
            let two = scope.spawn(trial);
            usize::from(one.join().unwrap()) + usize::from(two.join().unwrap())
        });
        assert_eq!(accepted, 1);
    }
}
