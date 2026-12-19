//! Joint test-only fence: observe the plan under both writer exclusions.
use super::*;
use crate::plugin_runtime::{
    registry::{publication_probe::RunnerPublicationPin, PluginRunner, RunnerRegistry},
    EventSender, InvocationRequest, PluginFamily, RuntimeFailure,
};
use std::sync::atomic::{AtomicUsize, Ordering};

struct PreparedPublication {
    pair: Prepared,
    runner: RunnerPublicationPin,
    account_id: String,
    source: Lock,
    model: String,
    alias: String,
}

impl PreparedPublication {
    async fn prepare(
        hydrator: &LocalPlanHydrator,
        runners: &RunnerRegistry,
        account: &Account,
        model: &str,
        alias: &str,
    ) -> anyhow::Result<Self> {
        // Pin the incumbent runner before taking the durable snapshot. A
        // replacement during either prepare or handoff cannot be substituted.
        let runner = runners
            .test_publication_pin(
                account.source_lock.id(),
                account.source_lock.version(),
                account.source_lock.archive_sha256(),
            )
            .ok_or_else(|| anyhow::anyhow!("no current exact runner for publication"))?;
        Ok(Self {
            pair: hydrator.prepare().await?,
            runner,
            account_id: account.id.clone(),
            source: account.source_lock.clone(),
            model: model.to_owned(),
            alias: alias.to_owned(),
        })
    }

    async fn observe_at_publication(
        self,
        runners: RunnerRegistry,
        now_ms: u64,
        observe: impl FnOnce(&PlannedRouteEvidence, u64) -> anyhow::Result<()> + Send + 'static,
    ) -> anyhow::Result<()> {
        let Self {
            pair,
            runner,
            account_id,
            source,
            model,
            alias,
        } = self;
        let Prepared {
            snapshot,
            stamp,
            store,
            _permit: permit,
        } = pair;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            stamp.with_current_under_writer(&store, KEY, || {
                runners
                    .with_current_publication_pin(&runner, || {
                        let plan = snapshot.plan(&account_id, &model, &alias, true, now_ms)?;
                        anyhow::ensure!(
                            plan.provider.matches_source(&source),
                            "planned route source changed before publication"
                        );
                        observe(&plan, runner.generation())
                    })
                    .ok_or_else(|| anyhow::anyhow!("runner changed before publication"))?
            })
        })
        .await?
    }
}

struct SyntheticProvider {
    digest: String,
    calls: AtomicUsize,
}

impl SyntheticProvider {
    fn new(digest: &str) -> Arc<Self> {
        Arc::new(Self {
            digest: digest.into(),
            calls: AtomicUsize::new(0),
        })
    }
}

#[async_trait::async_trait]
impl PluginRunner for SyntheticProvider {
    fn family(&self) -> PluginFamily {
        PluginFamily::AgentWasm
    }

    fn package_digest(&self) -> Option<String> {
        Some(self.digest.clone())
    }

    async fn invoke(
        &self,
        _request: InvocationRequest,
        _events: Option<EventSender>,
    ) -> Result<Value, RuntimeFailure> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        panic!("publication observation must not invoke the runner")
    }
}

