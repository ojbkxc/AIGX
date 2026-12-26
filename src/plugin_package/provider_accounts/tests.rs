use super::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;
use std::time::Duration;

const ACTOR: &str = "fixture-admin";
const TTL: u64 = 60_000;

fn lock() -> Lock {
    serde_json::from_value(json!({
        "id": "agent2api-wasm-atomcode",
        "version": "0.1.0-beta.2",
        "target": "wasm32-unknown-unknown",
        "catalog_sha256": "a".repeat(64),
        "archive_sha256": "b".repeat(64),
        "archive_bytes": 1234,
    }))
    .unwrap()
}

fn open(dir: &std::path::Path) -> FileStore {
    let store = FileStore::open(dir.to_path_buf()).unwrap();
    store
        .put(
            "plugin_source_locks:v1",
            &json!({"schema": 1, "entries": [lock()]}),
        )
        .unwrap();
    store
}

fn accounts<'a>(store: &'a FileStore, dir: &std::path::Path) -> ProviderAccounts<'a> {
    ProviderAccounts::new(store, dir.to_path_buf()).unwrap()
}

fn create(
    accounts: &ProviderAccounts<'_>,
    tenant: Option<&str>,
    channel: &str,
    provider: &str,
    now_ms: u64,
) -> AccountView {
    accounts
        .create(
            CreateInput {
                tenant_id: tenant.map(str::to_owned),
                channel_id: channel.to_owned(),
                provider: provider.to_owned(),
                source_lock: lock(),
                pre_enroll_account_id: None,
            },
            ACTOR.into(),
            now_ms,
        )
        .unwrap()
}

fn challenge(text: &str) -> LoginChallenge {
    serde_json::from_value(json!({
        "kind": "awaiting_authorization",
        "instructions": text,
    }))
    .unwrap()
}

fn begin(
    accounts: &ProviderAccounts<'_>,
    tenant: &str,
    id: &str,
    revision: u64,
    now_ms: u64,
) -> SessionView {
    accounts
        .begin_login(
            tenant,
            id,
            BeginInput {
                expected_revision: revision,
                actor: ACTOR.into(),
                challenge: challenge("Open the upstream page and approve this device."),
                context: format!("server-login-context-{tenant}"),
                ttl_ms: TTL,
            },
            now_ms,
        )
        .unwrap()
}

fn complete(
    accounts: &ProviderAccounts<'_>,
    tenant: &str,
    id: &str,
    session_id: &str,
    credential: &str,
    expires_at_ms: Option<u64>,
    now_ms: u64,
) -> anyhow::Result<AccountView> {
    accounts.complete_session(
        tenant,
        id,
        session_id,
        CompleteInput {
            credential: CredentialMaterial::new(credential),
            expires_at_ms,
        },
        now_ms,
    )
}

#[test]
fn admin_profile_uses_only_exact_saved_public_fields_and_current_generation() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let accounts = accounts(&store, dir.path());
    let a = create(&accounts, Some("tenant-a"), "chan-a", lock().id(), 1000);
    let b = create(&accounts, Some("tenant-b"), "chan-b", lock().id(), 1000);
    assert!(accounts.display_profile(&a).is_none());
    assert!(accounts.display_profile(&b).is_none());
    let session = begin(&accounts, "tenant-a", a.id(), a.revision, 1001);
    let material = json!({
        "id": a.id(), "provider": a.provider(),
        "identity": "opaque-runtime-identifier",
        "secret": {"token": "private-token-123", "password": "secret-password"},
        "public": {
            "name": "Provider Name", "nickname": "Alice",
            "email": "alice@example.test", "token": "do-not-display",
            "raw": {"data": "not-a-display-field"}
        }
    });
    let active = complete(
        &accounts,
        "tenant-a",
        a.id(),
        &session.id,
        &material.to_string(),
        None,
        1002,
    )
    .unwrap();
    let profile = serde_json::to_value(accounts.display_profile(&active).unwrap()).unwrap();
    assert_eq!(profile["account_id"], a.id());
    assert_eq!(profile["tenant_id"], "tenant-a");
    assert_eq!(profile["generation"], active.generation());
    assert_eq!(profile["revision"], active.revision);
    assert_eq!(profile["nickname"], "Alice");
    assert_eq!(profile["name"], "Provider Name");
    assert_eq!(profile["email"], "alice@example.test");
    let rendered = profile.to_string();
    for secret in [
        "private-token-123",
        "secret-password",
        "opaque-runtime-identifier",
        "do-not-display",
        "not-a-display-field",
    ] {
        assert!(!rendered.contains(secret));
    }
    assert!(
        accounts.display_profile(&a).is_none(),
        "old credential generation is not current"
    );
    assert!(
        accounts.display_profile(&b).is_none(),
        "same provider, different account and tenant"
    );
    let mut mismatched = material.clone();
    mismatched["id"] = json!(b.id());
    assert!(display_profile_from_record(&active, &mismatched).is_none());
    let mut malformed = material;
    malformed["public"] =
        json!({"name": "private-token-123", "nickname": "Bearer abc", "email": "not-an-email"});
    assert!(display_profile_from_record(&active, &malformed).is_none());
    let revoked = accounts
        .revoke("tenant-a", a.id(), action(active.revision), 1003)
        .unwrap();
    assert!(accounts.display_profile(&revoked).is_none());
    assert!(
        accounts.display_profile(&active).is_none(),
        "tombstoned generation must not be displayed"
    );
}

fn action(expected_revision: u64) -> ActionInput {
    ActionInput {
        expected_revision,
        actor: ACTOR.into(),
    }
}

fn refusal<T>(result: anyhow::Result<T>, expected: fn(&Refusal) -> bool) {
    let error = match result {
        Ok(_) => panic!("expected refusal"),
        Err(error) => error,
    };
    assert!(
        error.downcast_ref::<Refusal>().is_some_and(expected),
        "unexpected error: {error}"
    );
}

fn is_conflict(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::Conflict)
}

fn is_not_found(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::NotFound)
}

fn is_input(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::Input)
}

fn is_evidence(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::EvidenceMissing)
}

fn is_corrupt(refusal: &Refusal) -> bool {
    matches!(refusal, Refusal::Corrupt)
}

#[test]
fn two_isolated_accounts_keep_credentials_server_side() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());

    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let b = create(
        &registry,
        Some("tenant-b"),
        "channel-b",
        "provider-b",
        1_010,
    );
    assert_eq!(a.status, Status::PendingLogin);
    assert_eq!(b.status, Status::PendingLogin);
    assert_eq!(a.revision, 1);
    assert_eq!(a.generation, 1);

    let marker_a = "credential-marker-A-9f2c7b";
    let marker_b = "credential-marker-B-4d8e1a";
    let session_a = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    assert_eq!(session_a.phase, SessionPhase::Pending);
    assert_eq!(
        registry
            .session_context("tenant-a", &a.id, &session_a.id, 1_101)
            .unwrap(),
        "server-login-context-tenant-a"
    );
    // Another tenant, account, or session cannot touch this login.
    refusal(
        registry.begin_login(
            "tenant-b",
            &a.id,
            BeginInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                challenge: challenge("cross tenant"),
                context: "server-login-context-tenant-a".into(),
                ttl_ms: TTL,
            },
            1_102,
        ),
        is_not_found,
    );
    refusal(
        complete(
            &registry,
            "tenant-b",
            &a.id,
            &session_a.id,
            marker_a,
            None,
            1_110,
        ),
        is_not_found,
    );
    refusal(
        complete(
            &registry,
            "tenant-a",
            &b.id,
            &session_a.id,
            marker_a,
            None,
            1_110,
        ),
        is_not_found,
    );
    let a_active = complete(
        &registry,
        "tenant-a",
        &a.id,
        &session_a.id,
        marker_a,
        Some(50_000),
        1_200,
    )
    .unwrap();
    assert_eq!(a_active.status, Status::Active);
    assert_eq!(a_active.revision, 2);
    assert_eq!(a_active.generation, 2);
    assert!(a_active.credential.present);
    assert_eq!(a_active.credential.version, Some(2));
    assert_eq!(a_active.credential.expires_at_ms, Some(50_000));
    assert_eq!(a_active.dispatch.reason, "eligible");
    assert!(a_active.dispatch.eligible);

    let session_b = begin(&registry, "tenant-b", &b.id, 1, 1_210);
    let b_active = complete(
        &registry,
        "tenant-b",
        &b.id,
        &session_b.id,
        marker_b,
        None,
        1_220,
    )
    .unwrap();
    assert_eq!(b_active.status, Status::Active);

    // Credentials are isolated per tenant + account + generation.
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &a.id, 2)
            .unwrap()
            .as_str(),
        marker_a
    );
    assert_eq!(
        registry
            .reveal_credential("tenant-b", &b.id, 2)
            .unwrap()
            .as_str(),
        marker_b
    );
    refusal(
        registry.reveal_credential("tenant-b", &a.id, 2),
        is_not_found,
    );
    refusal(
        registry.reveal_credential("tenant-a", &b.id, 2),
        is_not_found,
    );
    refusal(
        registry.reveal_credential("tenant-a", &a.id, 1),
        is_conflict,
    );
    refusal(
        registry.session_context("tenant-a", &a.id, &session_a.id, 1_300),
        is_conflict,
    );

    // Nothing browser-facing, stored metadata, or audited leaks material.
    let view_a = serde_json::to_value(registry.get(&a.id, 1_300).unwrap()).unwrap();
    let view_b = serde_json::to_value(registry.get(&b.id, 1_300).unwrap()).unwrap();
    let list = serde_json::to_value(registry.list(1_300).unwrap()).unwrap();
    let book = store.get::<Value>(KEY).unwrap().unwrap();
    for text in [
        marker_a,
        marker_b,
        "server-login-context-tenant-a",
        "server-login-context-tenant-b",
        "enc1:",
        "envelope",
    ] {
        let view_a_text = view_a.to_string();
        let view_b_text = view_b.to_string();
        let list_text = list.to_string();
        assert!(!view_a_text.contains(text), "view leaked {text}");
        assert!(!view_b_text.contains(text), "view leaked {text}");
        assert!(!list_text.contains(text), "list leaked {text}");
    }
    let book_text = book.to_string();
    for text in [
        marker_a,
        marker_b,
        "server-login-context-tenant-a",
        "server-login-context-tenant-b",
        "enc1:",
    ] {
        assert!(!book_text.contains(text), "stored book leaked {text}");
    }
    assert!(store
        .get::<Value>(&credential_key("tenant-a", &a.id, 2))
        .unwrap()
        .unwrap()
        .to_string()
        .contains("enc1:"));
    let mut audit_keys = store.list(AUDIT).unwrap();
    audit_keys.sort();
    assert!(!audit_keys.is_empty());
    for key in audit_keys {
        let text = store.get::<Value>(&key).unwrap().unwrap().to_string();
        for marker in [
            marker_a,
            marker_b,
            "server-login-context-tenant-a",
            "server-login-context-tenant-b",
            "enc1:",
            "envelope",
        ] {
            assert!(!text.contains(marker), "audit {key} leaked {marker}");
        }
    }
    // Dispatch eligibility is scoped by tenant, channel and provider.
    let list_a = registry
        .channel_dispatch_accounts("tenant-a", "channel-a", "provider-a", 1_300)
        .unwrap();
    assert_eq!(list_a.len(), 1);
    assert_eq!(list_a[0].account_id, a.id);
    assert!(list_a[0].eligible);
    let snapshot = serde_json::to_value(
        registry
            .bound_dispatch("tenant-a", &a.id, 2, 1_300)
            .unwrap(),
    )
    .unwrap();
    assert!(!snapshot.to_string().contains(marker_a));
    assert!(!snapshot.to_string().contains("enc1:"));
    assert!(!snapshot.to_string().contains("envelope"));
    assert!(registry
        .channel_dispatch_accounts("tenant-b", "channel-a", "provider-a", 1_300)
        .unwrap()
        .is_empty());
    assert!(
        registry
            .bound_dispatch("tenant-a", &a.id, 2, 1_300)
            .unwrap()
            .eligible
    );
    assert_eq!(
        registry
            .bound_dispatch("tenant-b", &a.id, 2, 1_300)
            .unwrap()
            .reason,
        "account_not_found"
    );
    // An active account's second login is isolated and its session context is sealed.
    let relogin = begin(&registry, "tenant-a", &a.id, 2, 1_400);
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!stored.contains("server-login-context-tenant-a"));
    assert!(serde_json::to_value(&relogin)
        .unwrap()
        .to_string()
        .contains("awaiting_authorization"));
}

#[test]
fn latest_auth_session_failure_excludes_other_accounts_ambiguous_ties_and_old_generations() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(&registry, Some("a"), "chan-a", "alpha", 1_000);
    let b = create(&registry, Some("b"), "chan-b", "alpha", 1_000);
    let first = begin(&registry, "a", &a.id, 1, 1_100);
    registry
        .fail_session("a", &a.id, &first.id, "upstream_denied", 1_100)
        .unwrap();
    let other = registry.get(&b.id, 1_100).unwrap();
    assert!(other.latest_auth_session_failure.is_none());
    // No ordering between a cancelled attempt and a failed one within the same ms.
    let retry = begin(&registry, "a", &a.id, 1, 1_100);
    registry
        .cancel_session("a", &a.id, &retry.id, action(1), 1_105)
        .unwrap();
    let ambiguous = registry.get(&a.id, 1_105).unwrap();
    assert!(ambiguous.latest_auth_session_failure.is_none());
    let next = begin(&registry, "a", &a.id, 1, 1_110);
    registry
        .fail_session("a", &a.id, &next.id, "upstream_denied", 1_120)
        .unwrap();
    let account = registry.get(&a.id, 1_120).unwrap();
    assert_eq!(
        account.latest_auth_session_failure,
        Some(SessionKind::Login)
    );
    let revoked = registry.revoke("a", &a.id, action(1), 1_125).unwrap();
    assert_ne!(revoked.generation, a.generation);
    assert!(revoked.latest_auth_session_failure.is_none());
}

#[test]
fn cancelled_failed_and_revoked_logins_cannot_resume() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );

    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let cancelled = registry
        .cancel_session("tenant-a", &a.id, &session.id, action(1), 1_110)
        .unwrap();
    assert_eq!(cancelled.phase, SessionPhase::Cancelled);
    refusal(
        registry.cancel_session("tenant-a", &a.id, &session.id, action(1), 1_120),
        is_conflict,
    );
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &session.id,
            "late-marker",
            None,
            1_130,
        ),
        is_conflict,
    );
    let unchanged = registry.get(&a.id, 1_130).unwrap();
    assert_eq!(unchanged.status, Status::PendingLogin);
    assert_eq!(unchanged.revision, 1);
    assert!(!unchanged.credential.present);

    let failed_session = begin(&registry, "tenant-a", &a.id, 1, 1_140);
    let failed = registry
        .fail_session(
            "tenant-a",
            &a.id,
            &failed_session.id,
            "upstream_denied",
            1_150,
        )
        .unwrap();
    assert_eq!(failed.phase, SessionPhase::Failed);
    assert_eq!(failed.failure_code.as_deref(), Some("upstream_denied"));
    let view = registry.get(&a.id, 1_150).unwrap();
    assert_eq!(view.latest_auth_session_failure, Some(SessionKind::Login));
    let serialized = serde_json::to_string(&view).unwrap();
    assert!(!serialized.contains("upstream_denied"));
    assert!(!serialized.contains("server-login-context"));
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &failed_session.id,
            "late-marker-2",
            None,
            1_160,
        ),
        is_conflict,
    );

    let stale = begin(&registry, "tenant-a", &a.id, 1, 1_170);
    let retry = registry.get(&a.id, 1_171).unwrap();
    assert!(retry.latest_auth_session_failure.is_none());
    let revoked = registry
        .revoke("tenant-a", &a.id, action(1), 1_180)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert!(revoked.latest_auth_session_failure.is_none());
    assert_eq!(revoked.revision, 2);
    assert_eq!(revoked.generation, 2);
    assert!(!revoked.credential.present);
    assert_eq!(revoked.dispatch.reason, "account_revoked");
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &stale.id,
            "late-marker-3",
            None,
            1_190,
        ),
        is_conflict,
    );
    refusal(
        registry.reveal_credential("tenant-a", &a.id, 1),
        is_conflict,
    );
    refusal(registry.login_preconditions(&a.id, 2, 1_200), is_conflict);
    refusal(
        registry.begin_renewal(
            "tenant-a",
            &a.id,
            BeginInput {
                expected_revision: 2,
                actor: ACTOR.into(),
                challenge: challenge("renew revoked"),
                context: "server-login-context-tenant-a".into(),
                ttl_ms: TTL,
            },
            1_200,
        ),
        is_conflict,
    );
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    for marker in ["late-marker", "late-marker-2", "late-marker-3"] {
        assert!(!stored.contains(marker));
    }
    let final_view = serde_json::to_value(registry.get(&a.id, 1_300).unwrap()).unwrap();
    assert_eq!(final_view["status"], "revoked");
    assert_eq!(final_view["credential"]["present"], false);
    assert_eq!(final_view["dispatch"]["eligible"], false);
    assert_eq!(final_view["dispatch"]["reason"], "account_revoked");
}

struct CallbackAuthorizedDriver;

#[async_trait::async_trait]
impl ProviderLoginDriver for CallbackAuthorizedDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        assert_eq!(request.action, LoginAction::Callback);
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new("late-callback-marker"),
            expires_at_ms: None,
        })
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

fn callback_session(
    registry: &ProviderAccounts<'_>,
    tenant: &str,
    account_id: &str,
    flow: &str,
    now_ms: u64,
) -> SessionView {
    registry
        .begin_login(
            tenant,
            account_id,
            BeginInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                challenge: serde_json::from_value(json!({
                    "kind": "awaiting_callback",
                    "instructions": "Paste the final callback address.",
                }))
                .unwrap(),
                context: encode_login_context(flow, None),
                ttl_ms: TTL,
            },
            now_ms,
        )
        .unwrap()
}

fn callback_step(expected_revision: u64, url: &str) -> StepInput {
    StepInput {
        expected_revision,
        actor: ACTOR.into(),
        action: LoginAction::Callback,
        form_values: BTreeMap::new(),
        callback_url: Some(url.to_owned()),
        captcha: None,
    }
}

fn assert_no_stored_marker(marker: &str, store: &FileStore) {
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!stored.contains(marker));
    for key in store.list(&format!("{CREDENTIAL_PREFIX}:")).unwrap() {
        let value = store.get::<Value>(&key).unwrap().unwrap().to_string();
        assert!(!value.contains(marker), "credential {key} leaked");
    }
}

