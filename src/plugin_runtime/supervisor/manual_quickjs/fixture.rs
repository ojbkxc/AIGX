//! Synthetic authority only. There is no production grant issuer or script source here.
use super::*;

pub(in crate::plugin_runtime::supervisor) struct Example {
    grant: Grant,
    active: Binding,
    script: String,
}

pub(in crate::plugin_runtime::supervisor) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(CREATE_SPENDS)?;
    db.execute_batch("CREATE TABLE synthetic_authority (live INTEGER NOT NULL); INSERT INTO synthetic_authority VALUES(1);")?;
    Ok(())
}

impl Example {
    pub(in crate::plugin_runtime::supervisor) fn new(
        script: &str,
        worker: [u8; 32],
    ) -> Result<Self> {
        let spec = TaskSpec::parse(script)?;
        let active = Binding {
            installation: Uuid::from_u128(4),
            revision: 1,
            plugin: spec.id,
            version: spec.version,
            receipt: [5; 32],
            stage: [6; 32],
            archive: [7; 32],
            entry: Sha256::digest(script.as_bytes()).into(),
            entry_len: script.len(),
            permissions: [8; 32],
            worker,
        };
        let grant = Grant {
            id: Uuid::from_u128(1),
            instance: Uuid::from_u128(2),
            operator: Uuid::from_u128(3),
            action: "cube".into(),
            expires_ms: now_ms()? + 60000,
            binding: active.clone(),
        };
        Ok(Self {
            grant,
            active,
            script: script.into(),
        })
    }

    pub(in crate::plugin_runtime::supervisor) fn reset_fixture(
        script: &str,
        pin: [u8; 32],
        id: u128,
    ) -> Result<Self> {
        let mut fixture = Self::new(script, pin)?;
        fixture.grant.id = Uuid::from_u128(id);
        fixture.grant.action = "reset_baseline".into();
        Ok(fixture)
    }

    pub(in crate::plugin_runtime::supervisor) fn request(&self) -> Request<'_> {
        Request {
            instance: self.grant.instance,
            operator: self.grant.operator,
            grant: self.grant.id,
            action: &self.grant.action,
        }
    }
}

impl Authority for Example {
    fn current(&self, tx: &Transaction<'_>, id: Uuid) -> Result<(Grant, Binding)> {
        let live: i64 = tx.query_row("SELECT live FROM synthetic_authority", [], |r| r.get(0))?;
        ensure!(
            id == self.grant.id && live == 1,
            "no active synthetic grant"
        );
        Ok((self.grant.clone(), self.active.clone()))
    }
    fn entry(&self, _: &Transaction<'_>, _: &Binding) -> Result<String> {
        Ok(self.script.clone())
    }
}

