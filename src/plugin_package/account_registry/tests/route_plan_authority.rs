//! Exercises a typed planned binding without changing the production selector.
use super::*;
use crate::plugin_package::provider_accounts::{
    route_plan_probe::{capture_route_and_provider, ProviderPlanEvidence, ProviderSnapshot},
    ActionInput, BeginInput, CompleteInput, CreateInput, CredentialMaterial, ProviderAccounts,
};

mod hydration;

const ALIAS: &str = "shared-public";
const MODEL: &str = "shared";
const TENANT: &str = "route-tenant";
const NOW: u64 = 4_000;

struct PlanSnapshot {
    routes: Book,
    providers: ProviderSnapshot,
}

#[derive(PartialEq, Eq)]
struct PlannedRouteEvidence {
    binding: PluginRouteBinding,
    local_instance: String,
    pre_enrollment_revision: u64,
    provider: ProviderPlanEvidence,
}

impl PlanSnapshot {
    fn capture(store: &FileStore) -> anyhow::Result<Self> {
        let (routes, providers) = capture_route_and_provider::<Book>(store, KEY)?;
        routes.validate()?;
        Ok(Self { routes, providers })
    }

    // Account/model/alias are selector inputs, not an authorization already
    // chosen against a different view. Both halves come from this snapshot.
    fn plan(
        &self,
        account: &str,
        model: &str,
        alias: &str,
        runtime_ready: bool,
        now_ms: u64,
    ) -> anyhow::Result<PlannedRouteEvidence> {
        let binding = self
            .routes
            .route_eligibility(account, model, alias, runtime_ready)
            .map_err(anyhow::Error::msg)?;
        let pre_enrollment = self.routes.catalog_account(&binding.account_id)?;
        let provider = self
            .providers
            .for_exact_route_account(&binding.account_id, now_ms)?;
        anyhow::ensure!(
            provider.matches_source(&pre_enrollment.source_lock),
            Refusal::EvidenceMissing
        );
        Ok(PlannedRouteEvidence {
            binding,
            local_instance: self.routes.instance_id.clone(),
            pre_enrollment_revision: pre_enrollment.revision,
            provider,
        })
    }

    // A stale plan must not be replaced by a presently usable provider; even
    // the same route/model and account UUID can now have another generation.
    fn still_current(&self, original: &PlannedRouteEvidence, now_ms: u64) -> bool {
        self.plan(
            &original.binding.account_id,
            &original.binding.model_id,
            &original.binding.public_model,
            true,
            now_ms,
        )
        .is_ok_and(|current| &current == original)
    }
}

fn publish_two(store: &FileStore) -> (Account, Account) {
    let a = enroll(store);
    let b = enroll(store);
    let registry = Registry::with_runtime(store, true).unwrap();
    configure_channel(
        &registry,
        "route-main",
        0,
        PluginRouteMode::Ordinary,
        vec![
            route_account(&a.id, PluginRouteRole::Primary, 10, 1, true),
            route_account(&b.id, PluginRouteRole::Backup, 1, 1, true),
        ],
    )
    .unwrap();
    for account in [&a, &b] {
        stage(&registry, &account.id, 0, &[MODEL]);
        shared_approval(&registry, &account.id, 1);
        validate_catalog(&registry, &account.id, 2);
        change(&registry, &account.id, 2, "publish", json!({})).unwrap();
    }
    (a, b)
}

fn provider_account(accounts: &ProviderAccounts<'_>, account: &Account, source: Lock) -> String {
    accounts
        .create(
            CreateInput {
                tenant_id: Some(TENANT.into()),
                channel_id: "provider-channel".into(),
                provider: "fixture-provider".into(),
                source_lock: source,
                pre_enroll_account_id: Some(account.id.clone()),
            },
            ACTOR.into(),
            NOW - 100,
        )
        .unwrap()
        .id()
        .to_owned()
}