#[tokio::test]
async fn late_callback_step_fails_closed_after_cancel_expiry_and_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(CallbackAuthorizedDriver);

    // A callback arriving after the session was cancelled is rejected before
    // the driver runs; nothing is stored and the account stays pending.
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let flow_a = "flow-callback-cancel";
    let session_a = callback_session(&registry, "tenant-a", &a.id, flow_a, 1_100);
    registry
        .cancel_session("tenant-a", &a.id, &session_a.id, action(1), 1_110)
        .unwrap();
    let late_a = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_a.id,
            callback_step(
                1,
                "https://app.example/cb?code=late-callback-marker&state=flow-callback-cancel",
            ),
            driver.clone(),
            flow_options(1_120, 1_000),
        )
        .await;
    expect_flow_refusal(late_a, is_conflict);
    let unchanged_a = registry.get(&a.id, 1_130).unwrap();
    assert_eq!(unchanged_a.status, Status::PendingLogin);
    assert_eq!(unchanged_a.revision, 1);
    assert_eq!(unchanged_a.generation, 1);
    assert!(!unchanged_a.credential.present);
    assert!(unchanged_a.login_session.is_none());

    // A callback arriving after TTL is also rejected.
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        2_000,
    );
    let flow_b = "flow-callback-expired";
    let session_b = callback_session(&registry, "tenant-a", &b.id, flow_b, 2_100);
    let late_b = registry
        .step_login_flow(
            "tenant-a",
            &b.id,
            &session_b.id,
            callback_step(
                1,
                "https://app.example/cb?code=late-callback-marker&state=flow-callback-expired",
            ),
            driver.clone(),
            flow_options(session_b.expires_at_ms, 1_000),
        )
        .await;
    expect_flow_refusal(late_b, is_conflict);
    let unchanged_b = registry.get(&b.id, session_b.expires_at_ms + 1).unwrap();
    assert_eq!(unchanged_b.status, Status::PendingLogin);
    assert_eq!(unchanged_b.revision, 1);
    assert!(!unchanged_b.credential.present);

    // A revoked account rejects callbacks under both the stale and the
    // freshly incremented revision; revocation wins and nothing is written.
    let c = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_000,
    );
    let flow_c = "flow-callback-revoke";
    let session_c = callback_session(&registry, "tenant-a", &c.id, flow_c, 3_100);
    let revoked = registry
        .revoke("tenant-a", &c.id, action(1), 3_120)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert_eq!(revoked.revision, 2);
    assert_eq!(revoked.generation, 2);
    for revision in [1u64, 2] {
        let late = registry
            .step_login_flow(
                "tenant-a",
                &c.id,
                &session_c.id,
                callback_step(
                    revision,
                    "https://app.example/cb?code=late-callback-marker&state=flow-callback-revoke",
                ),
                driver.clone(),
                flow_options(3_200, 1_000),
            )
            .await;
        expect_flow_refusal(late, is_conflict);
    }
    let after_c = registry.get(&c.id, 3_300).unwrap();
    assert_eq!(after_c.status, Status::Revoked);
    assert_eq!(after_c.revision, 2);
    assert_eq!(after_c.generation, 2);
    assert!(!after_c.credential.present);
    assert!(!after_c.dispatch.eligible);
    assert_eq!(after_c.dispatch.reason, "account_revoked");
    assert!(after_c.login_session.is_none());
    assert_no_stored_marker("late-callback-marker", &store);
}

#[tokio::test]
async fn stale_revision_renewal_and_import_cannot_resurrect_revoked_account() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "stale-renew-marker-v1".into(),
    });
    match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            login_driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => {
            assert_eq!(view.revision, 2);
            assert_eq!(view.generation, 2);
        }
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    }
    let revoked = registry
        .revoke("tenant-a", &a.id, action(2), 2_100)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert_eq!(revoked.revision, 3);
    assert_eq!(revoked.generation, 3);
    let late_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "late-renew-marker-after-revoke".into(),
    });
    for revision in [1u64, 2, 3] {
        let result = registry
            .renew_flow(
                "tenant-a",
                &a.id,
                action(revision),
                late_driver.clone(),
                flow_options(2_200, 1_000),
            )
            .await;
        expect_flow_refusal(result, is_conflict);
    }
    for revision in [2u64, 3] {
        let result = registry
            .import_credential_flow(
                "tenant-a",
                &a.id,
                action(revision),
                ImportSource::Desktop,
                late_driver.clone(),
                flow_options(2_250, 1_000),
            )
            .await;
        expect_flow_refusal(result, is_conflict);
    }
    let methods = registry
        .login_methods_for(
            "tenant-a",
            &a.id,
            None,
            late_driver.clone(),
            flow_options(2_260, 1_000),
        )
        .await;
    expect_flow_refusal(methods, is_conflict);
    let after = registry.get(&a.id, 2_300).unwrap();
    assert_eq!(after.status, Status::Revoked);
    assert_eq!(after.revision, 3);
    assert_eq!(after.generation, 3);
    assert!(!after.credential.present);
    assert_eq!(after.dispatch.reason, "account_revoked");
    assert_no_stored_marker("late-renew-marker-after-revoke", &store);
    assert_no_stored_marker("stale-renew-marker-v1", &store);
}

#[test]
fn renewal_is_generation_fenced_and_clears_previous_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    complete(
        &registry,
        "tenant-a",
        &a.id,
        &login.id,
        "renew-marker-v1",
        None,
        1_200,
    )
    .unwrap();

    let renewal = registry
        .begin_renewal(
            "tenant-a",
            &a.id,
            BeginInput {
                expected_revision: 2,
                actor: ACTOR.into(),
                challenge: challenge("Renew upstream authorization."),
                context: "server-renewal-context".into(),
                ttl_ms: TTL,
            },
            1_300,
        )
        .unwrap();
    assert_eq!(renewal.kind, SessionKind::Renewal);
    assert_eq!(renewal.expected_revision, 2);
    assert_eq!(renewal.expected_generation, 2);

    // Revocation wins; the late renewal result must not write a credential or revive.
    let revoked = registry
        .revoke("tenant-a", &a.id, action(2), 1_310)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert_eq!(revoked.generation, 3);
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &renewal.id,
            "renew-marker-stale",
            None,
            1_320,
        ),
        is_conflict,
    );
    let after = registry.get(&a.id, 1_330).unwrap();
    assert_eq!(after.status, Status::Revoked);
    assert!(!after.credential.present);
    assert_eq!(
        registry
            .bound_dispatch("tenant-a", &a.id, 2, 1_330)
            .unwrap()
            .reason,
        "generation_stale"
    );
    assert_eq!(
        registry
            .bound_dispatch("tenant-a", &a.id, 3, 1_330)
            .unwrap()
            .reason,
        "account_revoked"
    );

    // A second account renews normally and the previous generation is invalidated.
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_400,
    );
    let b_login = begin(&registry, "tenant-a", &b.id, 1, 1_410);
    complete(
        &registry,
        "tenant-a",
        &b.id,
        &b_login.id,
        "renew-marker-b-v1",
        None,
        1_420,
    )
    .unwrap();
    let b_renewal = registry
        .begin_renewal(
            "tenant-a",
            &b.id,
            BeginInput {
                expected_revision: 2,
                actor: ACTOR.into(),
                challenge: challenge("Renew upstream authorization."),
                context: "server-renewal-context-b".into(),
                ttl_ms: TTL,
            },
            1_430,
        )
        .unwrap();
    let renewed = complete(
        &registry,
        "tenant-a",
        &b.id,
        &b_renewal.id,
        "renew-marker-b-v2",
        Some(99_000),
        1_440,
    )
    .unwrap();
    assert_eq!(renewed.status, Status::Active);
    assert_eq!(renewed.revision, 3);
    assert_eq!(renewed.generation, 3);
    assert_eq!(renewed.credential.version, Some(3));
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &b.id, 3)
            .unwrap()
            .as_str(),
        "renew-marker-b-v2"
    );
    refusal(
        registry.reveal_credential("tenant-a", &b.id, 2),
        is_conflict,
    );
    assert_eq!(
        registry
            .bound_dispatch("tenant-a", &b.id, 2, 1_450)
            .unwrap()
            .reason,
        "generation_stale"
    );
    assert!(
        registry
            .bound_dispatch("tenant-a", &b.id, 3, 1_450)
            .unwrap()
            .eligible
    );
    let old = store
        .get::<Value>(&credential_key("tenant-a", &b.id, 2))
        .unwrap()
        .unwrap()
        .to_string();
    assert!(!old.contains("enc1:") && !old.contains("renew-marker-b-v1"));
    let current = store
        .get::<Value>(&credential_key("tenant-a", &b.id, 3))
        .unwrap()
        .unwrap()
        .to_string();
    assert!(current.contains("enc1:") && !current.contains("renew-marker-b-v2"));
    // The revoked account still has no credential even after other accounts renew.
    assert_eq!(registry.get(&a.id, 1_450).unwrap().status, Status::Revoked);
}

#[test]
fn disable_and_enable_immediately_gate_dispatch_and_cancel_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let active = complete(
        &registry,
        "tenant-a",
        &a.id,
        &login.id,
        "disable-marker",
        Some(5_000),
        1_200,
    )
    .unwrap();
    assert!(active.dispatch.eligible);
    assert!(registry.list(4_999).unwrap()[0].dispatch.eligible);
    assert_eq!(
        registry.list(5_000).unwrap()[0].dispatch.reason,
        "credential_expired"
    );
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &login.id,
            "replay-marker",
            None,
            1_250,
        ),
        is_conflict,
    );

    let renewal = registry
        .begin_renewal(
            "tenant-a",
            &a.id,
            BeginInput {
                expected_revision: 2,
                actor: ACTOR.into(),
                challenge: challenge("Renew upstream authorization."),
                context: "server-renewal-context-disable".into(),
                ttl_ms: TTL,
            },
            1_260,
        )
        .unwrap();
    let disabled = registry
        .disable("tenant-a", &a.id, action(2), 1_270)
        .unwrap();
    assert_eq!(disabled.status, Status::Disabled);
    assert_eq!(disabled.revision, 3);
    assert_eq!(disabled.generation, 2);
    assert!(disabled.credential.present);
    assert_eq!(disabled.dispatch.reason, "account_disabled");
    assert!(!disabled.dispatch.eligible);
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &renewal.id,
            "disable-renewal-marker",
            None,
            1_280,
        ),
        is_conflict,
    );
    refusal(
        registry.reveal_credential("tenant-a", &a.id, 2),
        is_conflict,
    );
    refusal(registry.renewal_preconditions(&a.id, 3, 1_290), is_conflict);
    refusal(
        registry.disable("tenant-a", &a.id, action(3), 1_290),
        is_conflict,
    );

    let enabled = registry
        .enable("tenant-a", &a.id, action(3), 1_300)
        .unwrap();
    assert_eq!(enabled.status, Status::Active);
    assert_eq!(enabled.revision, 4);
    assert_eq!(enabled.generation, 2);
    assert_eq!(enabled.dispatch.reason, "eligible");
    assert!(
        registry
            .bound_dispatch("tenant-a", &a.id, 2, 1_300)
            .unwrap()
            .eligible
    );
    // A session started before disable cannot apply after enable.
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &renewal.id,
            "disable-renewal-marker",
            None,
            1_310,
        ),
        is_conflict,
    );
    let revoked = registry
        .revoke("tenant-a", &a.id, action(4), 1_320)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert_eq!(revoked.generation, 3);
    assert_eq!(revoked.dispatch.reason, "account_revoked");
    refusal(
        registry.enable("tenant-a", &a.id, action(5), 1_330),
        is_conflict,
    );
}

#[test]
fn concurrent_revoke_and_completion_never_resurrect_revoked_state() {
    let dir = tempfile::tempdir().unwrap();
    let first_store = open(dir.path());
    let second_store = FileStore::open(dir.path().to_path_buf()).unwrap();
    let first = accounts(&first_store, dir.path());
    let second = accounts(&second_store, dir.path());
    // Warm the server-side encryption key before racing writers.
    crate::crypto::secret::seal_secret("warm", dir.path()).unwrap();

    for round in 0..4u64 {
        let base = 10_000 + round * 1_000;
        let a = create(&first, Some("tenant-a"), "channel-a", "provider-a", base);
        let session = begin(&first, "tenant-a", &a.id, 1, base + 10);
        let marker = format!("race-marker-{round}");
        let ready = Barrier::new(2);
        let (completed, revoked) = thread::scope(|scope| {
            let completed = scope.spawn(|| {
                ready.wait();
                complete(
                    &first,
                    "tenant-a",
                    &a.id,
                    &session.id,
                    &marker,
                    None,
                    base + 30,
                )
            });
            let revoked = {
                ready.wait();
                second.revoke("tenant-a", &a.id, action(1), base + 20)
            };
            (completed.join().unwrap(), revoked)
        });
        let current = first.get(&a.id, base + 100).unwrap();
        match (&completed, &revoked) {
            (Ok(_), Err(error)) => {
                assert!(error.downcast_ref::<Refusal>().is_some_and(is_conflict));
                assert_eq!(current.status, Status::Active);
                // Revocation with the fresh revision then wins and destroys the credential.
                let revoked = first
                    .revoke("tenant-a", &a.id, action(2), base + 200)
                    .unwrap();
                assert_eq!(revoked.status, Status::Revoked);
                refusal(
                    complete(
                        &first,
                        "tenant-a",
                        &a.id,
                        &session.id,
                        &marker,
                        None,
                        base + 210,
                    ),
                    is_conflict,
                );
            }
            (Err(error), Ok(_)) => {
                assert!(error.downcast_ref::<Refusal>().is_some_and(is_conflict));
                assert_eq!(current.status, Status::Revoked);
            }
            _ => panic!("exactly one of completion and revocation must commit"),
        }
        let final_view = first.get(&a.id, base + 300).unwrap();
        assert_eq!(final_view.status, Status::Revoked);
        assert!(!final_view.credential.present);
        assert!(!final_view.dispatch.eligible);
        refusal(
            first.reveal_credential("tenant-a", &a.id, final_view.generation),
            is_conflict,
        );
        let stored = first_store.get::<Value>(KEY).unwrap().unwrap().to_string();
        assert!(!stored.contains(marker.as_str()));
        let view_text = serde_json::to_value(&final_view).unwrap().to_string();
        assert!(!view_text.contains(marker.as_str()));
        for key in first_store.list(&format!("{CREDENTIAL_PREFIX}:")).unwrap() {
            let value = first_store.get::<Value>(&key).unwrap().unwrap().to_string();
            assert!(
                !value.contains(marker.as_str()),
                "stored credential leaked marker"
            );
        }
    }

    // Two concurrent completions for the same login session: one winner only.
    let a = create(&first, Some("tenant-a"), "channel-a", "provider-a", 20_000);
    let session = begin(&first, "tenant-a", &a.id, 1, 20_010);
    let ready = Barrier::new(2);
    let (left, right) = thread::scope(|scope| {
        let left = scope.spawn(|| {
            ready.wait();
            complete(
                &first,
                "tenant-a",
                &a.id,
                &session.id,
                "completion-left",
                None,
                20_030,
            )
        });
        ready.wait();
        let right = complete(
            &second,
            "tenant-a",
            &a.id,
            &session.id,
            "completion-right",
            None,
            20_030,
        );
        (left.join().unwrap(), right)
    });
    let winner = match (left, right) {
        (Ok(winner), Err(error)) | (Err(error), Ok(winner)) => {
            assert!(error.downcast_ref::<Refusal>().is_some_and(is_conflict));
            winner
        }
        _ => panic!("exactly one completion must commit"),
    };
    assert_eq!(winner.status, Status::Active);
    assert_eq!(winner.revision, 2);
    assert_eq!(winner.generation, 2);
    let revealed = first.reveal_credential("tenant-a", &a.id, 2).unwrap();
    assert!(matches!(
        revealed.as_str(),
        "completion-left" | "completion-right"
    ));
}

#[test]
fn inputs_reject_credentials_and_invalid_bindings() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let source_lock = serde_json::to_value(lock()).unwrap();

    for extra in [
        json!({"credential": "should-be-rejected"}),
        json!({"api_key": "sk-customer-key"}),
        json!({"customer_api_key": "sk-customer-key"}),
        json!({"secret": "hidden"}),
    ] {
        let mut body = json!({
            "channel_id": "channel-a",
            "source_lock": source_lock,
        });
        for (name, value) in extra.as_object().unwrap() {
            body[name.as_str()] = value.clone();
        }
        assert!(serde_json::from_value::<CreateRequest>(body).is_err());
    }
    assert!(serde_json::from_value::<CreateRequest>(json!({
        "channel_id": "channel-a",
        "source_lock": source_lock,
        "tenant_id": "tenant-a",
    }))
    .is_ok());

    for input in [
        CreateInput {
            tenant_id: Some("bad tenant".into()),
            channel_id: "channel-a".into(),
            provider: "provider-a".into(),
            source_lock: lock(),
            pre_enroll_account_id: None,
        },
        CreateInput {
            tenant_id: Some("tenant-a".into()),
            channel_id: "bad/channel".into(),
            provider: "provider-a".into(),
            source_lock: lock(),
            pre_enroll_account_id: None,
        },
        CreateInput {
            tenant_id: Some("tenant-a".into()),
            channel_id: "channel-a".into(),
            provider: "bad provider".into(),
            source_lock: lock(),
            pre_enroll_account_id: None,
        },
    ] {
        refusal(registry.create(input, ACTOR.into(), 1_000), is_input);
    }

    let missing_evidence = serde_json::from_value::<Lock>(json!({
        "id": "unrecorded", "version": "1.0.0", "target": "wasm32-unknown-unknown",
        "catalog_sha256": "c".repeat(64), "archive_sha256": "d".repeat(64), "archive_bytes": 9,
    }))
    .unwrap();
    refusal(
        registry.create(
            CreateInput {
                tenant_id: None,
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: missing_evidence,
                pre_enroll_account_id: None,
            },
            ACTOR.into(),
            1_000,
        ),
        is_evidence,
    );

    let a = create(&registry, None, "channel-a", "provider-a", 1_000);
    assert_eq!(a.tenant_id, DEFAULT_TENANT);
    for (challenge, context, ttl) in [
        (challenge(""), "ctx", TTL),
        (challenge("instruction"), "", TTL),
        (challenge("instruction"), "ctx", 0),
        (challenge("instruction"), "ctx", MAX_SESSION_TTL_MS + 1),
    ] {
        refusal(
            registry.begin_login(
                DEFAULT_TENANT,
                &a.id,
                BeginInput {
                    expected_revision: 1,
                    actor: ACTOR.into(),
                    challenge,
                    context: context.into(),
                    ttl_ms: ttl,
                },
                1_100,
            ),
            is_input,
        );
    }
    let session = begin(&registry, DEFAULT_TENANT, &a.id, 1, 1_200);
    refusal(
        complete(
            &registry,
            DEFAULT_TENANT,
            &a.id,
            &session.id,
            "",
            None,
            1_210,
        ),
        is_input,
    );
    registry
        .cancel_session(DEFAULT_TENANT, &a.id, &session.id, action(1), 1_215)
        .unwrap();
    let malformed = serde_json::from_value::<CreateRequest>(json!({
        "channel_id": "channel-a",
        "source_lock": source_lock,
        "credential": "should-be-rejected",
    }));
    let text = format!("{:?}", malformed.err());
    assert!(!text.contains("should-be-rejected"));
    // Exact expiry boundary rejects late completion.
    let session2 = registry
        .begin_login(
            DEFAULT_TENANT,
            &a.id,
            BeginInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                challenge: challenge("complete before deadline"),
                context: "ctx-short".into(),
                ttl_ms: 100,
            },
            1_230,
        )
        .unwrap();
    let expired_error = registry
        .session_context(DEFAULT_TENANT, &a.id, &session2.id, 1_330)
        .unwrap_err();
    assert!(expired_error
        .downcast_ref::<Refusal>()
        .is_some_and(is_conflict));
    assert_eq!(
        registry
            .session_context(DEFAULT_TENANT, &a.id, &session2.id, 1_329)
            .unwrap(),
        "ctx-short"
    );
    refusal(
        complete(
            &registry,
            DEFAULT_TENANT,
            &a.id,
            &session2.id,
            "too-late",
            None,
            1_330,
        ),
        is_conflict,
    );
    // A new login is allowed at/after expiry because the expired session no longer blocks.
    refusal(
        registry.cancel_session(DEFAULT_TENANT, &a.id, &session2.id, action(1), 1_340),
        is_conflict,
    );
    let after_expiry = registry
        .begin_login(
            DEFAULT_TENANT,
            &a.id,
            BeginInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                challenge: challenge("fresh after expiry"),
                context: "ctx-fresh".into(),
                ttl_ms: TTL,
            },
            1_350,
        )
        .unwrap();
    assert_eq!(after_expiry.phase, SessionPhase::Pending);
    // Prior session (cancelled) and failed session remain bounded and never leak context.
    let view = serde_json::to_value(registry.get(&a.id, 1_360).unwrap()).unwrap();
    assert!(!view.to_string().contains("ctx-"));
}