/// Integration fixture shaped like the private custody install and authoritative
/// receipt contracts: a disabled row and a fresh receipt are prerequisites, not
/// authority. Tests deliberately do not reimplement or import the production SQL.
pub(in crate::plugin_runtime::supervisor) struct IntentAuthority(
    pub(in crate::plugin_runtime::supervisor) Example,
);
impl IntentAuthority {
    pub(in crate::plugin_runtime::supervisor) fn prepare(&self, db: &Connection) -> Result<()> {
        initialize(db)?;
        db.execute_batch("
            CREATE TABLE fixture_receipt(instance BLOB, digest BLOB, live INTEGER);
            CREATE TABLE fixture_install(id BLOB, revision INTEGER, receipt BLOB, permissions BLOB, enabled INTEGER);
            CREATE TABLE fixture_intent(id BLOB PRIMARY KEY, instance BLOB, actor BLOB, action TEXT, expires INTEGER)
        ")?;
        let g = &self.0.grant;
        let b = &self.0.active;
        db.execute(
            "INSERT INTO fixture_receipt VALUES(?1,?2,1)",
            rusqlite::params![&g.instance.as_bytes()[..], &b.receipt[..]],
        )?;
        db.execute(
            "INSERT INTO fixture_install VALUES(?1,?2,?3,?4,0)",
            rusqlite::params![
                &b.installation.as_bytes()[..],
                i64::try_from(b.revision)?,
                &b.receipt[..],
                &b.permissions[..]
            ],
        )?;
        Ok(())
    }
    pub(in crate::plugin_runtime::supervisor) fn confirm(
        &self,
        db: &mut Connection,
        actor: Uuid,
        action: &str,
    ) -> Result<()> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let g = &self.0.grant;
        ensure!(
            actor == g.operator && action == g.action && g.expires_ms > now_ms()?,
            "operator did not confirm this action"
        );
        self.verify_custody(&tx)?;
        tx.execute(
            "INSERT INTO fixture_intent VALUES(?1,?2,?3,?4,?5)",
            rusqlite::params![
                &g.id.as_bytes()[..],
                &g.instance.as_bytes()[..],
                &actor.as_bytes()[..],
                action,
                g.expires_ms
            ],
        )?;
        tx.commit()?;
        Ok(())
    }
    fn verify_custody(&self, tx: &Transaction<'_>) -> Result<()> {
        let g = &self.0.grant;
        let b = &self.0.active;
        let live:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM fixture_receipt r JOIN fixture_install i ON i.receipt=r.digest
          WHERE r.instance=?1 AND r.digest=?2 AND r.live=1 AND i.id=?3 AND i.revision=?4 AND i.permissions=?5 AND i.enabled=0)",rusqlite::params![&g.instance.as_bytes()[..],&b.receipt[..],&b.installation.as_bytes()[..], i64::try_from(b.revision)?, &b.permissions[..]],|r|r.get(0))?;
        ensure!(
            live,
            "exact disabled custody record and live receipt unavailable"
        );
        Ok(())
    }
    pub(in crate::plugin_runtime::supervisor) fn confirm_reset(
        &self,
        db: &mut Connection,
    ) -> Result<()> {
        self.confirm(db, self.0.grant.operator, "reset_baseline")
    }

    pub(in crate::plugin_runtime::supervisor) fn confirm_cube(
        &self,
        db: &mut Connection,
    ) -> Result<()> {
        self.confirm(db, self.0.grant.operator, "cube")
    }
}
impl Authority for IntentAuthority {
    fn current(&self, tx: &Transaction<'_>, id: Uuid) -> Result<(Grant, Binding)> {
        self.verify_custody(tx)?;
        let (g, b) = self.0.current(tx, id)?;
        let confirmed:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM fixture_intent WHERE id=?1 AND instance=?2 AND actor=?3 AND action=?4 AND expires=?5)", rusqlite::params![&id.as_bytes()[..],&g.instance.as_bytes()[..],&g.operator.as_bytes()[..],g.action,g.expires_ms],|r|r.get(0))?;
        ensure!(confirmed, "no separate operator intent");
        Ok((g, b))
    }
    fn entry(&self, tx: &Transaction<'_>, binding: &Binding) -> Result<String> {
        self.0.entry(tx, binding)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const SCRIPT:&str="/* @agent2api-task-plugin\n{\"id\":\"one-shot\",\"name\":\"One shot\",\"version\":\"1.0.0\"}\n*/\nexport async function onAction(){return 27;}";
    struct Count(AtomicUsize, bool);
    impl Isolated for Count {
        type Started = ();
        fn checked_pin(&self) -> Result<[u8; 32]> {
            Ok([9; 32])
        }
        fn launch(&self, job: RunJob) -> Result<()> {
            ensure!(matches!(job.payload,RunPayload::Task{action:Some(ref a),..} if a=="cube"));
            self.0.fetch_add(1, Ordering::SeqCst);
            ensure!(!self.1, "synthetic launch failure");
            Ok(())
        }
    }
    #[test]
    fn receipt_revocation_and_permission_drift_do_not_admit_a_confirmed_intent() -> Result<()> {
        for stmt in [
            "UPDATE fixture_receipt SET live=0",
            "UPDATE fixture_install SET permissions=zeroblob(32)",
            "UPDATE fixture_receipt SET instance=zeroblob(16)",
        ] {
            let mut db = Connection::open_in_memory()?;
            let a = IntentAuthority(Example::new(SCRIPT, [9; 32])?);
            let s = Count(0.into(), false);
            a.prepare(&db)?;
            assert!(a.confirm(&mut db, Uuid::nil(), "cube").is_err());
            a.confirm_cube(&mut db)?;
            db.execute(stmt, [])?;
            assert!(dispatch(&mut db, Some(&a), Some(&s), &a.0.request()).is_err());
            assert_eq!(s.0.load(Ordering::SeqCst), 0);
        }
        Ok(())
    }
    #[test]
    fn unavailable_or_mismatched_authority_never_starts() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        let mut a = Example::new(SCRIPT, [9; 32])?;
        let s = Count(0.into(), false);
        assert!(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_err());
        initialize(&db)?;
        assert!(dispatch(&mut db, None::<&Example>, Some(&s), &a.request()).is_err());
        assert!(dispatch(&mut db, Some(&a), None::<&Count>, &a.request()).is_err());
        let mut q = a.request();
        q.operator = Uuid::from_u128(11);
        assert!(dispatch(&mut db, Some(&a), Some(&s), &q).is_err());
        q.operator = a.grant.operator;
        q.action = "other";
        assert!(dispatch(&mut db, Some(&a), Some(&s), &q).is_err());
        a.active.revision += 1;
        assert!(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_err());
        a.active = a.grant.binding.clone();
        a.grant.expires_ms = 0;
        assert!(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_err());
        assert_eq!(s.0.load(Ordering::SeqCst), 0);
        Ok(())
    }
    #[test]
    fn revoke_between_reservation_and_handoff_cannot_rearm() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("authority.sqlite");
        let mut db = Connection::open(&path)?;
        initialize(&db)?;
        let other = Connection::open(&path)?;
        let a = Example::new(SCRIPT, [9; 32])?;
        let s = Count(0.into(), false);
        let q = a.request();
        let spent = reserve(&mut db, &a, &q, [9; 32])?;
        other.execute("UPDATE synthetic_authority SET live=0", [])?;
        assert!(handoff(&mut db, &a, &s, &q, spent, [9; 32]).is_err());
        other.execute("UPDATE synthetic_authority SET live=1", [])?;
        drop(db);
        assert!(dispatch(&mut Connection::open(&path)?, Some(&a), Some(&s), &q).is_err());
        assert_eq!(s.0.load(Ordering::SeqCst), 0);
        Ok(())
    }
    #[test]
    fn changed_bytes_and_ambiguous_launch_both_burn_grant() -> Result<()> {
        for corrupt in [true, false] {
            let mut db = Connection::open_in_memory()?;
            initialize(&db)?;
            let mut a = Example::new(SCRIPT, [9; 32])?;
            let s = Count(0.into(), true);
            if corrupt {
                a.script.push(' ');
            }
            assert!(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_err());
            a.script = SCRIPT.into();
            assert!(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_err());
            assert_eq!(s.0.load(Ordering::SeqCst), usize::from(!corrupt));
        }
        Ok(())
    }
    #[test]
    fn simultaneous_independent_connections_start_once() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("authority.sqlite");
        initialize(&Connection::open(&path)?)?;
        let a = Example::new(SCRIPT, [9; 32])?;
        let s = Count(0.into(), false);
        let gate = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let attempt = || -> Result<bool> {
                let mut db = Connection::open(&path)?;
                db.busy_timeout(std::time::Duration::from_secs(3))?;
                gate.wait();
                Ok(dispatch(&mut db, Some(&a), Some(&s), &a.request()).is_ok())
            };
            let x = scope.spawn(attempt);
            let y = scope.spawn(attempt);
            Ok::<_, anyhow::Error>((x.join().unwrap()?, y.join().unwrap()?))
        })?;
        assert_ne!(results.0, results.1);
        assert_eq!(s.0.load(Ordering::SeqCst), 1);
        Ok(())
    }
}