fn accept_fixture_session(
    accounts: &ProviderAccounts<'_>,
    id: &str,
    renewal: bool,
    revision: u64,
    now_ms: u64,
    expires_at_ms: Option<u64>,
) -> u64 {
    let input = BeginInput {
        expected_revision: revision,
        actor: ACTOR.into(),
        challenge: serde_json::from_value(json!({
            "kind": "awaiting_authorization",
            "instructions": "Synthetic account"
        }))
        .unwrap(),
        context: "synthetic context".into(),
        ttl_ms: 60_000,
    };
    let session = if renewal {
        accounts.begin_renewal(TENANT, id, input, now_ms)
    } else {
        accounts.begin_login(TENANT, id, input, now_ms)
    }
    .unwrap();
    let session_view = serde_json::to_value(session).unwrap();
    accounts
        .complete_session(
            TENANT,
            id,
            session_view["id"].as_str().unwrap(),
            CompleteInput {
                credential: CredentialMaterial::new("synthetic secret"),
                expires_at_ms,
            },
            now_ms + 1,
        )
        .unwrap()
        .generation()
}

#[test]
fn exact_planned_generation_survives_capture_but_not_renewal_revocation_or_route_edit() {
    let dir = tempfile::tempdir().unwrap();
    let reader = FileStore::open(dir.path().to_owned()).unwrap();
    let writer = FileStore::open(dir.path().to_owned()).unwrap();
    let (a, b) = publish_two(&reader);
    let accounts = ProviderAccounts::new(&writer, dir.path().to_owned()).unwrap();
    let provider_a = provider_account(&accounts, &a, a.source_lock.clone());
    let provider_b = provider_account(&accounts, &b, b.source_lock.clone());
    assert!(PlanSnapshot::capture(&reader)
        .unwrap()
        .plan(&a.id, MODEL, ALIAS, true, NOW)
        .is_err());
    assert_eq!(
        accept_fixture_session(&accounts, &provider_a, false, 1, NOW, None),
        2
    );
    assert_eq!(
        accept_fixture_session(&accounts, &provider_b, false, 1, NOW, None),
        2
    );
    let selector = Registry::with_runtime(&reader, true).unwrap();
    let original_candidates = selector.published_bindings_for(ALIAS).unwrap();
    let frozen = PlanSnapshot::capture(&reader).unwrap();

    // Writer commits on another connection between capture and plan creation.
    // Reconstructing from the provider currently active here would be wrong.
    assert_eq!(
        accept_fixture_session(&accounts, &provider_a, true, 2, NOW + 3, None),
        3
    );
    let before = frozen.plan(&a.id, MODEL, ALIAS, true, NOW + 2).unwrap();
    let other = frozen.plan(&b.id, MODEL, ALIAS, true, NOW + 2).unwrap();
    assert_eq!(before.binding, original_candidates[0]);
    assert_eq!(other.binding, original_candidates[1]);
    assert_eq!(before.pre_enrollment_revision, a.revision);
    assert_eq!(
        before.provider.identity(),
        (provider_a.as_str(), TENANT, "fixture-provider", 2, 2),
    );
    assert!(before.provider.matches_source(&a.source_lock));

    let renewed = PlanSnapshot::capture(&reader).unwrap();
    let new_attempt = renewed.plan(&a.id, MODEL, ALIAS, true, NOW + 6).unwrap();
    assert_eq!(new_attempt.binding, before.binding);
    assert_eq!(
        new_attempt.provider.identity(),
        (provider_a.as_str(), TENANT, "fixture-provider", 3, 3),
    );
    assert!(!renewed.still_current(&before, NOW + 6));
    assert!(renewed.still_current(&other, NOW + 6));
    assert!(renewed.still_current(&new_attempt, NOW + 6));

    accounts
        .revoke(
            TENANT,
            &provider_a,
            ActionInput {
                expected_revision: 3,
                actor: ACTOR.into(),
            },
            NOW + 7,
        )
        .unwrap();
    let revoked = PlanSnapshot::capture(&reader).unwrap();
    assert!(!revoked.still_current(&before, NOW + 8));
    assert!(!revoked.still_current(&new_attempt, NOW + 8));
    assert!(revoked.still_current(&other, NOW + 8));

    // Different FileStore: legacy reader is still warm, but the authoritative
    // pair observes the committed route write and can't issue the old plan.
    configure_channel(
        &Registry::with_runtime(&writer, true).unwrap(),
        "route-main",
        1,
        PluginRouteMode::Ordinary,
        vec![route_account(&b.id, PluginRouteRole::Backup, 1, 1, false)],
    )
    .unwrap();
    assert_eq!(
        selector.published_bindings_for(ALIAS).unwrap(),
        original_candidates
    );
    let after_edit = PlanSnapshot::capture(&reader).unwrap();
    assert!(!after_edit.still_current(&other, NOW + 9));
    assert!(after_edit.plan(&b.id, MODEL, ALIAS, true, NOW + 9).is_err());

    // Re-enable the identical account/alias on the other SQLite connection.
    // A newly issued plan can succeed without resurrecting the old one.
    configure_channel(
        &Registry::with_runtime(&writer, true).unwrap(),
        "route-main",
        2,
        PluginRouteMode::Ordinary,
        vec![route_account(&b.id, PluginRouteRole::Backup, 1, 1, true)],
    )
    .unwrap();
    let restored = PlanSnapshot::capture(&reader).unwrap();
    let replacement = restored.plan(&b.id, MODEL, ALIAS, true, NOW + 10).unwrap();
    assert_eq!(replacement.provider.identity(), other.provider.identity());
    assert!(replacement.binding.route_version > other.binding.route_version);
    assert!(!restored.still_current(&other, NOW + 10));
    assert!(restored.still_current(&replacement, NOW + 10));
}