// ── P4b: injectable server-side runner boundary ──────────────────────────

fn flow_options(now_ms: u64, timeout_ms: u64) -> FlowOptions {
    FlowOptions {
        now_ms,
        timeout: Duration::from_millis(timeout_ms),
    }
}

fn expect_flow_refusal<T>(result: Result<T, FlowError>, expected: fn(&Refusal) -> bool) {
    match result {
        Err(FlowError::Refusal(refusal)) => assert!(expected(&refusal), "unexpected refusal"),
        _ => panic!("expected a refusal"),
    }
}

async fn wait_started(flag: &AtomicBool, notify: &tokio::sync::Notify) {
    loop {
        if flag.load(Ordering::SeqCst) {
            return;
        }
        let notified = notify.notified();
        if flag.load(Ordering::SeqCst) {
            return;
        }
        notified.await;
    }
}

struct ImmediateDriver {
    credential: String,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for ImmediateDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new(self.credential.clone()),
            expires_at_ms: Some(99_000),
        })
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new(self.credential.clone()),
            expires_at_ms: Some(99_000),
        })
    }
}

type StepRecord = (LoginAction, BTreeMap<String, String>, String);

struct FormDriver {
    steps: Arc<Mutex<Vec<StepRecord>>>,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for FormDriver {
    async fn start_login(&self, request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        assert_eq!(request.account.provider, "provider-a");
        assert_eq!(request.account.expected_revision, 1);
        let challenge: LoginChallenge = serde_json::from_value(json!({
            "kind": "form",
            "instructions": "Enter one-time code <b>manually</b>",
            "fields": [{"name": "otp", "label": "One-time code", "secret": true, "required": true}],
        }))
        .unwrap();
        Ok(DriverStep::Challenge {
            challenge,
            context: "driver-context-step-1".into(),
        })
    }

    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        self.steps.lock().unwrap().push((
            request.action,
            request.form_values.clone(),
            request.context.clone(),
        ));
        match (request.action, request.context.as_str()) {
            (LoginAction::Submit, "driver-context-step-1")
                if request.form_values.get("otp").map(String::as_str) == Some("123456") =>
            {
                let challenge: LoginChallenge = serde_json::from_value(json!({
                    "kind": "awaiting_callback",
                    "instructions": "Approve the device manually, then check again",
                }))
                .unwrap();
                Ok(DriverStep::Challenge {
                    challenge,
                    context: "driver-context-step-2".into(),
                })
            }
            (LoginAction::Poll, "driver-context-step-2") => Ok(DriverStep::Authorized {
                credential: CredentialMaterial::new("runner-credential-marker-7b1"),
                expires_at_ms: Some(99_000),
            }),
            _ => Ok(DriverStep::Failed {
                code: "invalid_credentials".into(),
            }),
        }
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

struct SlowDriver;

#[async_trait::async_trait]
impl ProviderLoginDriver for SlowDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        tokio::time::sleep(Duration::from_secs(30)).await;
        Ok(DriverStep::Cancelled)
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        tokio::time::sleep(Duration::from_secs(30)).await;
        Ok(DriverStep::Cancelled)
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        tokio::time::sleep(Duration::from_secs(30)).await;
        Ok(DriverStep::Cancelled)
    }
}

struct FailingDriver {
    code: String,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for FailingDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()))
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()))
    }
}

struct CancelWaitStepDriver {
    started: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for CancelWaitStepDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        let challenge: LoginChallenge = serde_json::from_value(json!({
            "kind": "awaiting_authorization",
            "instructions": "Open the upstream page manually.",
        }))
        .unwrap();
        Ok(DriverStep::Challenge {
            challenge,
            context: "driver-context-cancel".into(),
        })
    }

    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        request.cancel.cancelled().await;
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new("late-marker-after-cancel"),
            expires_at_ms: None,
        })
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

struct RevokeStartDriver {
    started: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    credential: String,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for RevokeStartDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        self.release.notified().await;
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new(self.credential.clone()),
            expires_at_ms: None,
        })
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

struct RevokeRenewDriver {
    started: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    credential: String,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for RevokeRenewDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        self.release.notified().await;
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new(self.credential.clone()),
            expires_at_ms: None,
        })
    }
}

struct BusyDriver {
    started: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for BusyDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        self.started.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        self.release.notified().await;
        let challenge: LoginChallenge = serde_json::from_value(json!({
            "kind": "awaiting_authorization",
            "instructions": "Manual approval required.",
        }))
        .unwrap();
        Ok(DriverStep::Challenge {
            challenge,
            context: "driver-context-busy".into(),
        })
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

#[tokio::test]
async fn injected_runner_login_form_poll_and_encrypted_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let steps = Arc::new(Mutex::new(Vec::new()));
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(FormDriver {
        steps: steps.clone(),
    });

    let started = registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            driver.clone(),
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap();
    let first = match started {
        LoginFlowResult::Challenge(session) => session,
        LoginFlowResult::Authorized(_) => panic!("expected form challenge"),
    };
    assert_eq!(first.phase, SessionPhase::Pending);
    let first_json = serde_json::to_value(&first).unwrap().to_string();
    assert!(!first_json.contains("driver-context"));
    assert!(!first_json.contains("123456"));

    // Invalid manual inputs are rejected before the runner is called.
    let mut unknown = BTreeMap::new();
    unknown.insert("unexpected".to_owned(), "x".to_owned());
    expect_flow_refusal(
        registry
            .step_login_flow(
                "tenant-a",
                &a.id,
                &first.id,
                StepInput {
                    expected_revision: 1,
                    actor: ACTOR.into(),
                    action: LoginAction::Submit,
                    form_values: unknown,
                    callback_url: None,
                    captcha: None,
                },
                driver.clone(),
                flow_options(2_010, 1_000),
            )
            .await,
        is_input,
    );
    expect_flow_refusal(
        registry
            .step_login_flow(
                "tenant-a",
                &a.id,
                &first.id,
                StepInput {
                    expected_revision: 1,
                    actor: ACTOR.into(),
                    action: LoginAction::Poll,
                    form_values: BTreeMap::from([("otp".to_owned(), "1".to_owned())]),
                    callback_url: None,
                    captcha: None,
                },
                driver.clone(),
                flow_options(2_020, 1_000),
            )
            .await,
        is_input,
    );
    assert!(steps.lock().unwrap().is_empty());

    let mut form = BTreeMap::new();
    form.insert("otp".to_owned(), "123456".to_owned());
    let second = match registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &first.id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::Submit,
                form_values: form.clone(),
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_030, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Challenge(session) => session,
        LoginFlowResult::Authorized(_) => panic!("expected callback challenge"),
    };
    assert_eq!(second.id, first.id);
    assert!(serde_json::to_value(&second)
        .unwrap()
        .to_string()
        .contains("awaiting_callback"));
    assert_eq!(registry.get(&a.id, 2_040).unwrap().revision, 1);

    let done = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &first.id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_050, 1_000),
        )
        .await
        .unwrap();
    let view = match done {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected authorized account"),
    };
    assert_eq!(view.status, Status::Active);
    assert_eq!(view.revision, 2);
    assert_eq!(view.generation, 2);
    assert_eq!(view.credential.version, Some(2));
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &a.id, 2)
            .unwrap()
            .as_str(),
        "runner-credential-marker-7b1"
    );
    let recorded = steps.lock().unwrap().clone();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].0, LoginAction::Submit);
    assert_eq!(recorded[0].1, form);
    assert_eq!(recorded[0].2, "driver-context-step-1");
    assert_eq!(recorded[1].0, LoginAction::Poll);
    assert_eq!(recorded[1].2, "driver-context-step-2");

    // Only ciphertext is persisted; views, book and audit never contain secrets.
    let view_text = serde_json::to_value(registry.get(&a.id, 2_060).unwrap())
        .unwrap()
        .to_string();
    let book_text = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    let credential_text = store
        .get::<Value>(&credential_key("tenant-a", &a.id, 2))
        .unwrap()
        .unwrap()
        .to_string();
    for text in [&view_text, &book_text] {
        assert!(!text.contains("runner-credential-marker"));
        assert!(!text.contains("driver-context"));
        assert!(!text.contains("123456"));
    }
    assert!(credential_text.contains("enc1:"));
    assert!(!credential_text.contains("runner-credential-marker"));
    for key in store.list(AUDIT).unwrap() {
        let text = store.get::<Value>(&key).unwrap().unwrap().to_string();
        assert!(!text.contains("runner-credential-marker"));
        assert!(!text.contains("driver-context"));
        assert!(!text.contains("123456"));
    }
}

#[tokio::test]
async fn runner_timeout_failure_and_busy_leave_account_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let slow: Arc<dyn ProviderLoginDriver> = Arc::new(SlowDriver);
    let timed_out = registry
        .start_login_flow("tenant-a", &a.id, action(1), slow, flow_options(2_000, 25))
        .await;
    assert!(matches!(timed_out, Err(FlowError::TimedOut)));
    let unchanged = registry.get(&a.id, 2_100).unwrap();
    assert_eq!(unchanged.status, Status::PendingLogin);
    assert_eq!(unchanged.revision, 1);
    assert!(!unchanged.credential.present);
    assert!(registry
        .list(2_100)
        .unwrap()
        .first()
        .unwrap()
        .login_session
        .is_none());

    let bad_code = "credential-marker-secret-BAD";
    let failing: Arc<dyn ProviderLoginDriver> = Arc::new(FailingDriver {
        code: bad_code.into(),
    });
    let failed = registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            failing,
            flow_options(2_200, 1_000),
        )
        .await;
    match failed {
        Err(FlowError::DriverFailed { code }) => {
            assert_eq!(code, "login_failed");
            assert!(!code.contains("marker"));
        }
        _ => panic!("expected sanitized driver failure"),
    }
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!stored.contains("credential-marker-secret-BAD"));

    let started = Arc::new(AtomicBool::new(false));
    let notify = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let busy: Arc<dyn ProviderLoginDriver> = Arc::new(BusyDriver {
        started: started.clone(),
        notify: notify.clone(),
        release: release.clone(),
    });
    let account_id = a.id.clone();
    let first = async {
        registry
            .start_login_flow(
                "tenant-a",
                &account_id,
                action(1),
                busy,
                flow_options(2_300, 2_000),
            )
            .await
    };
    let second = async {
        wait_started(&started, &notify).await;
        let second_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
            credential: "second-marker".into(),
        });
        let result = registry
            .start_login_flow(
                "tenant-a",
                &account_id,
                action(1),
                second_driver,
                flow_options(2_301, 1_000),
            )
            .await;
        release.notify_one();
        result
    };
    let (first_result, second_result) = tokio::join!(first, second);
    assert!(matches!(first_result, Ok(LoginFlowResult::Challenge(_))));
    assert!(matches!(second_result, Err(FlowError::Busy)));
    let final_view = registry.get(&a.id, 2_400).unwrap();
    assert_eq!(final_view.status, Status::PendingLogin);
    assert!(!final_view.credential.present);
}

#[tokio::test]
async fn runner_cancel_and_revoke_fence_late_authorization() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let driver = Arc::new(CancelWaitStepDriver {
        started: Arc::new(AtomicBool::new(false)),
        notify: Arc::new(tokio::sync::Notify::new()),
    });
    let dyn_driver: Arc<dyn ProviderLoginDriver> = driver.clone();
    let session = match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            dyn_driver.clone(),
            flow_options(2_000, 2_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Challenge(session) => session,
        LoginFlowResult::Authorized(_) => panic!("expected challenge"),
    };
    let account_id = a.id.clone();
    let session_id = session.id.clone();
    let step_future = async {
        registry
            .step_login_flow(
                "tenant-a",
                &account_id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: ACTOR.into(),
                    action: LoginAction::Poll,
                    form_values: BTreeMap::new(),
                    callback_url: None,
                    captcha: None,
                },
                dyn_driver,
                flow_options(2_010, 2_000),
            )
            .await
    };
    let cancel_future = async {
        wait_started(&driver.started, &driver.notify).await;
        let cancelled = registry
            .cancel_session("tenant-a", &account_id, &session_id, action(1), 2_020)
            .unwrap();
        assert_eq!(cancelled.phase, SessionPhase::Cancelled);
        cancel_account_inflight(&account_id);
    };
    let (step_result, ()) = tokio::join!(step_future, cancel_future);
    assert!(matches!(step_result, Err(FlowError::Cancelled)));
    let after_cancel = registry.get(&a.id, 2_100).unwrap();
    assert_eq!(after_cancel.status, Status::PendingLogin);
    assert_eq!(after_cancel.revision, 1);
    assert!(!after_cancel.credential.present);
    assert!(after_cancel.login_session.is_none());

    // Revoke while an immediate login result is already in flight.
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_000,
    );
    let started = Arc::new(AtomicBool::new(false));
    let notify = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RevokeStartDriver {
        started: started.clone(),
        notify: notify.clone(),
        release: release.clone(),
        credential: "late-marker-after-revoke".into(),
    });
    let b_id = b.id.clone();
    let login_future = async {
        registry
            .start_login_flow(
                "tenant-a",
                &b_id,
                action(1),
                driver,
                flow_options(3_010, 2_000),
            )
            .await
    };
    let revoke_future = async {
        wait_started(&started, &notify).await;
        let revoked = registry
            .revoke("tenant-a", &b_id, action(1), 3_020)
            .unwrap();
        assert_eq!(revoked.status, Status::Revoked);
        release.notify_one();
    };
    let (login_result, ()) = tokio::join!(login_future, revoke_future);
    expect_flow_refusal(login_result, is_conflict);
    let revoked = registry.get(&b.id, 3_100).unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert_eq!(revoked.generation, 2);
    assert!(!revoked.credential.present);
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!stored.contains("late-marker-after-revoke"));
    for key in store.list(&format!("{CREDENTIAL_PREFIX}:")).unwrap() {
        let value = store.get::<Value>(&key).unwrap().unwrap().to_string();
        assert!(!value.contains("late-marker-after-revoke"));
    }
    assert!(!serde_json::to_value(&revoked)
        .unwrap()
        .to_string()
        .contains("late-marker"));

    // Drain the in-flight entry from the cancelled account.
    cancel_account_inflight(&a.id);
}

#[tokio::test]
async fn runner_renewal_success_and_revoke_fence() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "renew-marker-v1".into(),
    });
    let active = match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            login_driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    };
    assert_eq!(active.status, Status::Active);
    assert_eq!(active.generation, 2);
    let renew_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "renew-marker-v2".into(),
    });
    let renewed = registry
        .renew_flow(
            "tenant-a",
            &a.id,
            action(2),
            renew_driver,
            flow_options(2_100, 1_000),
        )
        .await
        .unwrap();
    assert_eq!(renewed.generation, 3);
    assert_eq!(renewed.revision, 3);
    assert_eq!(renewed.credential.version, Some(3));
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &a.id, 3)
            .unwrap()
            .as_str(),
        "renew-marker-v2"
    );
    refusal(
        registry.reveal_credential("tenant-a", &a.id, 2),
        is_conflict,
    );
    assert_eq!(
        registry
            .bound_dispatch("tenant-a", &a.id, 2, 2_200)
            .unwrap()
            .reason,
        "generation_stale"
    );
    assert!(
        registry
            .bound_dispatch("tenant-a", &a.id, 3, 2_200)
            .unwrap()
            .eligible
    );
    let old = store
        .get::<Value>(&credential_key("tenant-a", &a.id, 2))
        .unwrap()
        .unwrap()
        .to_string();
    assert!(!old.contains("enc1:") && !old.contains("renew-marker-v1"));

    // Revoke while a renewal result is in flight: late credential is discarded.
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_000,
    );
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "renew-b-marker-v1".into(),
    });
    match registry
        .start_login_flow(
            "tenant-a",
            &b.id,
            action(1),
            login_driver,
            flow_options(3_100, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(_) => {}
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    }
    let started = Arc::new(AtomicBool::new(false));
    let notify = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(RevokeRenewDriver {
        started: started.clone(),
        notify: notify.clone(),
        release: release.clone(),
        credential: "late-renewal-marker-v2".into(),
    });
    let b_id = b.id.clone();
    let renew_future = async {
        registry
            .renew_flow(
                "tenant-a",
                &b_id,
                action(2),
                driver,
                flow_options(3_200, 2_000),
            )
            .await
    };
    let revoke_future = async {
        wait_started(&started, &notify).await;
        let revoked = registry
            .revoke("tenant-a", &b_id, action(2), 3_210)
            .unwrap();
        assert_eq!(revoked.status, Status::Revoked);
        release.notify_one();
    };
    let (renew_result, ()) = tokio::join!(renew_future, revoke_future);
    expect_flow_refusal(renew_result, is_conflict);
    let revoked = registry.get(&b.id, 3_300).unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert!(!revoked.credential.present);
    refusal(
        registry.reveal_credential("tenant-a", &b.id, 3),
        is_conflict,
    );
    let stored = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!stored.contains("late-renewal-marker-v2"));
    let b_old = store
        .get::<Value>(&credential_key("tenant-a", &b.id, 2))
        .unwrap()
        .unwrap()
        .to_string();
    assert!(!b_old.contains("enc1:") && !b_old.contains("renew-b-marker-v1"));
}

