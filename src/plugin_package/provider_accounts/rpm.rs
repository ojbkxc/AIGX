//! Manual policy for actual outbound conversation attempts, not logical
//! downstream requests, usage jobs, login, or money. No waiting / refunds.
use super::*;
const MAX: usize = 600;
const WINDOW: u64 = 60_000;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    revision: u64,
    owner: String,
    limit: u16,
    attempts: Vec<u64>,
}
impl Policy {
    fn valid(&self) -> bool {
        usize::from(self.limit) <= MAX
            && self.attempts.len() <= MAX
            && self.attempts.windows(2).all(|w| w[0] <= w[1])
            && (self.revision == 0
                && self.owner.is_empty()
                && self.limit == 0
                && self.attempts.is_empty()
                || self.revision > 0 && canonical_uuid(&self.owner))
    }
    fn reserve(&mut self, now: u64) -> anyhow::Result<()> {
        anyhow::ensure!(self.valid(), Refusal::Corrupt);
        if self.limit == 0 {
            return Ok(());
        }
        anyhow::ensure!(
            self.attempts.last().is_none_or(|last| *last <= now),
            Refusal::Conflict
        );
        self.attempts.retain(|at| now.saturating_sub(*at) < WINDOW);
        anyhow::ensure!(
            self.attempts.len() < usize::from(self.limit),
            Refusal::Capacity
        );
        self.attempts.push(now);
        Ok(())
    }
    fn view(&self, account_id: &str, supported: bool, now: u64) -> Value {
        // Disabled policies do not record attempts; missing data must not become a zero.
        // A write recorded after this read's clock sample is not a coherent snapshot.
        let observation =
            (supported && self.limit > 0 && self.attempts.last().is_none_or(|last| *last <= now))
                .then(|| {
                    let used = self
                        .attempts
                        .iter()
                        .filter(|at| now - **at < WINDOW)
                        .count();
                    json!({"checked_at_ms":now,"counted_attempts":used})
                });
        json!({"account_id":account_id,"policy_revision":self.revision,"max_rpm":self.limit,
            "storage_supports_enable":supported,"window_observation":observation,
            "scope":"native_plugin_conversation_attempts","window_ms":WINDOW,
            "external_executor_when_enabled":"blocked","waiting_supported":false})
    }
}
fn key(route: &str) -> anyhow::Result<String> {
    anyhow::ensure!(canonical_uuid(route), Refusal::Input);
    Ok(format!("plugin_provider_account_rpm:v1:{route}"))
}
fn read(store: &FileStore, route: &str) -> anyhow::Result<Policy> {
    let p = store.get::<Policy>(&key(route)?)?.unwrap_or_default();
    anyhow::ensure!(p.valid(), Refusal::Corrupt);
    Ok(p)
}
pub(crate) fn enabled(store: &FileStore, route: &str) -> anyhow::Result<bool> {
    Ok(read(store, route)?.limit != 0)
}
/// Clear a pre-enrollment's RPM policy when its owning account is deleted so a
/// newly bound account reusing the same `pre_enroll_account_id` is not locked
/// out with permanent `409 Conflict`.
pub(crate) fn clear_for_owner(store: &FileStore, route: &str, owner: &str) -> anyhow::Result<()> {
    let k = key(route)?;
    let Some(p) = store.get::<Policy>(&k)? else {
        return Ok(());
    };
    if p.owner == owner {
        store.delete(&k)?;
    }
    Ok(())
}
impl ProviderAccounts<'_> {
    pub(crate) fn rpm_policy(
        &self,
        id: &str,
        update: Option<(u64, u64, u16)>,
        actor: String,
    ) -> anyhow::Result<Value> {
        let observed_at = runtime_now_ms();
        let before = self.get(id, observed_at)?;
        let supported = self.store.with_sqlite(|_| ()).is_some();
        let route = before
            .pre_enroll_account_id
            .clone()
            .ok_or(Refusal::EvidenceMissing)?;
        let Some((expected, policy_rev, limit)) = update else {
            let p = read(self.store, &route)?;
            anyhow::ensure!(p.revision == 0 || p.owner == id, Refusal::Conflict);
            return Ok(p.view(id, supported, observed_at));
        };
        anyhow::ensure!(
            usize::from(limit) <= MAX && actor_valid(&actor),
            Refusal::Input
        );
        // SQLite shares the clock of its local writer(s). Do not enable on
        // multiple PG hosts using independent application clocks.
        anyhow::ensure!(limit == 0 || supported, Refusal::Storage);
        let id = id.to_owned();
        let p=self.store.mutate_local_with_read_dependency::<Policy,Book,_>(&key(&route)?, KEY, move |prior,book| {
            let book=book.ok_or(Refusal::NotFound)?; book.validate()?;
            let account=view_for_pre_enrollment(&book,&route,runtime_now_ms())?;
            anyhow::ensure!(account.id==id && account.revision==expected && account.status != Status::Revoked, Refusal::Conflict);
            let mut p=prior.unwrap_or_default(); anyhow::ensure!(p.valid(),Refusal::Corrupt);
            anyhow::ensure!(p.revision==policy_rev && (p.revision==0 || p.owner==id),Refusal::Conflict);
            p.limit=limit; p.owner=id; p.revision=p.revision.checked_add(1).ok_or(Refusal::Capacity)?;
            // Edits do not reset the rolling window.
            let event=(format!("plugin_provider_account_rpm_audit:v1:{}:{}",route,p.revision),
                json!({"actor":actor,"max_rpm":limit,"account_id":p.owner,"policy_revision":p.revision}));
            Ok((p,vec![event]))
        })?;
        Ok(p.view(&p.owner, supported, observed_at))
    }
}
pub(crate) fn admit(
    store: &FileStore,
    route: &str,
    context: &crate::plugin_runtime::transport::RouteAccountContext,
) -> anyhow::Result<()> {
    if !enabled(store, route)? {
        return Ok(());
    }
    anyhow::ensure!(store.with_sqlite(|_| ()).is_some(), Refusal::Storage);
    let k = key(route)?;
    let route = route.to_owned();
    let context = context.clone();
    store.mutate_local_with_read_dependency::<Policy, Book, _>(&k, KEY, move |prior, book| {
        let mut p = prior.ok_or(Refusal::Conflict)?;
        let book = book.ok_or(Refusal::NotFound)?;
        book.validate()?;
        let now = runtime_now_ms();
        let current = view_for_pre_enrollment(&book, &route, now)?;
        anyhow::ensure!(
            p.owner == current.id
                && current.id == context.account_id
                && current.tenant_id == context.tenant_id
                && current.generation == context.account_generation
                && current.dispatch_eligible()
                && current.status == Status::Active
                && current.credential_present()
                && context.source_lock.as_deref()
                    == Some(source_lock_evidence(&current.source_lock).as_str()),
            Refusal::Conflict
        );
        p.reserve(now)?;
        Ok((p, vec![]))
    })?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_snapshot_matches_admission_boundary_without_reserving_or_resetting() {
        let mut p = Policy {
            revision: 1,
            owner: Uuid::new_v4().to_string(),
            limit: 1, // a just-lowered limit may be below the recorded count
            attempts: vec![1_000, 9_000],
        };
        let read = |p: &Policy, supported, now| p.view(&p.owner, supported, now);
        let snapshot = read(&p, true, 60_999);
        assert_eq!(snapshot["account_id"], p.owner);
        assert_eq!(snapshot["window_observation"]["counted_attempts"], 2);
        assert_eq!(
            read(&p, true, 61_000)["window_observation"]["counted_attempts"],
            1
        );
        assert_eq!(
            read(&p, true, 69_000)["window_observation"]["counted_attempts"],
            0
        );
        assert!(read(&p, true, 8_000)["window_observation"].is_null());
        assert!(read(&p, false, 69_000)["window_observation"].is_null());
        p.limit = 0;
        assert!(read(&p, true, 69_000)["window_observation"].is_null());
        assert_eq!(p.attempts, vec![1_000, 9_000]);
    }

    #[test]
    fn rolling_window_bounds_and_does_not_refund_started_attempts() {
        let mut p = Policy {
            revision: 1,
            owner: Uuid::new_v4().to_string(),
            limit: 2,
            attempts: vec![],
        };
        p.reserve(1_000).unwrap();
        p.reserve(9_000).unwrap();
        assert!(p.reserve(60_999).is_err());
        assert!(p.reserve(999).is_err());
        p.reserve(61_000).unwrap();
        assert_eq!(p.attempts, vec![9_000, 61_000]);
        assert!(p.reserve(61_000).is_err());
        p.limit = 0;
        p.reserve(61_001).unwrap();
        p.limit = 1;
        assert!(p.reserve(61_002).is_err());
    }
}