#[tokio::test(flavor = "current_thread")]
async fn publication_fences_each_durable_change_and_the_real_runner_incarnation() {
    let dir = tempfile::tempdir().unwrap();
    let reader = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
    let writer = Arc::new(FileStore::open(dir.path().to_owned()).unwrap());
    let (a, _) = publish_two(&reader);
    let accounts = ProviderAccounts::new(&writer, dir.path().to_owned()).unwrap();
    let provider = provider_account(&accounts, &a, a.source_lock.clone());
    assert_eq!(
        accept_fixture_session(&accounts, &provider, false, 1, NOW, None),
        2
    );
    let initial = SyntheticProvider::new(a.source_lock.archive_sha256());
    let new = SyntheticProvider::new(a.source_lock.archive_sha256());
    let runners = RunnerRegistry::new();
    runners
        .install_and_activate(PLUGIN_ID, PLUGIN_VERSION, 10, initial.clone())
        .unwrap();
    assert!(runners
        .test_publication_pin(PLUGIN_ID, PLUGIN_VERSION, &"c".repeat(64))
        .is_none());
    let hydrator = LocalPlanHydrator::new(Arc::clone(&reader));
    let prepare = || PreparedPublication::prepare(&hydrator, &runners, &a, MODEL, ALIAS);
    let no_observation = |_: &PlannedRouteEvidence, _: u64| -> anyhow::Result<()> {
        panic!("a stale publication candidate must not reach the observer")
    };

    let provider_stale = prepare().await.unwrap();
    assert_eq!(
        accept_fixture_session(&accounts, &provider, true, 2, NOW + 3, None),
        3
    );
    assert!(matches!(
        provider_stale.observe_at_publication(runners.clone(), NOW + 6, no_observation).await,
        Err(error) if error.to_string() == "durable plugin authority changed before publication"
    ));

    let route_stale = prepare().await.unwrap();
    configure_channel(
        &Registry::with_runtime(&writer, true).unwrap(),
        "route-main",
        1,
        PluginRouteMode::Ordinary,
        vec![route_account(&a.id, PluginRouteRole::Primary, 20, 1, true)],
    )
    .unwrap();
    assert!(matches!(
        route_stale.observe_at_publication(runners.clone(), NOW + 6, no_observation).await,
        Err(error) if error.to_string() == "durable plugin authority changed before publication"
    ));

    let runner_stale = prepare().await.unwrap();
    runners
        .install_and_activate(PLUGIN_ID, PLUGIN_VERSION, 11, new.clone())
        .unwrap();
    assert!(matches!(
        runner_stale.observe_at_publication(runners.clone(), NOW + 6, no_observation).await,
        Err(error) if error.to_string() == "runner changed before publication"
    ));
    let runner_aba = prepare().await.unwrap();
    runners.disable(PLUGIN_ID).unwrap();
    runners.enable(PLUGIN_ID).unwrap();
    assert!(matches!(
        runner_aba.observe_at_publication(runners.clone(), NOW + 6, no_observation).await,
        Err(error) if error.to_string() == "runner changed before publication"
    ));

    let candidate = prepare().await.unwrap();
    let contender = Arc::clone(&writer);
    let writer_probe = runners.clone();
    let observed_provider = provider.clone();
    let observed_account = a.id.clone();
    candidate
        .observe_at_publication(runners.clone(), NOW + 6, move |plan, generation| {
            assert_eq!(generation, 11);
            assert_eq!(plan.binding.account_id, observed_account);
            assert_eq!(plan.binding.model_id, MODEL);
            assert_eq!(plan.binding.public_model, ALIAS);
            assert_eq!(plan.binding.priority, 20);
            assert_eq!(
                plan.provider.identity(),
                (observed_provider.as_str(), TENANT, "fixture-provider", 3, 3),
            );
            assert!(writer_probe.test_publication_writer_is_reserved());
            // Neither durable row may be replaced across the decision, even
            // from a second independent DB connection. No sleep/timing check.
            contender
                .with_sqlite(|conn| {
                    conn.busy_timeout(std::time::Duration::ZERO).unwrap();
                    for key in [KEY, "plugin_provider_accounts:v1"] {
                        let error = conn
                            .execute("DELETE FROM kv WHERE key = ?1", [key])
                            .unwrap_err();
                        assert!(matches!(
                            error,
                            rusqlite::Error::SqliteFailure(db, _)
                                if db.code == rusqlite::ErrorCode::DatabaseBusy
                        ));
                    }
                })
                .unwrap();
            Ok(())
        })
        .await
        .unwrap();

    // External writer may commit after the observer returns. No durable
    // permission was recorded, no cache/lease survives, and a waiting
    // candidate issued under the prior generation still cannot publish.
    let revoked_candidate = prepare().await.unwrap();
    accounts
        .revoke(
            TENANT,
            &provider,
            ActionInput {
                expected_revision: 3,
                actor: ACTOR.into(),
            },
            NOW + 7,
        )
        .unwrap();
    assert!(revoked_candidate
        .observe_at_publication(runners.clone(), NOW + 8, no_observation)
        .await
        .is_err());
    assert_eq!(initial.calls.load(Ordering::Relaxed), 0);
    assert_eq!(new.calls.load(Ordering::Relaxed), 0);
    assert!(runners.status().iter().all(|slot| slot.active_leases == 0));
}