#[test]
fn pre_enrollment_mapping_is_optional_unique_and_lookupable() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let pre_a = "00000000-0000-4000-8000-0000000000a1";
    let pre_b = "00000000-0000-4000-8000-0000000000b2";

    refusal(
        registry.create(
            CreateInput {
                tenant_id: Some("tenant-a".into()),
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some("not-a-uuid".into()),
            },
            ACTOR.into(),
            1_000,
        ),
        is_input,
    );
    let a = registry
        .create(
            CreateInput {
                tenant_id: Some("tenant-a".into()),
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(pre_a.into()),
            },
            ACTOR.into(),
            1_010,
        )
        .unwrap();
    assert_eq!(a.pre_enroll_account_id.as_deref(), Some(pre_a));
    assert_eq!(
        serde_json::to_value(&a).unwrap()["pre_enroll_account_id"],
        pre_a
    );
    // The same pre-enrollment account cannot be bound twice across tenants/channels.
    refusal(
        registry.create(
            CreateInput {
                tenant_id: Some("tenant-b".into()),
                channel_id: "channel-b".into(),
                provider: "provider-b".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(pre_a.into()),
            },
            ACTOR.into(),
            1_020,
        ),
        is_conflict,
    );
    let b = registry
        .create(
            CreateInput {
                tenant_id: Some("tenant-b".into()),
                channel_id: "channel-b".into(),
                provider: "provider-b".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(pre_b.into()),
            },
            ACTOR.into(),
            1_030,
        )
        .unwrap();
    assert_eq!(b.pre_enroll_account_id.as_deref(), Some(pre_b));

    let found = registry.find_by_pre_enrollment(pre_a, 1_100).unwrap();
    assert_eq!(found.id, a.id);
    assert_eq!(found.tenant_id, "tenant-a");
    assert_eq!(found.pre_enroll_account_id.as_deref(), Some(pre_a));
    refusal(
        registry.find_by_pre_enrollment("00000000-0000-4000-8000-0000000000c3", 1_100),
        is_not_found,
    );
    refusal(registry.find_by_pre_enrollment("bad", 1_100), is_input);

    let unmapped = create(
        &registry,
        Some("tenant-c"),
        "channel-c",
        "provider-c",
        1_200,
    );
    assert!(unmapped.pre_enroll_account_id.is_none());
    assert!(serde_json::to_value(&unmapped).unwrap()["pre_enroll_account_id"].is_null());

    let source_lock = serde_json::to_value(lock()).unwrap();
    let request = serde_json::from_value::<CreateRequest>(json!({
        "channel_id": "channel-a",
        "source_lock": source_lock,
        "pre_enroll_account_id": pre_a,
    }))
    .unwrap();
    assert_eq!(request.pre_enroll_account_id.as_deref(), Some(pre_a));
    assert!(serde_json::from_value::<CreateRequest>(json!({
        "channel_id": "channel-a",
        "source_lock": source_lock,
        "pre_enroll_account_id": "bad",
    }))
    .is_ok());
}

fn normalized_material(account_id: &str, provider: &str, secret: Value, public: Value) -> String {
    serde_json::to_string(&json!({
        "id": account_id,
        "provider": provider,
        "identity": "tenant-identity-a",
        "secret": secret,
        "public": public,
    }))
    .unwrap()
}

#[test]
fn account_update_cas_fences_generation_and_tombstones_old_credential() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let old_secret = json!({"accessToken": "old-token-marker", "refreshToken": "r1-marker"});
    let old_public = json!({"name": "account-a"});
    let material = normalized_material(&a.id, "provider-a", old_secret.clone(), old_public.clone());
    let completed = complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        &material,
        None,
        1_200,
    )
    .unwrap();
    assert_eq!(completed.status, Status::Active);
    assert_eq!(completed.revision, 2);
    assert_eq!(completed.generation, 2);
    let before = registry
        .reveal_credential("tenant-a", &a.id, 2)
        .unwrap()
        .as_str()
        .to_owned();

    let mismatch = registry
        .update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: json!({"accessToken": "wrong", "refreshToken": "r1-marker"}),
                secret: json!({"accessToken": "new-token-marker", "refreshToken": "r2-marker"}),
                public: json!({"name": "renamed"}),
            },
            1_300,
        )
        .unwrap();
    assert!(matches!(mismatch, CasUpdateOutcome::NotUpdated));
    let unchanged = registry.get(&a.id, 1_301).unwrap();
    assert_eq!(unchanged.revision, 2);
    assert_eq!(unchanged.generation, 2);
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &a.id, 2)
            .unwrap()
            .as_str(),
        before
    );

    let new_secret = json!({"accessToken": "new-token-marker", "refreshToken": "r2-marker"});
    let new_public = json!({"name": "account-a-renamed"});
    let legacy_expect = Value::String(serde_json::to_string(&old_secret).unwrap());
    let updated = registry
        .update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: legacy_expect,
                secret: new_secret.clone(),
                public: new_public.clone(),
            },
            1_400,
        )
        .unwrap();
    let view = match updated {
        CasUpdateOutcome::Updated(view) => view,
        CasUpdateOutcome::NotUpdated => panic!("expected CAS update"),
    };
    assert_eq!(view.revision, 3);
    assert_eq!(view.generation, 3);
    assert_eq!(view.credential.version, Some(3));
    let revealed = registry.reveal_credential("tenant-a", &a.id, 3).unwrap();
    let parsed: Value = serde_json::from_str(revealed.as_str()).unwrap();
    assert_eq!(parsed["secret"], new_secret);
    assert_eq!(parsed["public"], new_public);
    assert_eq!(parsed["id"], a.id);
    assert_eq!(parsed["provider"], "provider-a");
    assert_eq!(parsed["identity"], "tenant-identity-a");
    let old = store
        .get::<Value>(&credential_key("tenant-a", &a.id, 2))
        .unwrap()
        .unwrap()
        .to_string();
    assert!(!old.contains("enc1:") && !old.contains("old-token-marker"));
    let book_text = store.get::<Value>(KEY).unwrap().unwrap().to_string();
    assert!(!book_text.contains("new-token-marker") && !book_text.contains("old-token-marker"));
    for key in store.list(AUDIT).unwrap() {
        let text = store.get::<Value>(&key).unwrap().unwrap().to_string();
        assert!(!text.contains("new-token-marker") && !text.contains("old-token-marker"));
    }

    // Stale generation and malformed A2A inputs fail closed without writing.
    refusal(
        registry.update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: new_secret.clone(),
                secret: json!({"accessToken": "stale"}),
                public: json!({}),
            },
            1_500,
        ),
        is_conflict,
    );
    for (expect_secret, secret, public) in [
        (json!("not-json"), json!({"accessToken": "x"}), json!({})),
        (new_secret.clone(), json!("raw-token-string"), json!({})),
        (new_secret.clone(), json!({}), json!({})),
        (
            new_secret.clone(),
            json!({"accessToken": "x"}),
            json!("bad-public"),
        ),
    ] {
        refusal(
            registry.update_credential_cas(
                "tenant-a",
                &a.id,
                CasUpdateInput {
                    expected_generation: 3,
                    expect_secret,
                    secret,
                    public,
                },
                1_510,
            ),
            is_input,
        );
    }

    let pending_session = begin(&registry, "tenant-a", &a.id, 3, 1_600);
    refusal(
        registry.update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 3,
                expect_secret: new_secret.clone(),
                secret: json!({"accessToken": "while-pending"}),
                public: json!({}),
            },
            1_610,
        ),
        is_conflict,
    );
    registry
        .cancel_session("tenant-a", &a.id, &pending_session.id, action(3), 1_620)
        .unwrap();
    let disabled = registry
        .disable("tenant-a", &a.id, action(3), 1_630)
        .unwrap();
    assert_eq!(disabled.status, Status::Disabled);
    refusal(
        registry.update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 3,
                expect_secret: new_secret.clone(),
                secret: json!({"accessToken": "while-disabled"}),
                public: json!({}),
            },
            1_640,
        ),
        is_conflict,
    );
    let revoked = registry
        .revoke("tenant-a", &a.id, action(4), 1_650)
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    refusal(
        registry.update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 3,
                expect_secret: new_secret,
                secret: json!({"accessToken": "after-revoke"}),
                public: json!({}),
            },
            1_660,
        ),
        is_conflict,
    );
}

#[test]
fn account_update_cas_rejects_non_normalized_material_and_wrong_tenant() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        "raw-token-marker",
        None,
        1_200,
    )
    .unwrap();
    refusal(
        registry.update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: json!({"accessToken": "raw-token-marker"}),
                secret: json!({"accessToken": "new"}),
                public: json!({}),
            },
            1_300,
        ),
        is_corrupt,
    );
    assert_eq!(registry.get(&a.id, 1_301).unwrap().generation, 2);
    refusal(
        registry.update_credential_cas(
            "tenant-b",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: json!({"accessToken": "raw-token-marker"}),
                secret: json!({"accessToken": "new"}),
                public: json!({}),
            },
            1_310,
        ),
        is_not_found,
    );
}

#[test]
fn provider_account_book_verifies_dispatch_generation_expiry_and_source_lock_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(open(dir.path()));
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let secret =
        json!({"accessToken": "book-secret-marker", "refreshToken": "book-refresh-marker"});
    let material =
        normalized_material(&a.id, "provider-a", secret, json!({"name": "book-account"}));
    complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        &material,
        None,
        1_200,
    )
    .unwrap();
    let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
    let evidence = source_lock_evidence(&lock());
    assert_eq!(
        book.eligible_provider_at("tenant-a", &a.id, 2, Some(evidence.as_str()), 2_000)
            .unwrap(),
        "provider-a"
    );
    // Source-lock absent: existing dispatch semantics still apply.
    assert_eq!(
        book.eligible_provider_at("tenant-a", &a.id, 2, None, 2_000)
            .unwrap(),
        "provider-a"
    );

    // Every source-lock field participates in the full equality proof.
    let base = serde_json::to_value(lock()).unwrap();
    for (field, value) in [
        ("id", json!("other-plugin")),
        ("version", json!("9.9.9")),
        ("target", json!("wasm32-wasi")),
        ("catalog_sha256", json!("c".repeat(64))),
        ("archive_sha256", json!("d".repeat(64))),
        ("archive_bytes", json!(1_235)),
    ] {
        let mut altered = base.clone();
        altered[field] = value;
        let altered_text = serde_json::to_string(&altered).unwrap();
        let error = book
            .eligible_provider_at("tenant-a", &a.id, 2, Some(altered_text.as_str()), 2_000)
            .unwrap_err();
        assert!(error.contains("source_lock"), "field {field}: {error}");
        assert!(!error.contains("book-secret-marker"));
        assert!(!error.contains("book-refresh-marker"));
    }
    for evidence in ["", "not-json", "{}", r#"{"id":"agent2api-wasm-atomcode"}"#] {
        assert!(book
            .eligible_provider_at("tenant-a", &a.id, 2, Some(evidence), 2_000)
            .is_err());
    }
    // Tenant, generation and existence failures.
    assert!(book
        .eligible_provider_at("tenant-b", &a.id, 2, Some(evidence.as_str()), 2_000)
        .is_err());
    assert!(book
        .eligible_provider_at("tenant-a", &a.id, 1, Some(evidence.as_str()), 2_000)
        .is_err());
    assert!(book
        .eligible_provider_at(
            "tenant-a",
            "00000000-0000-4000-8000-0000000000ff",
            2,
            Some(evidence.as_str()),
            2_000
        )
        .is_err());

    // Missing credential and pending login are rejected.
    let pending = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_300,
    );
    assert!(book
        .eligible_provider_at("tenant-a", &pending.id, 1, None, 2_000)
        .is_err());
    // Expired credential is rejected by the existing dispatch semantics.
    let expired = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_400,
    );
    let session = begin(&registry, "tenant-a", &expired.id, 1, 1_500);
    complete(
        &registry,
        "tenant-a",
        &expired.id,
        &session.id,
        &normalized_material(
            &expired.id,
            "provider-a",
            json!({"accessToken": "expired-marker"}),
            json!({}),
        ),
        Some(5_000),
        1_600,
    )
    .unwrap();
    assert!(book
        .eligible_provider_at("tenant-a", &expired.id, 2, None, 4_999)
        .is_ok());
    let expired_error = book
        .eligible_provider_at("tenant-a", &expired.id, 2, None, 5_000)
        .unwrap_err();
    assert!(expired_error.contains("credential_expired"));
    assert!(!expired_error.contains("expired-marker"));

    // Disabled, re-enabled and revoked states fail closed.
    let lifecycle = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_700,
    );
    let session = begin(&registry, "tenant-a", &lifecycle.id, 1, 1_800);
    complete(
        &registry,
        "tenant-a",
        &lifecycle.id,
        &session.id,
        &normalized_material(
            &lifecycle.id,
            "provider-a",
            json!({"accessToken": "lifecycle-marker"}),
            json!({}),
        ),
        None,
        1_900,
    )
    .unwrap();
    registry
        .disable("tenant-a", &lifecycle.id, action(2), 2_000)
        .unwrap();
    let disabled_error = book
        .eligible_provider_at("tenant-a", &lifecycle.id, 2, None, 2_100)
        .unwrap_err();
    assert!(disabled_error.contains("account_disabled"));
    registry
        .enable("tenant-a", &lifecycle.id, action(3), 2_200)
        .unwrap();
    assert!(book
        .eligible_provider_at("tenant-a", &lifecycle.id, 2, None, 2_300)
        .is_ok());
    registry
        .revoke("tenant-a", &lifecycle.id, action(4), 2_400)
        .unwrap();
    let revoked_error = book
        .eligible_provider_at("tenant-a", &lifecycle.id, 3, None, 2_500)
        .unwrap_err();
    assert!(revoked_error.contains("account_revoked"));
    assert!(book
        .eligible_provider_at("tenant-a", &lifecycle.id, 2, None, 2_500)
        .is_err());

    // Trait entry point shares the same behavior.
    use crate::plugin_runtime::SealedProviderAccountBook;
    assert_eq!(
        SealedProviderAccountBook::eligible_provider(
            &book,
            "tenant-a",
            &a.id,
            2,
            Some(evidence.as_str())
        )
        .unwrap(),
        "provider-a"
    );
    assert!(
        SealedProviderAccountBook::eligible_provider(&book, "tenant-a", &a.id, 2, Some("{}"))
            .is_err()
    );
}

#[test]
fn provider_account_book_credential_material_and_resolver_fail_closed() {
    use crate::plugin_runtime::{
        sealed_account_resolver, InvocationContext, SealedProviderAccountBook,
    };

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(open(dir.path()));
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let secret =
        json!({"accessToken": "resolver-secret-marker", "refreshToken": "resolver-refresh-marker"});
    let material = normalized_material(
        &a.id,
        "provider-a",
        secret.clone(),
        json!({"name": "resolver-account"}),
    );
    complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        &material,
        None,
        1_200,
    )
    .unwrap();
    let book = Arc::new(ProviderAccountBook::new(
        store.clone(),
        dir.path().to_path_buf(),
    ));
    let evidence = source_lock_evidence(&lock());

    assert_eq!(
        book.sealed_credential_material("tenant-a", &a.id, 2)
            .unwrap(),
        material
    );
    for (tenant, generation) in [("tenant-b", 2), ("tenant-a", 1), ("tenant-a", 3)] {
        let error = book
            .sealed_credential_material(tenant, &a.id, generation)
            .unwrap_err();
        assert!(!error.contains("resolver-secret-marker"));
        assert!(!error.contains("resolver-refresh-marker"));
    }
    // Disabled and revoked accounts fail closed without leaking material.
    let lifecycle = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_300,
    );
    let session = begin(&registry, "tenant-a", &lifecycle.id, 1, 1_400);
    complete(
        &registry,
        "tenant-a",
        &lifecycle.id,
        &session.id,
        &normalized_material(
            &lifecycle.id,
            "provider-a",
            json!({"accessToken": "lifecycle-credential-marker"}),
            json!({}),
        ),
        None,
        1_500,
    )
    .unwrap();
    registry
        .disable("tenant-a", &lifecycle.id, action(2), 1_600)
        .unwrap();
    let disabled = book
        .sealed_credential_material("tenant-a", &lifecycle.id, 2)
        .unwrap_err();
    assert!(!disabled.contains("lifecycle-credential-marker"));
    registry
        .enable("tenant-a", &lifecycle.id, action(3), 1_700)
        .unwrap();
    registry
        .revoke("tenant-a", &lifecycle.id, action(4), 1_800)
        .unwrap();
    assert!(book
        .sealed_credential_material("tenant-a", &lifecycle.id, 3)
        .is_err());

    // Raw token material, empty secret and mismatched record id fail closed.
    let raw = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_900,
    );
    let session = begin(&registry, "tenant-a", &raw.id, 1, 2_000);
    complete(
        &registry,
        "tenant-a",
        &raw.id,
        &session.id,
        "raw-token-secret-marker",
        None,
        2_100,
    )
    .unwrap();
    let raw_error = book
        .sealed_credential_material("tenant-a", &raw.id, 2)
        .unwrap_err();
    assert!(!raw_error.contains("raw-token-secret-marker"));

    let empty = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        2_200,
    );
    let session = begin(&registry, "tenant-a", &empty.id, 1, 2_300);
    complete(
        &registry,
        "tenant-a",
        &empty.id,
        &session.id,
        &serde_json::to_string(&json!({"id": empty.id.clone(), "secret": {}, "public": {}}))
            .unwrap(),
        None,
        2_400,
    )
    .unwrap();
    assert!(book
        .sealed_credential_material("tenant-a", &empty.id, 2)
        .is_err());

    let wrong_id = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        2_500,
    );
    let session = begin(&registry, "tenant-a", &wrong_id.id, 1, 2_600);
    let wrong_material = normalized_material(
        "00000000-0000-4000-8000-0000000000aa",
        "provider-a",
        json!({"accessToken": "wrong-id-marker"}),
        json!({}),
    );
    complete(
        &registry,
        "tenant-a",
        &wrong_id.id,
        &session.id,
        &wrong_material,
        None,
        2_700,
    )
    .unwrap();
    let wrong_error = book
        .sealed_credential_material("tenant-a", &wrong_id.id, 2)
        .unwrap_err();
    assert!(!wrong_error.contains("wrong-id-marker"));

    // End-to-end through the runtime's SealedAccountResolver.
    let resolver = sealed_account_resolver(book);
    let context = InvocationContext {
        tenant_id: "tenant-a".into(),
        account_id: a.id.clone(),
        account_generation: 2,
        source_lock: Some(evidence.clone()),
        ..InvocationContext::default()
    };
    let record = resolver.resolve_account(&context).unwrap();
    assert_eq!(record["id"], a.id);
    assert_eq!(record["provider"], "provider-a");
    assert_eq!(record["identity"], "tenant-identity-a");
    assert_eq!(record["secret"], secret);
    assert_eq!(record["public"], json!({"name": "resolver-account"}));
    let keys = record
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<HashSet<_>>();
    assert_eq!(keys.len(), 5);
    for key in ["id", "provider", "identity", "secret", "public"] {
        assert!(keys.contains(key));
    }

    // Missing source_lock keeps existing dispatch semantics; mismatches fail.
    let mut no_lock = context.clone();
    no_lock.source_lock = None;
    assert!(resolver.resolve_account(&no_lock).is_some());
    let mut bad_lock = context.clone();
    let mut altered = serde_json::to_value(lock()).unwrap();
    altered["archive_sha256"] = json!("e".repeat(64));
    bad_lock.source_lock = Some(serde_json::to_string(&altered).unwrap());
    assert!(resolver.resolve_account(&bad_lock).is_none());
    let mut stale = context.clone();
    stale.account_generation = 1;
    assert!(resolver.resolve_account(&stale).is_none());
    let mut wrong_tenant = context.clone();
    wrong_tenant.tenant_id = "tenant-b".into();
    assert!(resolver.resolve_account(&wrong_tenant).is_none());
    // Raw/non-normalized credential fails resolver construction.
    let raw_context = InvocationContext {
        tenant_id: "tenant-a".into(),
        account_id: raw.id.clone(),
        account_generation: 2,
        source_lock: None,
        ..InvocationContext::default()
    };
    assert!(resolver.resolve_account(&raw_context).is_none());
    // Revocation immediately blocks resolution for the new generation too.
    registry
        .revoke("tenant-a", &a.id, action(2), 2_800)
        .unwrap();
    let mut revoked = context.clone();
    revoked.account_generation = 3;
    assert!(resolver.resolve_account(&revoked).is_none());
}