#[test]
fn wrong_source_missing_rows_and_expired_credentials_cannot_produce_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let store = FileStore::open(dir.path().to_owned()).unwrap();
    assert!(PlanSnapshot::capture(&store).is_err());
    let (a, b) = publish_two(&store);
    assert!(PlanSnapshot::capture(&store).is_err());
    let mut alternate = lock_json();
    alternate["catalog_sha256"] = json!("c".repeat(64));
    store
        .put(
            "plugin_source_locks:v1",
            &json!({"schema": 1, "entries": [alternate, lock_json()]}),
        )
        .unwrap();
    let accounts = ProviderAccounts::new(&store, dir.path().to_owned()).unwrap();
    let provider_a = provider_account(&accounts, &a, serde_json::from_value(alternate).unwrap());
    let provider_b = provider_account(&accounts, &b, b.source_lock.clone());
    assert_eq!(
        accept_fixture_session(&accounts, &provider_a, false, 1, NOW, None),
        2
    );
    assert_eq!(
        accept_fixture_session(&accounts, &provider_b, false, 1, NOW, Some(NOW + 10)),
        2
    );
    let snapshot = PlanSnapshot::capture(&store).unwrap();
    assert!(matches!(
        snapshot.plan(&a.id, MODEL, ALIAS, true, NOW + 2),
        Err(error) if matches!(error.downcast_ref::<Refusal>(), Some(Refusal::EvidenceMissing))
    ));
    let valid = snapshot.plan(&b.id, MODEL, ALIAS, true, NOW + 2).unwrap();
    assert!(snapshot.still_current(&valid, NOW + 9));
    assert!(!snapshot.still_current(&valid, NOW + 10));
    for (model, alias, ready) in [
        ("another-model", ALIAS, true),
        (MODEL, "another-alias", true),
        (MODEL, ALIAS, false),
    ] {
        assert!(snapshot.plan(&b.id, model, alias, ready, NOW + 2).is_err());
    }
}
