//! Process-local permission for one built-in trial, never for an external plugin.
use super::{enabled, finish, spawn_worker, Summary, TRIAL};
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;

const MAX_LEASE_SECONDS: u64 = 30;
static BOOK: parking_lot::Mutex<Book> = parking_lot::Mutex::new(Book { current: None });

#[derive(PartialEq, Eq)]
pub(crate) struct Owner<'a> {
    pub(crate) user: &'a str,
    pub(crate) session: &'a str,
    pub(crate) expires_at: i64,
}

struct Pending {
    user: String,
    session: String,
    generation: uuid::Uuid,
    deadline: Instant,
}

struct Book {
    current: Option<Pending>,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(crate) enum Error {
    Disabled,
    Busy,
    Missing,
    Expired,
    Worker,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct Issued {
    grant: String,
    expires_in_seconds: u64,
}

impl Pending {
    fn belongs(&self, owner: &Owner<'_>) -> bool {
        self.user == owner.user && self.session == owner.session
    }

    fn issued(&self, now: Instant) -> Issued {
        let remaining = self.deadline.saturating_duration_since(now);
        Issued {
            grant: self.generation.to_string(),
            expires_in_seconds: remaining.as_secs().max(1),
        }
    }
}

impl Book {
    fn issue(&mut self, owner: &Owner<'_>, now: Instant, ttl: Duration) -> Result<Issued, Error> {
        if let Some(old) = &self.current {
            if old.deadline > now {
                return old
                    .belongs(owner)
                    .then(|| old.issued(now))
                    .ok_or(Error::Busy);
            }
        }
        let grant = Pending {
            user: owner.user.to_owned(),
            session: owner.session.to_owned(),
            generation: uuid::Uuid::new_v4(),
            deadline: now.checked_add(ttl).ok_or(Error::Expired)?,
        };
        let issued = grant.issued(now);
        self.current = Some(grant);
        Ok(issued)
    }

    fn revoke(&mut self, owner: &Owner<'_>, generation: uuid::Uuid, now: Instant) -> bool {
        let matching = self
            .current
            .as_ref()
            .filter(|g| g.generation == generation && g.belongs(owner));
        if let Some(grant) = matching {
            let was_pending = grant.deadline > now;
            self.current = None;
            was_pending
        } else {
            false
        }
    }

    fn consume(
        &mut self,
        owner: &Owner<'_>,
        generation: uuid::Uuid,
        now: Instant,
    ) -> Result<(), Error> {
        let g = self
            .current
            .as_ref()
            .filter(|g| g.generation == generation && g.belongs(owner))
            .ok_or(Error::Missing)?;
        let expired = g.deadline <= now;
        self.current = None;
        if expired {
            Err(Error::Expired)
        } else {
            Ok(())
        }
    }
}

fn remaining(owner: &Owner<'_>) -> Result<Duration, Error> {
    let seconds = owner
        .expires_at
        .saturating_sub(chrono::Utc::now().timestamp());
    let seconds = u64::try_from(seconds).unwrap_or(0).min(MAX_LEASE_SECONDS);
    if seconds == 0 {
        Err(Error::Expired)
    } else {
        Ok(Duration::from_secs(seconds))
    }
}

pub(crate) fn issue(owner: &Owner<'_>) -> Result<Issued, Error> {
    let mut book = BOOK.lock();
    if !enabled() {
        book.current = None;
        return Err(Error::Disabled);
    }
    book.issue(owner, Instant::now(), remaining(owner)?)
}

pub(crate) fn revoke(owner: &Owner<'_>, generation: uuid::Uuid) -> bool {
    BOOK.lock().revoke(owner, generation, Instant::now())
}

/// The lock linearizes cancellation of a *pending* authorization with spawn.
/// The single process permit is retained by the reaper even on HTTP disconnect.
pub(crate) fn start(
    owner: &Owner<'_>,
    generation: uuid::Uuid,
    session_active: impl FnOnce() -> bool,
) -> Result<JoinHandle<anyhow::Result<Summary>>, Error> {
    let mut book = BOOK.lock();
    if !enabled() {
        book.current = None;
        return Err(Error::Disabled);
    }
    remaining(owner)?;
    if !session_active() {
        return Err(Error::Expired);
    }
    let permit = TRIAL.try_acquire().map_err(|_| Error::Busy)?;
    book.consume(owner, generation, Instant::now())?;
    let child = spawn_worker().map_err(|_| Error::Worker)?;
    Ok(tokio::spawn(async move {
        let _permit = permit;
        finish(child).await
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorization_is_single_use_bound_and_expires() {
        let one = Owner {
            user: "operator",
            session: "one",
            expires_at: 0,
        };
        let other = Owner {
            user: "operator",
            session: "other",
            expires_at: 0,
        };
        let now = Instant::now();
        let ttl = Duration::from_secs(2);
        let mut book = Book { current: None };
        let first = book.issue(&one, now, ttl).unwrap();
        let generation = uuid::Uuid::parse_str(&first.grant).unwrap();
        assert_eq!(book.issue(&one, now, ttl).unwrap().grant, first.grant);
        assert_eq!(book.issue(&other, now, ttl).unwrap_err(), Error::Busy);
        assert_eq!(book.consume(&other, generation, now), Err(Error::Missing));
        assert!(!book.revoke(&other, generation, now));
        assert!(book.revoke(&one, generation, now));
        let next = uuid::Uuid::parse_str(&book.issue(&one, now, ttl).unwrap().grant).unwrap();
        assert_ne!(next, generation);
        assert_eq!(book.consume(&one, generation, now), Err(Error::Missing));
        assert_eq!(book.consume(&one, next, now), Ok(()));
        assert_eq!(book.consume(&one, next, now), Err(Error::Missing));
        let expired = uuid::Uuid::parse_str(&book.issue(&one, now, ttl).unwrap().grant).unwrap();
        assert_eq!(book.consume(&one, expired, now + ttl), Err(Error::Expired));
        assert!(book.current.is_none());
    }

    #[test]
    fn two_callers_cannot_consume_the_same_generation() {
        let now = Instant::now();
        let owner = Owner {
            user: "operator",
            session: "same",
            expires_at: 1,
        };
        let mut book = Book { current: None };
        let issued = book.issue(&owner, now, Duration::from_secs(2)).unwrap();
        let generation = uuid::Uuid::parse_str(&issued.grant).unwrap();
        let book = parking_lot::Mutex::new(book);
        let both = std::sync::Barrier::new(2);
        let accepted = std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            for _ in 0..2 {
                jobs.push(scope.spawn(|| {
                    both.wait();
                    book.lock().consume(&owner, generation, now).is_ok()
                }));
            }
            jobs.into_iter()
                .map(|job| job.join().unwrap())
                .filter(|accepted| *accepted)
                .count()
        });
        assert_eq!(accepted, 1);
        assert!(book.lock().current.is_none());
    }
}