#[test]
fn provider_account_book_update_credential_material_cas_and_errors_do_not_leak() {
    use crate::plugin_runtime::SealedProviderAccountBook;

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(open(dir.path()));
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let old_secret = json!({
        "accessToken": "trait-old-secret-marker",
        "refreshToken": "trait-refresh-marker"
    });
    complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        &normalized_material(
            &a.id,
            "provider-a",
            old_secret.clone(),
            json!({"name": "trait-account"}),
        ),
        None,
        1_200,
    )
    .unwrap();
    let book = ProviderAccountBook::new(store.clone(), dir.path().to_path_buf());
    const FAILED: &str = "provider account credential update failed";

    let mismatch = SealedProviderAccountBook::update_credential_material(
        &book,
        "tenant-a",
        &a.id,
        2,
        json!({"accessToken": "trait-wrong-marker"}),
        json!({"accessToken": "trait-new-secret-marker"}),
        json!({"name": "trait-renamed"}),
    )
    .unwrap();
    assert!(!mismatch);
    assert_eq!(registry.get(&a.id, 1_300).unwrap().generation, 2);

    for (expect, secret, public) in [
        (
            json!("not-json"),
            json!({"accessToken": "trait-value-marker"}),
            json!({}),
        ),
        (
            old_secret.clone(),
            json!("trait-raw-secret-marker"),
            json!({}),
        ),
        (old_secret.clone(), json!({}), json!({})),
        (
            old_secret.clone(),
            json!({"accessToken": "trait-value-marker"}),
            json!("trait-bad-public-marker"),
        ),
    ] {
        let error = SealedProviderAccountBook::update_credential_material(
            &book, "tenant-a", &a.id, 2, expect, secret, public,
        )
        .unwrap_err();
        assert_eq!(error, FAILED);
        assert!(!error.contains("trait-"));
    }

    let stale = SealedProviderAccountBook::update_credential_material(
        &book,
        "tenant-a",
        &a.id,
        1,
        old_secret.clone(),
        json!({"accessToken": "trait-new-secret-marker"}),
        json!({}),
    )
    .unwrap_err();
    assert_eq!(stale, FAILED);
    assert!(!stale.contains("trait-"));

    let wrong_tenant = SealedProviderAccountBook::update_credential_material(
        &book,
        "tenant-b",
        &a.id,
        2,
        old_secret.clone(),
        json!({"accessToken": "trait-new-secret-marker"}),
        json!({}),
    )
    .unwrap_err();
    assert_eq!(wrong_tenant, FAILED);
    assert!(!wrong_tenant.contains("trait-"));
    assert_eq!(registry.get(&a.id, 1_350).unwrap().generation, 2);

    let new_secret = json!({
        "accessToken": "trait-new-secret-marker",
        "refreshToken": "trait-refresh-2"
    });
    let new_public = json!({"name": "trait-renamed"});
    let updated = SealedProviderAccountBook::update_credential_material(
        &book,
        "tenant-a",
        &a.id,
        2,
        old_secret,
        new_secret.clone(),
        new_public.clone(),
    )
    .unwrap();
    assert!(updated);
    let view = registry.get(&a.id, 1_400).unwrap();
    assert_eq!(view.generation, 3);
    assert_eq!(view.revision, 3);
    let material = book
        .sealed_credential_material_at("tenant-a", &a.id, 3, 1_400)
        .unwrap();
    let record: Value = serde_json::from_str(&material).unwrap();
    assert_eq!(record["secret"], new_secret);
    assert_eq!(record["public"], new_public);
    assert_eq!(record["id"], a.id);
    assert_eq!(record["provider"], "provider-a");
    assert_eq!(record["identity"], "tenant-identity-a");
}

#[test]
fn credential_expiry_extracts_seconds_millis_rfc3339_and_public_secret() {
    assert_eq!(
        credential_expiry_ms(&json!({"secret": {"expiresAt": 1_800_000_000u64}})),
        Some(1_800_000_000_000)
    );
    assert_eq!(
        credential_expiry_ms(&json!({"expiresAtMs": 1_800_000_000_123u64})),
        Some(1_800_000_000_123)
    );
    assert_eq!(
        credential_expiry_ms(&json!({
            "public": {"accessTokenExpiresAt": "2030-01-01T00:00:00Z"},
            "secret": {"tokenExpiresAt": 1_700_000_000u64}
        })),
        Some(1_893_456_000_000)
    );
    assert_eq!(
        credential_expiry_ms(&json!({"expires_at": "1700000000"})),
        Some(1_700_000_000_000)
    );
    assert_eq!(
        credential_expiry_ms(&json!({
            "expiresAt": 1_700_000_000u64,
            "secret": {"expiresAt": 1_700_000_500u64}
        })),
        Some(1_700_000_500_000)
    );
    assert_eq!(
        credential_expiry_ms(&json!({"secret": {"expiresAt": 0, "tokenExpireAt": "nope"}})),
        None
    );
    assert_eq!(credential_expiry_ms(&json!("not-an-object")), None);
}

#[tokio::test]
async fn cas_update_refreshes_credential_expiry_from_rotated_secret() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let initial = json!({
        "id": a.id,
        "provider": "provider-a",
        "identity": "user-1",
        "secret": {"accessToken": "old"},
        "public": {}
    })
    .to_string();
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: initial,
    });
    match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => {
            assert_eq!(view.generation, 2);
            assert_eq!(view.credential.expires_at_ms, Some(99_000));
        }
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    }
    let outcome = registry
        .update_credential_cas(
            "tenant-a",
            &a.id,
            CasUpdateInput {
                expected_generation: 2,
                expect_secret: json!({"accessToken": "old"}),
                secret: json!({"accessToken": "new", "expiresAt": 1_800_000_000u64}),
                public: json!({"name": "rotated"}),
            },
            2_100,
        )
        .unwrap();
    let view = match outcome {
        CasUpdateOutcome::Updated(view) => view,
        CasUpdateOutcome::NotUpdated => panic!("expected CAS update"),
    };
    assert_eq!(view.generation, 3);
    assert_eq!(view.credential.expires_at_ms, Some(1_800_000_000_000));
    let revealed = registry
        .reveal_credential("tenant-a", &a.id, 3)
        .unwrap()
        .as_str()
        .to_owned();
    assert!(revealed.contains("\"new\""));
    assert!(!revealed.contains("\"old\""));
}

struct SelfUpdateRenewDriver {
    store: Arc<FileStore>,
    dir: std::path::PathBuf,
    disable_after: bool,
    now_ms: u64,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for SelfUpdateRenewDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        let accounts = ProviderAccounts::new(&self.store, self.dir.clone())
            .map_err(|_| DriverError::new("protocol"))?;
        let outcome = accounts
            .update_credential_cas(
                &request.account.tenant_id,
                &request.account.account_id,
                CasUpdateInput {
                    expected_generation: request.account.expected_generation,
                    expect_secret: json!({"accessToken": "old"}),
                    secret: json!({"accessToken": "new", "expiresAt": 1_800_000_000u64}),
                    public: json!({"name": "rotated"}),
                },
                self.now_ms,
            )
            .map_err(|_| DriverError::new("protocol"))?;
        if self.disable_after {
            if let CasUpdateOutcome::Updated(view) = outcome {
                accounts
                    .disable(
                        &request.account.tenant_id,
                        &request.account.account_id,
                        ActionInput {
                            expected_revision: view.revision,
                            actor: ACTOR.to_owned(),
                        },
                        self.now_ms + 10,
                    )
                    .map_err(|_| DriverError::new("protocol"))?;
            }
        }
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new("late-dummy-credential"),
            expires_at_ms: None,
        })
    }
}

#[tokio::test]
async fn renew_flow_accepts_plugin_self_update_and_keeps_fences() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(open(dir.path()));
    let registry = ProviderAccounts::new(&store, dir.path().to_path_buf()).unwrap();
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let initial = json!({
        "id": a.id,
        "provider": "provider-a",
        "identity": "user-1",
        "secret": {"accessToken": "old"},
        "public": {}
    })
    .to_string();
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: initial.clone(),
    });
    match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            login_driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => assert_eq!(view.generation, 2),
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    }
    let renew_driver: Arc<dyn ProviderLoginDriver> = Arc::new(SelfUpdateRenewDriver {
        store: store.clone(),
        dir: dir.path().to_path_buf(),
        disable_after: false,
        now_ms: 2_100,
    });
    let renewed = registry
        .renew_flow(
            "tenant-a",
            &a.id,
            action(2),
            renew_driver,
            flow_options(2_100, 1_000),
        )
        .await
        .unwrap();
    assert_eq!(renewed.generation, 3);
    assert_eq!(renewed.revision, 3);
    assert_eq!(renewed.credential.expires_at_ms, Some(1_800_000_000_000));
    let revealed = registry
        .reveal_credential("tenant-a", &a.id, 3)
        .unwrap()
        .as_str()
        .to_owned();
    assert!(revealed.contains("\"new\""));
    assert!(!revealed.contains("late-dummy-credential"));

    // A plugin that self-updates and then disables the account cannot commit.
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_000,
    );
    let initial_b = json!({
        "id": b.id,
        "provider": "provider-a",
        "identity": "user-2",
        "secret": {"accessToken": "old"},
        "public": {}
    })
    .to_string();
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: initial_b,
    });
    match registry
        .start_login_flow(
            "tenant-a",
            &b.id,
            action(1),
            login_driver,
            flow_options(3_100, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => assert_eq!(view.generation, 2),
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    }
    let renew_driver: Arc<dyn ProviderLoginDriver> = Arc::new(SelfUpdateRenewDriver {
        store: store.clone(),
        dir: dir.path().to_path_buf(),
        disable_after: true,
        now_ms: 3_200,
    });
    let result = registry
        .renew_flow(
            "tenant-a",
            &b.id,
            action(2),
            renew_driver,
            flow_options(3_200, 1_000),
        )
        .await;
    expect_flow_refusal(result, is_conflict);
    let after = registry.get(&b.id, 3_300).unwrap();
    assert_eq!(after.status, Status::Disabled);
}

struct SmsDriver;

fn sms_config_json() -> Value {
    json!({
        "phone_label": "Phone number",
        "phone_placeholder": "11 digits",
        "country_codes": [{"value": "86", "label": "+86 Mainland China"}],
        "phone_min_length": 11,
        "phone_max_length": 11,
        "code_min_length": 4,
        "code_max_length": 8,
        "resend_after_seconds": 60,
        "expires_after_seconds": 300
    })
}

fn sms_challenge_json(sent: bool, phone: &str) -> Value {
    json!({
        "kind": "sms",
        "instructions": "Sign in with SMS using Phone number.",
        "sms": {
            "config": sms_config_json(),
            "phone": phone,
            "country_code": "86",
            "sent": sent,
            "expired": false,
            "retry_after_seconds": 0,
            "expires_in_seconds": if sent { 300 } else { 0 },
            "message": ""
        }
    })
}

#[async_trait::async_trait]
impl ProviderLoginDriver for SmsDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Ok(DriverStep::Challenge {
            challenge: serde_json::from_value(sms_challenge_json(false, "")).unwrap(),
            context: "flow-sms-1".into(),
        })
    }

    async fn step_login(&self, request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        match request.action {
            LoginAction::SmsSend => {
                assert_eq!(
                    request.form_values.get("phone").map(String::as_str),
                    Some("13800138000")
                );
                assert_eq!(
                    request.form_values.get("country_code").map(String::as_str),
                    Some("86")
                );
                Ok(DriverStep::Challenge {
                    challenge: serde_json::from_value(sms_challenge_json(true, "13800138000"))
                        .unwrap(),
                    context: encode_login_context_with_sms(
                        "flow-sms-2",
                        None,
                        &LoginSmsState {
                            config: serde_json::from_value(sms_config_json()).unwrap(),
                            method_index: 0,
                            phone: "13800138000".into(),
                            country_code: "86".into(),
                            ticket: "{}".into(),
                            sent: true,
                            retry_at_ms: if request.context == "flow-sms-1" {
                                2_600
                            } else {
                                3_600
                            },
                            expires_at_ms: if request.context == "flow-sms-1" {
                                2_800
                            } else {
                                3_800
                            },
                            verify_attempts: 0,
                            message: String::new(),
                            step: "sms-step".into(),
                            challenge: None,
                        },
                    )
                    .unwrap(),
                })
            }
            LoginAction::SmsVerify => {
                assert_eq!(
                    request.form_values.get("code").map(String::as_str),
                    Some("123456")
                );
                Ok(DriverStep::Authorized {
                    credential: CredentialMaterial::new("sms-credential-marker"),
                    expires_at_ms: Some(88_000),
                })
            }
            _ => Ok(DriverStep::Failed {
                code: "invalid_request".into(),
            }),
        }
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }
}

#[tokio::test]
async fn sms_challenge_flow_validates_and_commits_credential() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(SmsDriver);
    let started = registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            driver.clone(),
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap();
    let session = match started {
        LoginFlowResult::Challenge(session) => session,
        LoginFlowResult::Authorized(_) => panic!("expected sms challenge"),
    };
    let json = serde_json::to_value(&session).unwrap();
    assert_eq!(json["challenge"]["kind"], json!("sms"));
    assert_eq!(
        json["challenge"]["sms"]["config"]["phone_label"],
        json!("Phone number")
    );
    assert!(!json.to_string().contains("ticket"));
    let session_id = json["id"].as_str().unwrap().to_owned();

    // Poll is not part of the SMS contract.
    let poll = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::Poll,
                form_values: BTreeMap::new(),
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_100, 1_000),
        )
        .await;
    expect_flow_refusal(poll, is_input);

    // Invalid phone is rejected before the runner is called.
    let bad_send = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::SmsSend,
                form_values: BTreeMap::from([("phone".to_owned(), "123".to_owned())]),
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_200, 1_000),
        )
        .await;
    expect_flow_refusal(bad_send, is_input);

    let sent = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::SmsSend,
                form_values: BTreeMap::from([
                    ("phone".to_owned(), "13800138000".to_owned()),
                    ("country_code".to_owned(), "86".to_owned()),
                ]),
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_300, 1_000),
        )
        .await
        .unwrap();
    let sent_session = match sent {
        LoginFlowResult::Challenge(session) => session,
        LoginFlowResult::Authorized(_) => panic!("expected sent sms challenge"),
    };
    let sent_json = serde_json::to_value(&sent_session).unwrap();
    assert_eq!(sent_json["challenge"]["sms"]["sent"], json!(true));
    assert_eq!(sent_json["challenge"]["sms"]["phone"], json!("13800138000"));

    let send_values = BTreeMap::from([
        ("phone".to_owned(), "13800138000".to_owned()),
        ("country_code".to_owned(), "86".to_owned()),
    ]);
    for (time, action, values) in [
        (2_500, LoginAction::SmsSend, send_values.clone()),
        (
            2_800,
            LoginAction::SmsVerify,
            BTreeMap::from([("code".to_owned(), "123456".to_owned())]),
        ),
    ] {
        let result = registry
            .step_login_flow(
                "tenant-a",
                &a.id,
                &session_id,
                StepInput {
                    expected_revision: 1,
                    actor: ACTOR.into(),
                    action,
                    form_values: values,
                    callback_url: None,
                    captcha: None,
                },
                driver.clone(),
                flow_options(time, 1_000),
            )
            .await;
        expect_flow_refusal(result, is_input);
        assert!(registry.get(&a.id, time).unwrap().login_session().is_some());
    }

    let resent = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::SmsSend,
                form_values: send_values,
                callback_url: None,
                captcha: None,
            },
            driver.clone(),
            flow_options(2_900, 1_000),
        )
        .await
        .unwrap();
    assert!(matches!(resent, LoginFlowResult::Challenge(_)));

    let verified = registry
        .step_login_flow(
            "tenant-a",
            &a.id,
            &session_id,
            StepInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                action: LoginAction::SmsVerify,
                form_values: BTreeMap::from([("code".to_owned(), "123456".to_owned())]),
                callback_url: None,
                captcha: None,
            },
            driver,
            flow_options(3_000, 1_000),
        )
        .await
        .unwrap();
    let view = match verified {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected sms authorization"),
    };
    assert_eq!(view.status, Status::Active);
    assert_eq!(view.credential.expires_at_ms, Some(88_000));
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &a.id, view.generation)
            .unwrap()
            .as_str(),
        "sms-credential-marker"
    );
}

type SeenStart = (Option<u64>, Value, Option<String>, Option<String>);

struct OptionsDriver {
    seen: Arc<Mutex<Vec<SeenStart>>>,
    import_seen: Arc<Mutex<Vec<String>>>,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for OptionsDriver {
    async fn start_login(&self, request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        self.seen.lock().unwrap().push((
            request.start.method_index,
            request.start.inputs.clone(),
            request.start.mode.clone(),
            request.start.locale.clone(),
        ));
        Ok(DriverStep::Challenge {
            challenge: challenge("Open the provider page"),
            context: "flow-options-1".into(),
        })
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new("unsupported"))
    }

