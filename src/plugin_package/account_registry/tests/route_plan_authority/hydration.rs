//! Bounded, off-path handoff. No publication or request-path integration.
use super::*;
use crate::plugin_package::provider_accounts::route_plan_probe::{
    hydrate_route_and_provider, PairedStamp,
};
use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

mod publication;

struct LocalPlanHydrator {
    store: Arc<FileStore>,
    slot: Arc<Semaphore>,
}

impl LocalPlanHydrator {
    fn new(store: Arc<FileStore>) -> Self {
        Self {
            store,
            slot: Arc::new(Semaphore::new(1)),
        }
    }

    async fn prepare(&self) -> anyhow::Result<Prepared> {
        let store = Arc::clone(&self.store);
        // No backlog and no unbounded reads on the Tokio worker pool. If the
        // caller is dropped the permit still follows the blocking job/result.
        let permit = Arc::clone(&self.slot)
            .try_acquire_owned()
            .map_err(|_| anyhow::anyhow!("local plan hydration busy"))?;
        tokio::task::spawn_blocking(move || {
            let (routes, providers, stamp) = hydrate_route_and_provider::<Book>(&store, KEY)?;
            routes.validate()?;
            Ok(Prepared {
                snapshot: PlanSnapshot { routes, providers },
                stamp,
                store,
                _permit: permit,
            })
        })
        .await?
    }
}

struct Prepared {
    snapshot: PlanSnapshot,
    stamp: PairedStamp,
    store: Arc<FileStore>,
    _permit: OwnedSemaphorePermit,
}

impl Prepared {
    async fn finish(self) -> anyhow::Result<Arc<PlanSnapshot>> {
        // A handoff sample only, not permission to dispatch. A production
        // writer coordinator must retain the fence through atomic publication.
        let Self {
            snapshot,
            stamp,
            store,
            _permit: permit,
        } = self;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            anyhow::ensure!(
                stamp.still_matches(&store, KEY)?,
                "local plugin authority changed during hydration"
            );
            Ok(Arc::new(snapshot))
        })
        .await?
    }
}

#[tokio::test(flavor = "current_thread")]
async fn off_path_handoff_rejects_each_stale_side_and_rehydrates_after_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
    let writer = FileStore::open(dir.path().to_owned()).unwrap();
    let (a, b) = publish_two(&store);
    let accounts = ProviderAccounts::new(&writer, dir.path().to_owned()).unwrap();
    let provider = provider_account(&accounts, &a, a.source_lock.clone());
    let provider_b = provider_account(&accounts, &b, b.source_lock.clone());
    assert_eq!(
        accept_fixture_session(&accounts, &provider, false, 1, NOW, None),
        2
    );
    assert_eq!(
        accept_fixture_session(&accounts, &provider_b, false, 1, NOW, None),
        2
    );
    let hydrator = LocalPlanHydrator::new(Arc::clone(&store));

    let provider_stale = hydrator.prepare().await.unwrap();
    assert!(matches!(
        hydrator.prepare().await,
        Err(error) if error.to_string() == "local plan hydration busy"
    ));
    assert_eq!(
        accept_fixture_session(&accounts, &provider, true, 2, NOW + 3, None),
        3
    );
    assert!(matches!(
        provider_stale.finish().await,
        Err(error) if error.to_string() == "local plugin authority changed during hydration"
    ));

    let route_stale = hydrator.prepare().await.unwrap();
    let registry = Registry::with_runtime(&writer, true).unwrap();
    configure_channel(
        &registry,
        "route-main",
        1,
        PluginRouteMode::Ordinary,
        vec![route_account(&a.id, PluginRouteRole::Primary, 20, 1, true)],
    )
    .unwrap();
    assert!(matches!(
        route_stale.finish().await,
        Err(error) if error.to_string() == "local plugin authority changed during hydration"
    ));

    drop(hydrator.prepare().await.unwrap());
    let current = hydrator.prepare().await.unwrap().finish().await.unwrap();
    let production_reads_before = store.get_calls();
    let plan = current.plan(&a.id, MODEL, ALIAS, true, NOW + 6).unwrap();
    assert_eq!(
        plan.provider.identity(),
        (provider.as_str(), TENANT, "fixture-provider", 3, 3)
    );
    assert_eq!(plan.binding.priority, 20);
    assert!(current.plan(&b.id, MODEL, ALIAS, true, NOW + 6).is_err());
    for _ in 0..32 {
        assert!(current.still_current(&plan, NOW + 7));
    }
    assert_eq!(store.get_calls(), production_reads_before);

    let pending = hydrator.prepare().await.unwrap();
    writer.delete(KEY).unwrap();
    assert!(pending.finish().await.is_err());
    assert!(hydrator.prepare().await.is_err());
}