    async fn import_account(
        &self,
        request: ImportDriverRequest,
    ) -> Result<DriverStep, DriverError> {
        let label = match request.source {
            ImportSource::Manual {
                method_index,
                inputs,
            } => {
                assert_eq!(method_index, 2);
                assert_eq!(inputs["phone"], json!("13800138000"));
                "manual".to_owned()
            }
            ImportSource::Desktop => "desktop".to_owned(),
            ImportSource::FileText { .. } => "file".to_owned(),
            ImportSource::FileBase64 { .. } => "file_base64".to_owned(),
            ImportSource::Guest { .. } => "guest".to_owned(),
        };
        self.import_seen.lock().unwrap().push(label);
        Ok(DriverStep::Authorized {
            credential: CredentialMaterial::new("import-credential-marker"),
            expires_at_ms: Some(77_000),
        })
    }
}

#[tokio::test]
async fn login_start_options_and_import_flow_are_validated_and_fenced() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let seen = Arc::new(Mutex::new(Vec::new()));
    let import_seen = Arc::new(Mutex::new(Vec::new()));
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(OptionsDriver {
        seen: seen.clone(),
        import_seen: import_seen.clone(),
    });
    let started = registry
        .start_login_flow_with_options(
            "tenant-a",
            &a.id,
            action(1),
            LoginStartOptions {
                method_index: Some(2),
                inputs: json!({"phone": "13800138000"}),
                mode: Some("external".to_owned()),
                locale: Some("en".to_owned()),
            },
            driver.clone(),
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap();
    assert!(matches!(started, LoginFlowResult::Challenge(_)));
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        &[(
            Some(2),
            json!({"phone": "13800138000"}),
            Some("external".to_owned()),
            Some("en".to_owned())
        )]
    );
    for bad in [
        LoginStartOptions {
            mode: Some("bogus".to_owned()),
            ..LoginStartOptions::default()
        },
        LoginStartOptions {
            locale: Some("fr".to_owned()),
            ..LoginStartOptions::default()
        },
        LoginStartOptions {
            inputs: json!({"__proto__": "x"}),
            ..LoginStartOptions::default()
        },
        LoginStartOptions {
            inputs: json!({"phone": 1}),
            ..LoginStartOptions::default()
        },
        LoginStartOptions {
            method_index: Some(9_007_199_254_740_992),
            ..LoginStartOptions::default()
        },
    ] {
        let result = registry
            .start_login_flow_with_options(
                "tenant-a",
                &a.id,
                action(1),
                bad,
                driver.clone(),
                flow_options(2_100, 1_000),
            )
            .await;
        expect_flow_refusal(result, is_input);
    }

    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_000,
    );
    let imported = registry
        .import_credential_flow(
            "tenant-a",
            &b.id,
            action(1),
            ImportSource::Manual {
                method_index: 2,
                inputs: json!({"phone": "13800138000"}),
            },
            driver.clone(),
            flow_options(3_100, 1_000),
        )
        .await
        .unwrap();
    let view = match imported {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected import authorization"),
    };
    assert_eq!(view.status, Status::Active);
    assert_eq!(view.credential.expires_at_ms, Some(77_000));
    assert_eq!(
        registry
            .reveal_credential("tenant-a", &b.id, view.generation)
            .unwrap()
            .as_str(),
        "import-credential-marker"
    );
    let c = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        3_200,
    );
    match registry
        .import_credential_flow(
            "tenant-a",
            &c.id,
            action(1),
            ImportSource::Desktop,
            driver.clone(),
            flow_options(3_300, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => assert_eq!(view.status, Status::Active),
        LoginFlowResult::Challenge(_) => panic!("expected desktop import authorization"),
    }
    assert_eq!(
        import_seen.lock().unwrap().as_slice(),
        &["manual", "desktop"]
    );
    // Import is fenced by revision and refuses revoked accounts.
    let revoked = registry
        .revoke(
            "tenant-a",
            &c.id,
            ActionInput {
                expected_revision: 2,
                actor: ACTOR.into(),
            },
            3_400,
        )
        .unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    let result = registry
        .import_credential_flow(
            "tenant-a",
            &c.id,
            ActionInput {
                expected_revision: 3,
                actor: ACTOR.into(),
            },
            ImportSource::Desktop,
            driver,
            flow_options(3_500, 1_000),
        )
        .await;
    expect_flow_refusal(result, is_conflict);
}

#[test]
fn callback_input_accepts_provider_specific_forms() {
    let flow = "flow-1";
    let raccoon = parse_callback_input(
        "office-raccoon://auth/callback?code=abc123&state=flow-1",
        flow,
    )
    .unwrap();
    assert_eq!(raccoon.code, "abc123");
    let loopback = parse_callback_input(
        "http://127.0.0.1:54321/oauth/callback?code=code-1&secret=sec-1",
        flow,
    )
    .unwrap();
    assert_eq!(loopback.code, "code-1");
    let secret_only = parse_callback_input(
        "http://localhost:54321/oauth/callback?secret=ticket-1",
        flow,
    )
    .unwrap();
    assert_eq!(secret_only.code, "ticket-1");
    let path_bound = parse_callback_input(
        "/api/session/login/wasm-callback/flow-1?code=path-code",
        flow,
    )
    .unwrap();
    assert_eq!(path_bound.code, "path-code");
    let https = parse_callback_input(
        "https://app.example/cb?state=flow-1&authorization_code=auth-code",
        flow,
    )
    .unwrap();
    assert_eq!(https.code, "auth-code");
    assert_eq!(
        parse_callback_input("bare-code-1", flow).unwrap().code,
        "bare-code-1"
    );
    for bad in [
        "office-raccoon://auth/callback?code=abc&state=other",
        "office-raccoon://auth/callback?code=abc",
        "https://app.example/cb?code=abc&state=flow-1&state=flow-1",
        "http://example.com/cb?code=abc",
        "http://127.0.0.1:54321/oauth/callback?error=denied&code=abc",
        "javascript:alert(1)",
        "bare code with space",
        "https://app.example/cb?code=abc&state=flow-1&code=def",
    ] {
        assert!(
            parse_callback_input(bad, flow).is_err(),
            "expected reject: {bad}"
        );
    }
}

#[test]
fn private_catalog_link_refuses_live_session_but_scrubs_expired_session() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let account = create(&registry, Some("tenant-a"), "plugin-a", "fixture", 1_000);
    let session = begin(&registry, "tenant-a", &account.id, account.revision, 2_000);
    let before = registry.get(&account.id, 2_100).unwrap();
    refusal(
        registry.link_private_catalog(&account.id, "fixture", action(before.revision), 2_100),
        is_conflict,
    );
    let after = registry
        .link_private_catalog(&account.id, "fixture", action(before.revision), 2_000 + TTL)
        .unwrap();
    assert_eq!(after.generation, before.generation);
    assert_eq!(after.status, before.status);
    assert!(!after.credential.present);
    let catalog_id = after.pre_enroll_account_id.as_deref().unwrap();
    let catalog = super::super::account_registry::Registry::new(&store)
        .unwrap()
        .get(catalog_id)
        .unwrap();
    assert_eq!(catalog.source_lock, lock());
    assert!(!catalog.runtime_authorized);
    let persisted = registry.read_book().unwrap();
    persisted.validate().unwrap();
    let expired = persisted.sessions.get(&session.id).unwrap();
    assert_eq!(expired.phase, SessionPhase::Expired);
    assert!(expired.context_envelope.is_empty());
}

#[test]
fn label_reorder_and_batch_keep_cas_and_permission_semantics() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-b",
        "provider-b",
        1_010,
    );
    let login_a = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let active_a = complete(
        &registry,
        "tenant-a",
        &a.id,
        &login_a.id,
        "m-a",
        None,
        1_200,
    )
    .unwrap();
    let login_b = begin(&registry, "tenant-a", &b.id, 1, 1_100);
    let active_b = complete(
        &registry,
        "tenant-a",
        &b.id,
        &login_b.id,
        "m-b",
        None,
        1_200,
    )
    .unwrap();

    // Admin label: trimmed, revision-fenced, never accepts control/oversized text.
    let labeled = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: active_a.revision,
                actor: ACTOR.into(),
                label: Some("  主力账号  ".into()),
                group: None,
            },
            1_300,
        )
        .unwrap();
    assert_eq!(labeled.label.as_deref(), Some("主力账号"));
    assert_eq!(labeled.revision, active_a.revision + 1);
    assert_eq!(labeled.credential.version, active_a.credential.version);
    refusal(
        registry.set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: active_a.revision,
                actor: ACTOR.into(),
                label: Some("stale".into()),
                group: None,
            },
            1_301,
        ),
        is_conflict,
    );
    refusal(
        registry.set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: labeled.revision,
                actor: ACTOR.into(),
                label: Some("x".repeat(65)),
                group: None,
            },
            1_302,
        ),
        is_input,
    );
    refusal(
        registry.set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: labeled.revision,
                actor: ACTOR.into(),
                label: Some("bad\nlabel".into()),
                group: None,
            },
            1_303,
        ),
        is_input,
    );
    let cleared = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: labeled.revision,
                actor: ACTOR.into(),
                label: Some("   ".into()),
                group: None,
            },
            1_304,
        )
        .unwrap();
    assert_eq!(cleared.label, None);

    // Custom group: trimmed, revision-fenced, preserved when the patch omits
    // it, and cleared by a blank value.
    let grouped = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: cleared.revision,
                actor: ACTOR.into(),
                label: Some("主力".into()),
                group: Some("  主力组  ".into()),
            },
            1_305,
        )
        .unwrap();
    assert_eq!(grouped.group.as_deref(), Some("主力组"));
    let relabeled = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: grouped.revision,
                actor: ACTOR.into(),
                label: None,
                group: Some(String::new()),
            },
            1_306,
        )
        .unwrap();
    assert_eq!(relabeled.label.as_deref(), Some("主力"));
    assert_eq!(relabeled.group, None);
    refusal(
        registry.set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: relabeled.revision,
                actor: ACTOR.into(),
                label: None,
                group: Some("bad\tgroup".into()),
            },
            1_307,
        ),
        is_input,
    );
    let cleared = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: relabeled.revision,
                actor: ACTOR.into(),
                label: Some("   ".into()),
                group: Some("   ".into()),
            },
            1_308,
        )
        .unwrap();
    assert_eq!(cleared.group, None);

    // Display order: list follows `order`; reorder requires an exact permutation.
    let ids: Vec<String> = registry
        .list(1_400)
        .unwrap()
        .into_iter()
        .map(|view| view.id)
        .collect();
    assert_eq!(ids, vec![a.id.clone(), b.id.clone()]);
    refusal(
        registry.reorder(vec![a.id.clone()], 1_400).map(|_| ()),
        is_conflict,
    );
    refusal(
        registry
            .reorder(vec![a.id.clone(), a.id.clone()], 1_400)
            .map(|_| ()),
        is_input,
    );
    refusal(
        registry
            .reorder(vec!["not-a-uuid".into(), b.id.clone()], 1_400)
            .map(|_| ()),
        is_input,
    );
    let reordered: Vec<String> = registry
        .reorder(vec![b.id.clone(), a.id.clone()], 1_400)
        .unwrap()
        .into_iter()
        .map(|view| view.id)
        .collect();
    assert_eq!(reordered, vec![b.id.clone(), a.id.clone()]);
    let listed: Vec<String> = registry
        .list(1_401)
        .unwrap()
        .into_iter()
        .map(|view| view.id)
        .collect();
    assert_eq!(listed, vec![b.id.clone(), a.id.clone()]);

    // Batch: per-item CAS fence; one stale item fails without aborting the rest.
    refusal(
        registry
            .apply_batch(BatchAction::Disable, vec![], ACTOR.into(), 1_500)
            .map(|_| ()),
        is_input,
    );
    let results = registry
        .apply_batch(
            BatchAction::Disable,
            vec![(a.id.clone(), cleared.revision), (b.id.clone(), 1)],
            ACTOR.into(),
            1_500,
        )
        .unwrap();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0].account_id, a.id);
    let disabled = results[0].result.as_ref().unwrap();
    assert_eq!(disabled.status, Status::Disabled);
    assert_eq!(disabled.revision, cleared.revision + 1);
    assert_eq!(results[1].account_id, b.id);
    assert!(matches!(results[1].result.as_ref(), Err(Refusal::Conflict)));
    let after = registry.get(&b.id, 1_501).unwrap();
    assert_eq!(after.status, Status::Active);
    assert_eq!(after.revision, active_b.revision);
    // Disabled account can be batch-enabled back with the new revision.
    let results = registry
        .apply_batch(
            BatchAction::Enable,
            vec![(a.id.clone(), disabled.revision)],
            ACTOR.into(),
            1_600,
        )
        .unwrap();
    assert_eq!(results[0].result.as_ref().unwrap().status, Status::Active);
    // Revoke through the batch path frees the generation like a single revoke.
    let results = registry
        .apply_batch(
            BatchAction::Revoke,
            vec![(b.id.clone(), active_b.revision)],
            ACTOR.into(),
            1_700,
        )
        .unwrap();
    let revoked = results[0].result.as_ref().unwrap();
    assert_eq!(revoked.status, Status::Revoked);
    assert!(!revoked.credential.present);
    registry.read_book().unwrap().validate().unwrap();
}

#[test]
fn provider_bound_accounts_omit_legacy_channel_binding() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let source_lock = serde_json::to_value(lock()).unwrap();

    // New request shape: bind to an installed provider plugin, no channel_id.
    let request: CreateRequest = serde_json::from_value(json!({
        "provider": "agent2api-wasm-atomcode",
        "source_lock": source_lock,
    }))
    .unwrap();
    assert!(request.channel_id.is_none());
    assert_eq!(request.provider.as_deref(), Some("agent2api-wasm-atomcode"));
    // Legacy request shape still deserializes.
    let legacy_request: CreateRequest = serde_json::from_value(json!({
        "channel_id": "channel-a",
        "source_lock": source_lock,
    }))
    .unwrap();
    assert_eq!(legacy_request.channel_id.as_deref(), Some("channel-a"));
    assert!(legacy_request.provider.is_none());

    let created = create(&registry, None, "", "agent2api-wasm-atomcode", 1_000);
    assert_eq!(created.channel_id, "");
    assert_eq!(created.provider, "agent2api-wasm-atomcode");
    let value = serde_json::to_value(&created).unwrap();
    assert!(value.get("channel_id").is_none());
    assert!(value["dispatch"].get("channel_id").is_none());
    assert_eq!(value["provider"], "agent2api-wasm-atomcode");

    // The plugin-bound account survives a reload and still authorizes logins.
    let reloaded = accounts(&store, dir.path());
    let fetched = reloaded.get(&created.id, 1_050).unwrap();
    assert_eq!(fetched.channel_id, "");
    let session = begin(&reloaded, DEFAULT_TENANT, &created.id, 1, 1_100);
    let active = complete(
        &reloaded,
        DEFAULT_TENANT,
        &created.id,
        &session.id,
        "credential",
        None,
        1_200,
    )
    .unwrap();
    assert_eq!(active.status, Status::Active);
    assert!(active.dispatch.eligible);
    // Channel-scoped dispatch never matches channel-less accounts.
    let direct = reloaded
        .channel_dispatch_accounts(
            DEFAULT_TENANT,
            "channel-a",
            "agent2api-wasm-atomcode",
            1_300,
        )
        .unwrap();
    assert!(direct.is_empty());

    // Legacy channel bindings keep serializing their channel id.
    let legacy = create(&registry, None, "channel-a", "provider-a", 1_400);
    let legacy_value = serde_json::to_value(&legacy).unwrap();
    assert_eq!(legacy_value["channel_id"], "channel-a");
    assert_eq!(legacy_value["dispatch"]["channel_id"], "channel-a");
}

#[test]
fn plugin_bound_create_uses_installed_evidence_with_empty_source_lock_kv() {
    let dir = tempfile::tempdir().unwrap();
    // Production shape: the offline KV source-lock list is empty because
    // installed plugins come from catalog/upstream discovery.
    let store = FileStore::open(dir.path().to_path_buf()).unwrap();
    let registry = accounts(&store, dir.path());
    let input = |channel: &str| CreateInput {
        tenant_id: None,
        channel_id: channel.to_owned(),
        provider: "agent2api-wasm-atomcode".to_owned(),
        source_lock: lock(),
        pre_enroll_account_id: None,
    };

    // Without installed evidence the legacy paths still require the KV lock.
    refusal(registry.create(input(""), ACTOR.into(), 1_000), is_evidence);
    refusal(
        registry.create_with_mapping_revision(input("channel-a"), None, ACTOR.into(), 1_000),
        is_evidence,
    );

    // Direct plugin binding: API already verified the lock against installed
    // install-record evidence, so the KV membership check is skipped.
    let bound = registry
        .create_plugin_bound(input(""), None, ACTOR.into(), 1_000)
        .unwrap();
    assert_eq!(bound.provider, "agent2api-wasm-atomcode");
    assert_eq!(bound.channel_id, "");
    assert_eq!(bound.source_lock, lock());
    let reloaded = accounts(&store, dir.path());
    let fetched = reloaded.get(&bound.id, 1_050).unwrap();
    assert_eq!(fetched.provider, "agent2api-wasm-atomcode");
    assert_eq!(fetched.channel_id, "");
    assert_eq!(fetched.source_lock, lock());

    // Same (pre_enroll, expected) gating as the legacy create path.
    refusal(
        registry.create_plugin_bound(input(""), Some(1), ACTOR.into(), 1_100),
        is_input,
    );
    let mut with_pre_enroll = input("");
    with_pre_enroll.pre_enroll_account_id = Some(uuid::Uuid::new_v4().to_string());
    refusal(
        registry.create_plugin_bound(with_pre_enroll, None, ACTOR.into(), 1_200),
        is_input,
    );
}

#[test]
fn account_rpm_uses_one_shared_rolling_budget_and_fences_the_actual_identity() {
    let dir = tempfile::tempdir().unwrap();
    let first = open(dir.path());
    let second = FileStore::open(dir.path().to_owned()).unwrap();
    let registry = accounts(&first, dir.path());
    let route = Uuid::new_v4().to_string();
    let a = registry
        .create(
            CreateInput {
                tenant_id: Some("tenant-a".into()),
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(route.clone()),
            },
            ACTOR.into(),
            1_000,
        )
        .unwrap();
    let session = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let material = normalized_material(
        &a.id,
        "provider-a",
        json!({"accessToken":"fixture-only"}),
        json!({}),
    );
    let active = complete(
        &registry,
        "tenant-a",
        &a.id,
        &session.id,
        &material,
        None,
        1_200,
    )
    .unwrap();
    let context = crate::plugin_runtime::transport::RouteAccountContext {
        tenant_id: "tenant-a".into(),
        account_id: a.id.clone(),
        account_generation: active.generation(),
        package_digest: lock().archive_sha256().to_owned(),
        source_lock: Some(source_lock_evidence(&lock())),
    };
    assert!(!rpm::enabled(&first, &route).unwrap());
    assert!(registry
        .rpm_policy(&a.id, Some((active.revision, 0, 1)), ACTOR.into())
        .is_ok());
    assert!(registry
        .rpm_policy(&a.id, Some((active.revision, 0, 2)), ACTOR.into())
        .is_err());
    let mut wrong = context.clone();
    wrong.account_generation += 1;
    assert!(rpm::admit(&first, &route, &wrong).is_err());
    let start = Barrier::new(2);
    let reserve = |db: &FileStore| {
        start.wait();
        rpm::admit(db, &route, &context).is_ok()
    };
    let (l, r) = thread::scope(|s| {
        let l = s.spawn(|| reserve(&first));
        let r = reserve(&second);
        (l.join().unwrap(), r)
    });
    assert_ne!(l, r);
    drop(second);
    let reopened = FileStore::open(dir.path().to_owned()).unwrap();
    assert!(rpm::admit(&reopened, &route, &context).is_err());
    registry
        .rpm_policy(&a.id, Some((active.revision, 1, 0)), ACTOR.into())
        .unwrap();
    assert!(!rpm::enabled(&reopened, &route).unwrap());
}

#[test]
fn remove_deletes_account_tombstones_credential_clears_sessions_and_frees_pre_enrollment() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let pre_enroll = Uuid::new_v4().to_string();
    let a = registry
        .create(
            CreateInput {
                tenant_id: Some("tenant-a".into()),
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(pre_enroll.clone()),
            },
            ACTOR.into(),
            1_000,
        )
        .unwrap();
    registry.reorder(vec![a.id.clone()], 1_050).unwrap();
    let login = begin(&registry, "tenant-a", &a.id, 1, 1_100);
    let active = complete(
        &registry,
        "tenant-a",
        &a.id,
        &login.id,
        "secret-to-delete",
        None,
        1_200,
    )
    .unwrap();
    let pending = registry
        .begin_renewal(
            "tenant-a",
            &a.id,
            BeginInput {
                expected_revision: active.revision,
                actor: ACTOR.into(),
                challenge: challenge("renew before delete"),
                context: "server-login-context-tenant-a".into(),
                ttl_ms: TTL,
            },
            1_300,
        )
        .unwrap();
    refusal(
        registry.remove("tenant-a", &a.id, action(active.revision + 1), 1_400),
        is_conflict,
    );
    let removed = registry
        .remove("tenant-a", &a.id, action(active.revision), 1_500)
        .unwrap();
    assert_eq!(removed.id, a.id);
    assert!(registry.list(1_510).unwrap().is_empty());
    refusal(registry.get(&a.id, 1_510), is_not_found);
    refusal(
        registry.reveal_credential("tenant-a", &a.id, active.generation()),
        is_not_found,
    );
    let cred_key = credential_key("tenant-a", &a.id, active.generation());
    assert_eq!(
        store.get::<Value>(&cred_key).unwrap().unwrap()["tombstone"],
        json!(true)
    );
    refusal(
        complete(
            &registry,
            "tenant-a",
            &a.id,
            &pending.id,
            "late-after-delete",
            None,
            1_520,
        ),
        is_not_found,
    );
    let replacement = registry
        .create(
            CreateInput {
                tenant_id: Some("tenant-a".into()),
                channel_id: "channel-a".into(),
                provider: "provider-a".into(),
                source_lock: lock(),
                pre_enroll_account_id: Some(pre_enroll),
            },
            ACTOR.into(),
            1_550,
        )
        .unwrap();
    let revoked = registry
        .revoke("tenant-a", &replacement.id, action(1), 1_600)
        .unwrap();
    registry
        .remove("tenant-a", &replacement.id, action(revoked.revision), 1_620)
        .unwrap();
    assert!(registry.list(1_630).unwrap().is_empty());
}

#[test]
fn group_snapshot_renames_empty_group_and_rejects_stale_membership() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let rows = registry
        .create_group("empty".into(), ACTOR.into(), 1_000)
        .unwrap();
    let renamed = registry
        .update_group(
            "empty".into(),
            Some("team".into()),
            None,
            Some(GroupRevision::Snapshot(rows[0].revision.clone())),
            ACTOR.into(),
            1_001,
        )
        .unwrap();
    let account = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_002,
    );
    registry
        .set_label(
            "tenant-a",
            &account.id,
            LabelInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                label: None,
                group: Some("team".into()),
            },
            1_003,
        )
        .unwrap();
    refusal(
        registry
            .update_group(
                "team".into(),
                Some("renamed".into()),
                None,
                Some(GroupRevision::Snapshot(renamed[0].revision.clone())),
                ACTOR.into(),
                1_004,
            )
            .map(|_| ()),
        is_conflict,
    );
    let fresh = registry.list_groups().unwrap();
    let rows = registry
        .update_group(
            "team".into(),
            Some("renamed".into()),
            None,
            Some(GroupRevision::Snapshot(fresh[0].revision.clone())),
            ACTOR.into(),
            1_005,
        )
        .unwrap();
    assert_eq!(rows[0].account_count, 1);
    assert_eq!(rows[0].name, "renamed");
}

/// 自定义分组：创建/重名/非法名/重命名同步账号/改序/删除清空账号 group。
///
/// 一条链路测完整套语义，避免"每个动词一个夹具"把同一份 book 造十遍：
/// - 账号上的自由文本 `group`（set_label）会自动登记进分组表；
/// - 分组名全局唯一（重名 = Conflict = 409，非法名 = Input = 400）；
/// - 改名要给 CAS 栅栏，且**同步改写成员账号**的 `group` 并推进其版本；
/// - 改序只动分组表、不碰账号；列表按 order 升序；
/// - 删除分组只清空成员账号的 `group`，**账号本身不删**。
#[test]
fn custom_groups_create_rename_reorder_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());

    // 空表：什么都没有，也不伪造分组。
    assert!(registry.list_groups().unwrap().is_empty());

    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let b = create(
        &registry,
        Some("tenant-a"),
        "channel-b",
        "provider-b",
        1_010,
    );

    // 自由文本分组经 set_label 落下时自动登记进分组表（推荐口径）。
    let grouped = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                label: None,
                group: Some("主力组".into()),
            },
            1_100,
        )
        .unwrap();
    assert_eq!(grouped.group.as_deref(), Some("主力组"));
    let groups = registry.list_groups().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].name, "主力组");
    assert_eq!(groups[0].account_count, 1);
    assert_eq!(groups[0].order, 0);

    // 新建：名字 trim 后落库，order 接在已有最大 order 之后；重名 409、非法名 400。
    let created = registry
        .create_group("  备用组  ".into(), ACTOR.into(), 1_200)
        .unwrap();
    assert_eq!(
        created.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(),
        vec!["主力组", "备用组"]
    );
    assert_eq!(created[1].order, 1);
    assert_eq!(created[1].account_count, 0);
    refusal(
        registry
            .create_group("主力组".into(), ACTOR.into(), 1_201)
            .map(|_| ()),
        is_conflict,
    );
    refusal(
        registry
            .create_group("bad\tname".into(), ACTOR.into(), 1_202)
            .map(|_| ()),
        is_input,
    );
    refusal(
        registry
            .create_group("   ".into(), ACTOR.into(), 1_203)
            .map(|_| ()),
        is_input,
    );

    // 改名：必须带 CAS 栅栏，且栅栏必须命中该组当前成员的版本。
    refusal(
        registry
            .update_group(
                "主力组".into(),
                Some("新主力组".into()),
                None,
                None,
                ACTOR.into(),
                1_300,
            )
            .map(|_| ()),
        is_input,
    );
    refusal(
        registry
            .update_group(
                "主力组".into(),
                Some("新主力组".into()),
                None,
                Some(GroupRevision::Member(999)),
                ACTOR.into(),
                1_301,
            )
            .map(|_| ()),
        is_conflict,
    );
    let renamed = registry
        .update_group(
            "主力组".into(),
            Some("新主力组".into()),
            None,
            Some(GroupRevision::Member(grouped.revision)),
            ACTOR.into(),
            1_302,
        )
        .unwrap();
    assert_eq!(
        renamed.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(),
        vec!["新主力组", "备用组"]
    );
    // 成员账号的 group 被同步改写、版本推进；非成员不受影响。
    let after_rename = registry.get(&a.id, 1_303).unwrap();
    assert_eq!(after_rename.group.as_deref(), Some("新主力组"));
    assert_eq!(after_rename.revision, grouped.revision + 1);
    assert_eq!(registry.get(&b.id, 1_304).unwrap().revision, 1);

    // 改名成一个已存在的组名 = 409。
    refusal(
        registry
            .update_group(
                "备用组".into(),
                Some("新主力组".into()),
                None,
                Some(GroupRevision::Member(after_rename.revision)),
                ACTOR.into(),
                1_305,
            )
            .map(|_| ()),
        is_conflict,
    );

    // 改序：只动分组表，不推进账号版本；列表按 order 升序。
    let reordered = registry
        .update_group("备用组".into(), None, Some(0), None, ACTOR.into(), 1_400)
        .unwrap();
    assert_eq!(
        reordered
            .iter()
            .map(|g| g.name.as_str())
            .collect::<Vec<_>>(),
        vec!["备用组", "新主力组"]
    );
    assert_eq!(
        registry.get(&a.id, 1_401).unwrap().revision,
        after_rename.revision
    );
    // 改序同样要求至少给一样东西。
    refusal(
        registry
            .update_group("备用组".into(), None, None, None, ACTOR.into(), 1_402)
            .map(|_| ()),
        is_input,
    );

    // 删除：分组消失，成员账号的 group 清空，账号仍在（只推进版本）。
    let after_delete = registry
        .delete_group("新主力组".into(), ACTOR.into(), 1_500)
        .unwrap();
    assert_eq!(
        after_delete
            .iter()
            .map(|g| g.name.as_str())
            .collect::<Vec<_>>(),
        vec!["备用组"]
    );
    let cleared = registry.get(&a.id, 1_501).unwrap();
    assert_eq!(cleared.group, None);
    assert_eq!(cleared.revision, after_rename.revision + 1);
    assert_eq!(registry.list(1_502).unwrap().len(), 2);
    refusal(
        registry
            .delete_group("新主力组".into(), ACTOR.into(), 1_503)
            .map(|_| ()),
        is_not_found,
    );
}

/// 空组也能改名：CAS 接受列表返回的整组快照 token（`GroupRevision::Snapshot`），
/// 而不必依赖某个成员账号的版本。改名后组快照 token 随之变化。
#[test]
fn empty_group_rename_uses_group_revision_fence() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let created = registry
        .create_group("空组".into(), ACTOR.into(), 1_000)
        .unwrap();
    let empty = created.iter().find(|g| g.name == "空组").unwrap();
    assert_eq!(empty.revision.len(), 64);
    // 改序也会改变快照哈希；改名栅栏应使用最新快照 token。
    let bumped = registry
        .update_group("空组".into(), None, Some(5), None, ACTOR.into(), 1_010)
        .unwrap();
    let bumped_rev = bumped
        .iter()
        .find(|g| g.name == "空组")
        .unwrap()
        .revision
        .clone();
    assert_ne!(bumped_rev, empty.revision);
    // 过期/错误栅栏 → 409。
    refusal(
        registry
            .update_group(
                "空组".into(),
                Some("改名后".into()),
                None,
                Some(GroupRevision::Snapshot("0".repeat(64))),
                ACTOR.into(),
                1_011,
            )
            .map(|_| ()),
        is_conflict,
    );
    // 组自身快照命中 → 改名成功（组内无成员，无需成员版本）。
    let renamed = registry
        .update_group(
            "空组".into(),
            Some("改名后".into()),
            None,
            Some(GroupRevision::Snapshot(bumped_rev.clone())),
            ACTOR.into(),
            1_012,
        )
        .unwrap();
    let view = renamed.iter().find(|g| g.name == "改名后").unwrap();
    assert_ne!(view.revision, bumped_rev);
    assert_eq!(view.account_count, 0);
}

/// 旧数据兼容：book 里没有 `groups` 键时照样能读（`#[serde(default)]`），
/// 账号上的自由文本分组在下一次写操作时被补登记，且旧账号不会被判坏。
#[test]
fn legacy_book_without_groups_still_loads_and_registers_on_write() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let grouped = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: 1,
                actor: ACTOR.into(),
                label: None,
                group: Some("旧分组".into()),
            },
            1_100,
        )
        .unwrap();
    assert_eq!(registry.list_groups().unwrap().len(), 1);

    // 模拟"这一版之前的 book"：删掉 groups 键再读。
    let mut book: Value = store.get(KEY).unwrap().expect("book 应存在");
    let object = book.as_object_mut().expect("book 应是对象");
    object.remove("groups");
    assert!(object.get("groups").is_none());
    store.put(KEY, &book).unwrap();
    // 缺键 = 空分组表，但账号上的 group 还在，且账号仍然可读（不判 Corrupt）。
    assert!(registry.list_groups().unwrap().is_empty());
    assert_eq!(
        registry.get(&a.id, 1_200).unwrap().group.as_deref(),
        Some("旧分组")
    );
    // 下一次写操作把旧自由文本分组补登记回表。
    let groups = registry
        .create_group("新分组".into(), ACTOR.into(), 1_300)
        .unwrap();
    assert_eq!(
        groups.iter().map(|g| g.name.as_str()).collect::<Vec<_>>(),
        vec!["旧分组", "新分组"]
    );
    assert_eq!(groups[0].account_count, 1);
    let _ = grouped;
}

/// `Book::validate`：分组表本身的坏形态必须判 Corrupt（重名、空名、控制字符），
/// 而**旧数据（groups 为空）必须通过**——兼容旧 book 是这个字段加 default 的全部理由。
#[test]
fn book_validate_rejects_bad_group_table_but_accepts_legacy_empty() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let _ = a;
    registry
        .create_group("组一".into(), ACTOR.into(), 1_100)
        .unwrap();

    let saved: Value = store.get(KEY).unwrap().expect("book 应存在");
    // 旧数据形态：groups 为空表 → validate 通过。
    let mut legacy = saved.clone();
    legacy["groups"] = json!([]);
    let parsed: Book = serde_json::from_value(legacy).unwrap();
    parsed
        .validate()
        .expect("旧数据（groups 为空）必须通过校验");

    // 重名的分组表 → Corrupt。
    let mut duplicated = saved.clone();
    duplicated["groups"] = json!([
        {"name": "组一", "order": 0},
        {"name": "组一", "order": 1},
    ]);
    let parsed: Book = serde_json::from_value(duplicated).unwrap();
    assert!(matches!(
        parsed.validate(),
        Err(error) if error.downcast_ref::<Refusal>().is_some_and(is_corrupt)
    ));

    // 空名 / 控制字符 → Corrupt。
    for bad in [
        json!([{"name": "", "order": 0}]),
        json!([{"name": "组\n二", "order": 0}]),
    ] {
        let mut book = saved.clone();
        book["groups"] = bad;
        let parsed: Book = serde_json::from_value(book).unwrap();
        assert!(matches!(
            parsed.validate(),
            Err(error) if error.downcast_ref::<Refusal>().is_some_and(is_corrupt)
        ));
    }

    // 落盘的那份仍然能正常读。
    assert_eq!(registry.list_groups().unwrap().len(), 1);
}

#[test]
fn initial_display_is_committed_with_pending_account_and_group() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let input = || CreateInput {
        tenant_id: None,
        channel_id: String::new(),
        provider: "agent2api-wasm-atomcode".to_owned(),
        source_lock: lock(),
        pre_enroll_account_id: None,
    };
    let invalid = InitialDisplay {
        label: Some("x".repeat(MAX_LABEL_CHARS + 1)),
        group: Some("should-not-exist".into()),
    };
    refusal(
        registry.create_gated(input(), None, ACTOR.into(), 1_000, true, invalid),
        is_input,
    );
    assert!(registry.list(1_000).unwrap().is_empty());
    let display = InitialDisplay {
        label: Some("  自用  ".into()),
        group: Some("  测试  ".into()),
    };
    let created = registry
        .create_gated(input(), None, ACTOR.into(), 1_001, true, display)
        .unwrap();
    let book = registry.read_book().unwrap();
    let account = book.find_account(&created.id).unwrap();
    assert_eq!(account.label.as_deref(), Some("自用"));
    assert_eq!(account.group.as_deref(), Some("测试"));
    assert_eq!(account.revision, 1);
    assert_eq!(account.status, Status::PendingLogin);
    assert_eq!(book.groups.len(), 1);
    assert_eq!(book.groups[0].name, "测试");
}

#[test]
fn set_config_persists_fields_and_redacts_usage_credential() {
    use crate::plugin_package::provider_accounts::settings::SettingsPatch;

    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let secret_marker = "secret-marker-token-9f3a";

    let patch = SettingsPatch {
        proxy: Some(json!({"source":"custom","protocol":"socks5","host":"127.0.0.1","port":1080})),
        max_concurrent: Some(json!(0)),
        max_rpm: Some(json!(120)),
        rpm_wait_seconds: Some(json!(5)),
        user_agent: Some(json!("CustomAgent/1.0")),
        usage_query: Some(json!({
            "enabled": true,
            "interval": 60,
            "retries": 2,
            "timeoutSeconds": 30,
            "scheduleMode": "fixed"
        })),
        balance_query: Some(json!({"scheme": "zhipu", "token": secret_marker})),
        limiter_groups: Some(json!([{
            "enabled": true,
            "action": "skip",
            "target": "account",
            "conditions": [{"metric": "remaining", "comparison": "lt", "threshold": 1}]
        }])),
        priority: Some(json!(3)),
        allow_route_skip: Some(json!(false)),
        ..SettingsPatch::default()
    };
    let configured = registry
        .apply_account_patch(
            "tenant-a",
            &a.id,
            1,
            ACTOR.into(),
            Some("号A".into()),
            Some("组1".into()),
            patch,
            1_500,
        )
        .unwrap();
    assert_eq!(configured.usage_revision(), 2);

    // Verify camelCase wire names + credential redaction.
    let view_json = serde_json::to_value(&configured).unwrap();
    assert_eq!(view_json["label"], json!("号A"));
    assert_eq!(view_json["group"], json!("组1"));
    assert_eq!(view_json["enabled"], json!(false));
    assert_eq!(view_json["maxConcurrent"], json!(0));
    assert_eq!(view_json["max_concurrent"], json!(0));
    assert_eq!(view_json["maxRpm"], json!(120));
    assert_eq!(view_json["rpmWaitSeconds"], json!(5));
    assert_eq!(view_json["userAgent"], json!("CustomAgent/1.0"));
    assert_eq!(view_json["allowRouteSkip"], json!(false));
    assert_eq!(view_json["proxy"]["source"], json!("custom"));
    assert_eq!(view_json["proxy"]["config"]["host"], json!("127.0.0.1"));
    assert_eq!(view_json["usageQuery"]["interval"], json!(60));
    assert_eq!(view_json["usageQuery"]["retries"], json!(2));
    assert_eq!(view_json["usageQuery"]["timeoutSeconds"], json!(30));
    assert_eq!(view_json["usageQuery"]["scheduleMode"], json!("fixed"));
    assert_eq!(view_json["balanceQuery"]["hasToken"], json!(true));
    assert!(view_json["balanceQuery"].get("token").is_none());
    assert!(!view_json.to_string().contains(secret_marker));
    assert_eq!(view_json["limiterGroups"].as_array().map(Vec::len), Some(1));
    assert_eq!(view_json["priority"], json!(3));

    let reloaded = registry.get(&a.id, 1_600).unwrap();
    assert_eq!(reloaded.usage_revision(), 2);
    assert_eq!(
        serde_json::to_value(&reloaded).unwrap()["proxy"]["source"],
        json!("custom")
    );

    // Audit records field names only, never userAgent or credential values.
    let audit_keys = store.list(AUDIT).unwrap();
    let mut found_configured = false;
    for key in audit_keys {
        let event = store.get::<Value>(&key).unwrap().unwrap();
        let text = event.to_string();
        assert!(
            !text.contains(secret_marker),
            "audit leaked credential: {text}"
        );
        assert!(!text.contains("CustomAgent/1.0"), "audit leaked UA: {text}");
        if event["action"] == json!("settings_updated") {
            found_configured = true;
            assert!(event["fields"]
                .as_array()
                .is_some_and(|fields| fields.iter().any(|name| name == "usageQuery")));
        }
    }
    assert!(found_configured);

    // CAS fence and cross-tenant isolation still hold.
    refusal(
        registry.apply_account_patch(
            "tenant-a",
            &a.id,
            1,
            ACTOR.into(),
            Some("stale".into()),
            None,
            SettingsPatch::default(),
            1_700,
        ),
        is_conflict,
    );
    refusal(
        registry.apply_account_patch(
            "tenant-b",
            &a.id,
            2,
            ACTOR.into(),
            Some("other".into()),
            None,
            SettingsPatch::default(),
            1_700,
        ),
        is_not_found,
    );
    assert_eq!(registry.get(&a.id, 1_700).unwrap().usage_revision(), 2);
}

#[test]
fn set_config_null_clears_fields_and_label_shares_one_revision() {
    use crate::plugin_package::provider_accounts::settings::SettingsPatch;

    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );

    let initial = registry
        .apply_account_patch(
            "tenant-a",
            &a.id,
            1,
            ACTOR.into(),
            Some("  主力  ".into()),
            Some("  分组A  ".into()),
            SettingsPatch {
                max_rpm: Some(json!(50)),
                user_agent: Some(json!("UA")),
                proxy: Some(json!({"source": "direct"})),
                ..SettingsPatch::default()
            },
            1_100,
        )
        .unwrap();
    assert_eq!(initial.usage_revision(), 2);
    assert_eq!(initial.label.as_deref(), Some("主力"));
    assert_eq!(initial.group.as_deref(), Some("分组A"));
    assert!(registry
        .list_groups()
        .unwrap()
        .iter()
        .any(|group| group.name == "分组A" && group.account_count == 1));
    let initial_json = serde_json::to_value(&initial).unwrap();
    assert_eq!(initial_json["proxy"]["source"], json!("direct"));

    // Legacy records without the settings key still deserialize and validate.
    let mut legacy_value = store.get::<Value>(KEY).unwrap().unwrap();
    legacy_value["accounts"][0]
        .as_object_mut()
        .unwrap()
        .remove("settings");
    let legacy_book: Book = serde_json::from_value(legacy_value).unwrap();
    assert!(legacy_book.validate().is_ok());

    // Label + clear-all settings in a single patch bumps revision exactly once.
    let cleared = registry
        .apply_account_patch(
            "tenant-a",
            &a.id,
            initial.usage_revision(),
            ACTOR.into(),
            Some("  新备注  ".into()),
            None,
            SettingsPatch {
                proxy: Some(Value::Null),
                max_concurrent: Some(json!(0)),
                max_rpm: Some(json!(0)),
                rpm_wait_seconds: Some(json!(60)),
                user_agent: Some(json!("")),
                usage_query: Some(Value::Null),
                balance_query: Some(Value::Null),
                limiter_groups: Some(json!([])),
                ..SettingsPatch::default()
            },
            1_200,
        )
        .unwrap();
    assert_eq!(cleared.usage_revision(), 3);
    assert_eq!(cleared.label.as_deref(), Some("新备注"));
    assert_eq!(cleared.group.as_deref(), Some("分组A"));
    let cleared_json = serde_json::to_value(&cleared).unwrap();
    assert!(cleared_json["proxy"].is_null());
    assert_eq!(cleared_json["maxRpm"], json!(0));
    assert_eq!(cleared_json["userAgent"], json!(""));
    assert_eq!(cleared_json["usageQuery"]["interval"], json!(600));
    assert_eq!(cleared_json["usageQuery"]["enabled"], json!(true));

    // Existing set_label shares the same path and preserves config semantics.
    let relabeled = registry
        .set_label(
            "tenant-a",
            &a.id,
            LabelInput {
                expected_revision: 3,
                actor: ACTOR.into(),
                label: None,
                group: Some(String::new()),
            },
            1_300,
        )
        .unwrap();
    assert_eq!(relabeled.usage_revision(), 4);
    assert_eq!(relabeled.label.as_deref(), Some("新备注"));
    assert_eq!(relabeled.group, None);
}

#[test]
fn set_config_rejects_invalid_proxy_limiter_and_ranges() {
    use crate::plugin_package::provider_accounts::settings::{SettingsError, SettingsPatch};

    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let base = registry.get(&a.id, 1_050).unwrap();
    let settings = base.usage_query_settings();
    let _ = settings;

    // Unsupported proxy source is rejected as unprocessable.
    let clash = SettingsPatch {
        proxy: Some(json!({"source": "clash", "listenerUid": "abc"})),
        ..SettingsPatch::default()
    };
    let err = registry
        .prepare_settings_patch(&base.settings, &clash)
        .unwrap_err();
    assert!(err.downcast_ref::<SettingsError>().unwrap().unprocessable);
    // Unknown proxy pool item is rejected.
    let missing_pool = SettingsPatch {
        proxy: Some(json!({"source": "pool", "proxyId": "missing-item-xyz-999"})),
        ..SettingsPatch::default()
    };
    assert!(registry
        .prepare_settings_patch(&base.settings, &missing_pool)
        .is_err());
    let settings_range_err =
        |res: anyhow::Result<crate::plugin_package::provider_accounts::AccountView>| {
            let err = res.expect_err("expected settings range rejection");
            assert!(
                err.downcast_ref::<SettingsError>().is_some(),
                "unexpected error kind: {err}"
            );
        };
    // Out-of-range concurrency / query interval / UA / limiter groups.
    settings_range_err(registry.apply_account_patch(
        "tenant-a",
        &a.id,
        1,
        ACTOR.into(),
        None,
        None,
        SettingsPatch {
            max_concurrent: Some(json!(1000)),
            ..SettingsPatch::default()
        },
        1_100,
    ));
    settings_range_err(registry.apply_account_patch(
        "tenant-a",
        &a.id,
        1,
        ACTOR.into(),
        None,
        None,
        SettingsPatch {
            usage_query: Some(json!({"enabled": true, "interval": 15})),
            ..SettingsPatch::default()
        },
        1_100,
    ));
    settings_range_err(registry.apply_account_patch(
        "tenant-a",
        &a.id,
        1,
        ACTOR.into(),
        None,
        None,
        SettingsPatch {
            user_agent: Some(json!("x".repeat(513))),
            ..SettingsPatch::default()
        },
        1_100,
    ));
    let too_many_groups: Vec<Value> = (0..33)
        .map(|_| json!({"enabled": true, "action": "skip", "target": "account"}))
        .collect();
    settings_range_err(registry.apply_account_patch(
        "tenant-a",
        &a.id,
        1,
        ACTOR.into(),
        None,
        None,
        SettingsPatch {
            limiter_groups: Some(json!(too_many_groups)),
            ..SettingsPatch::default()
        },
        1_100,
    ));
    let unchanged = registry.get(&a.id, 1_200).unwrap();
    assert_eq!(unchanged.usage_revision(), 1);
    assert_eq!(
        serde_json::to_value(&unchanged).unwrap()["maxConcurrent"],
        json!(0)
    );
}

#[test]
fn normalize_login_locale_maps_aliases_and_rejects_invalid_values() {
    assert_eq!(normalize_login_locale(None).unwrap(), None);
    assert_eq!(
        normalize_login_locale(Some("   ".to_owned())).unwrap(),
        None
    );
    assert_eq!(
        normalize_login_locale(Some("zh".to_owned())).unwrap(),
        Some("zh-CN".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("zh_CN".to_owned())).unwrap(),
        Some("zh-CN".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("zh-Hans".to_owned())).unwrap(),
        Some("zh-CN".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("zh-TW".to_owned())).unwrap(),
        Some("zh-Hant".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("zh-HK".to_owned())).unwrap(),
        Some("zh-Hant".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("en-US".to_owned())).unwrap(),
        Some("en".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("en_gb".to_owned())).unwrap(),
        Some("en".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("ja-JP".to_owned())).unwrap(),
        Some("ja".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("ko_KR".to_owned())).unwrap(),
        Some("ko".to_owned())
    );
    assert_eq!(
        normalize_login_locale(Some("pt-br".to_owned())).unwrap(),
        Some("pt-BR".to_owned())
    );
    assert!(matches!(
        normalize_login_locale(Some("../bad".to_owned())),
        Err(Refusal::Input)
    ));
    assert!(matches!(
        normalize_login_locale(Some("xx".to_owned())),
        Err(Refusal::Input)
    ));
    assert!(matches!(
        normalize_login_locale(Some("zh\nCN".to_owned())),
        Err(Refusal::Input)
    ));
}

struct DiagnosticRenewDriver {
    code: String,
    diagnostic: Value,
}

#[async_trait::async_trait]
impl ProviderLoginDriver for DiagnosticRenewDriver {
    async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()))
    }

    async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()))
    }

    async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
        Err(DriverError::new(self.code.clone()).with_diagnostic(self.diagnostic.clone()))
    }
}

#[tokio::test]
async fn needs_relogin_persists_projects_and_skips_dispatch_and_stale_generations() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "fixture-login-token-v1".into(),
    });
    let active = match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            login_driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    };
    assert!(!active.needs_relogin());
    assert!(active.dispatch_eligible());

    // 旧 KV（无 needs_relogin 字段）兼容读取
    let raw = store.get::<Value>(KEY).unwrap().unwrap();
    let legacy_view = serde_json::to_value(&active).unwrap();
    assert_eq!(legacy_view["needsRelogin"], json!(false));
    assert_eq!(legacy_view["needs_relogin"], json!(false));
    assert_eq!(raw["schema"], json!(1));

    let marked = registry
        .set_needs_relogin(
            "tenant-a",
            &a.id,
            active.generation(),
            Some("令牌失效"),
            3_000,
        )
        .unwrap();
    assert!(marked.needs_relogin());
    assert!(!marked.dispatch_eligible());
    assert_eq!(marked.usage_revision(), active.usage_revision() + 1);
    assert_eq!(marked.generation(), active.generation());
    let json_view = serde_json::to_value(&marked).unwrap();
    assert_eq!(json_view["needsRelogin"], json!(true));
    assert_eq!(json_view["needsReloginReason"], json!("令牌失效"));
    assert_eq!(json_view["dispatch"]["eligible"], json!(false));
    assert_eq!(json_view["dispatch"]["reason"], json!("needs_relogin"));

    // 选路 / 用量调度同源的 dispatch_eligible / bound_dispatch / dispatch_proof 均跳过
    assert!(
        !registry
            .bound_dispatch("tenant-a", &a.id, marked.generation(), 3_100)
            .unwrap()
            .eligible
    );
    let channels = registry
        .channel_dispatch_accounts("tenant-a", "channel-a", "provider-a", 3_100)
        .unwrap();
    assert_eq!(channels.len(), 1);
    assert!(!channels[0].eligible);
    assert_eq!(channels[0].reason, "needs_relogin");
    let (proof, _) = registry
        .dispatch_proof("tenant-a", &a.id, marked.generation(), 3_100)
        .unwrap();
    assert!(!proof.eligible);

    // 幂等：相同原因重复设置不推进 revision
    let marked_again = registry
        .set_needs_relogin(
            "tenant-a",
            &a.id,
            marked.generation(),
            Some("令牌失效"),
            3_200,
        )
        .unwrap();
    assert_eq!(marked_again.usage_revision(), marked.usage_revision());

    // 清除后恢复 dispatch_eligible
    let cleared = registry
        .set_needs_relogin("tenant-a", &a.id, marked.generation(), None, 3_300)
        .unwrap();
    assert!(!cleared.needs_relogin());
    assert!(cleared.dispatch_eligible());

    // 旧 generation 回写被拒绝（用户已重新登录推进 generation）
    let re_marked = registry
        .set_needs_relogin("tenant-a", &a.id, cleared.generation(), Some("old"), 3_400)
        .unwrap();
    assert!(re_marked.needs_relogin());
    let _ = re_marked;
    let (tenant, gen_now) = {
        let current = registry.get(&a.id, 3_500).unwrap();
        (current.tenant_id().to_string(), current.generation())
    };
    let new_login: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "fixture-relogin-token-v2".into(),
    });
    let relogged = match registry
        .start_login_flow(
            &tenant,
            &a.id,
            action(registry.get(&a.id, 3_500).unwrap().usage_revision()),
            new_login,
            flow_options(3_600, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    };
    assert!(relogged.generation() > gen_now);
    assert!(
        !relogged.needs_relogin(),
        "成功重新登录必须清除 needs_relogin"
    );
    assert!(registry
        .set_needs_relogin("tenant-a", &a.id, gen_now, Some("stale"), 3_700)
        .is_err());
    assert!(!registry.get(&a.id, 3_800).unwrap().needs_relogin());
}

#[tokio::test]
async fn renew_flow_persists_relogin_semantics_declared_rules_and_12153_threshold() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path());
    let registry = accounts(&store, dir.path());
    let a = create(
        &registry,
        Some("tenant-a"),
        "channel-a",
        "provider-a",
        1_000,
    );
    let login_driver: Arc<dyn ProviderLoginDriver> = Arc::new(ImmediateDriver {
        credential: "fixture-login-token-main".into(),
    });
    let active = match registry
        .start_login_flow(
            "tenant-a",
            &a.id,
            action(1),
            login_driver,
            flow_options(2_000, 1_000),
        )
        .await
        .unwrap()
    {
        LoginFlowResult::Authorized(view) => view,
        LoginFlowResult::Challenge(_) => panic!("expected direct authorization"),
    };

    // 1. 原始插件码 refresh_token_expired 即便被安全收敛为 login_failed，也按 relogin 语义落库
    let raw_code_err = registry
        .renew_flow(
            "tenant-a",
            &a.id,
            action(active.usage_revision()),
            Arc::new(FailingDriver {
                code: "refresh_token_expired".into(),
            }),
            flow_options(2_100, 1_000),
        )
        .await;
    assert!(matches!(
        raw_code_err,
        Err(FlowError::DriverFailed {
            code: "login_failed"
        })
    ));
    let after_raw = registry.get(&a.id, 2_150).unwrap();
    assert!(
        after_raw.needs_relogin(),
        "refresh_token_expired 须持久化 needs_relogin"
    );
    assert!(!after_raw.dispatch_eligible());

    // 手动成功续期清除标记并推进 generation
    let recovered = registry
        .renew_flow(
            "tenant-a",
            &a.id,
            action(after_raw.usage_revision()),
            Arc::new(ImmediateDriver {
                credential: "fixture-recovered-token-v3".into(),
            }),
            flow_options(2_200, 1_000),
        )
        .await
        .unwrap();
    assert!(!recovered.needs_relogin());
    assert!(recovered.dispatch_eligible());

    // 2. 插件 provider.info.error_semantics 申报码消费 → 回写 needs_relogin
    let count = registry
        .record_provider_info_error_semantics(&json!({
            "id": "provider-a",
            "error_semantics": [
                {"semantic": "relogin_required", "codes": ["vendor_session_dead"]}
            ]
        }))
        .unwrap();
    assert_eq!(count, 1);
    let missing_field = registry.record_provider_info_error_semantics(&json!({"id": "provider-a"}));
    assert!(
        missing_field.is_err(),
        "缺少 error_semantics 字段不得静默清空已有规则"
    );
    let declared = registry.declared_error_semantics("provider-a", "");
    assert_eq!(
        error_semantics::semantic_for_code(Some(&declared), "vendor_session_dead"),
        Some(error_semantics::AccountErrorSemantic::ReloginRequired)
    );
    let declared_fail = registry
        .renew_flow(
            "tenant-a",
            &a.id,
            action(recovered.usage_revision()),
            Arc::new(FailingDriver {
                code: "vendor_session_dead".into(),
            }),
            flow_options(2_300, 1_000),
        )
        .await;
    assert!(matches!(declared_fail, Err(FlowError::DriverFailed { .. })));
    assert!(registry.get(&a.id, 2_350).unwrap().needs_relogin());

    // 3. 偶发 12153 超时：前两次累计不判死，第三次达阈值才标 needs_relogin
    let reset = registry
        .set_needs_relogin("tenant-a", &a.id, recovered.generation(), None, 2_400)
        .unwrap();
    assert!(!reset.needs_relogin());
    let driver: Arc<dyn ProviderLoginDriver> = Arc::new(DiagnosticRenewDriver {
        code: "workbuddy_upstream".into(),
        diagnostic: json!({
            "status": 401,
            "upstream_code": 12153,
            "message": "12153: refresh token failed: timeout"
        }),
    });
    for attempt in 1..=3 {
        let current = registry.get(&a.id, 2_400 + attempt).unwrap();
        assert!(!current.needs_relogin(), "attempt {attempt} 前不应已判死");
        let err = registry
            .renew_flow(
                "tenant-a",
                &a.id,
                action(current.usage_revision()),
                driver.clone(),
                flow_options(2_500 + attempt, 1_000),
            )
            .await;
        assert!(matches!(err, Err(FlowError::DriverFailed { .. })));
        let after = registry.get(&a.id, 2_600 + attempt).unwrap();
        if attempt < 3 {
            assert!(
                !after.needs_relogin(),
                "attempt {attempt} 偶发 12153 不得误标 needs_relogin"
            );
            assert!(after.dispatch_eligible());
        } else {
            assert!(
                after.needs_relogin(),
                "连续 3 次 12153 达阈值须标 needs_relogin"
            );
            assert!(!after.dispatch_eligible());
        }
    }
}
