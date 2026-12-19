//! Runtime-backed model catalog reads for pre-enrollment-mapped provider
//! accounts.
//!
//! The sync resolves the pre-enrollment UUID to its mapped provider account
//! in the local sealed store, requires the exact source-lock plugin
//! id/version, an active eligible account with a credential, and acquires a
//! pinned lease whose family/version/archive digest match. Returns model IDs
//! and a server-side commit fence, never credential material.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::login_runtime::binding_source_lock;
use super::provider_accounts::{CatalogCredentialFence, ProviderAccounts, Status};
use super::source_match::source_locks::Lock;
use crate::plugin_runtime::auth::{
    parse_declared_model_ids, parse_models_list, METHOD_MODELS_LIST, METHOD_MODELS_REFRESH,
};
use crate::plugin_runtime::{
    failure_code, global_registry, invoke_provider_auth, ProviderAuthBinding, ProviderAuthCall,
    RuntimeFailure,
};
use crate::storage::FileStore;

const MAX_MODELS: usize = 32;
const MAX_MODEL_ID_BYTES: usize = 128;
const MAX_MODEL_BYTES: usize = 2048;
const MODELS_TIMEOUT: Duration = Duration::from_secs(30);

/// Same validation rules as `account_registry::valid_models`.
fn valid_models(ids: &[String]) -> bool {
    if ids.len() > MAX_MODELS {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    let mut bytes = 0usize;
    ids.iter().all(|id| {
        bytes += id.len();
        (1..=MAX_MODEL_ID_BYTES).contains(&id.len())
            && bytes <= MAX_MODEL_BYTES
            && id.trim() == id
            && !id.chars().any(char::is_control)
            && seen.insert(id.as_str())
    })
}

fn map_runtime_failure(failure: &RuntimeFailure) -> &'static str {
    match failure.code.as_str() {
        failure_code::CANCELLED | failure_code::TIMEOUT | "timed_out" => "timeout",
        failure_code::NOT_READY | "runner_unavailable" => "runner_unavailable",
        failure_code::FORBIDDEN | failure_code::INVALID_REQUEST => "forbidden",
        failure_code::PROTOCOL => "protocol",
        _ => "worker_failed",
    }
}

#[derive(Clone, Copy)]
pub(crate) enum CatalogRead {
    LegacySync,
    Inspect,
    Refresh,
}

#[derive(Debug)]
pub(crate) struct RuntimeCatalogModels {
    model_ids: Vec<String>,
    credential_fence: Option<CatalogCredentialFence>,
}

impl RuntimeCatalogModels {
    pub(crate) fn into_model_ids(self) -> Vec<String> {
        self.model_ids
    }

    pub(crate) fn into_fenced_models(self) -> Option<(Vec<String>, CatalogCredentialFence)> {
        self.credential_fence.map(|fence| (self.model_ids, fence))
    }
}

/// Inspect (`models.list`) and refresh (`models.refresh`) never fall back
/// to one another. AIGX v1 legacy sync alone selects the old remote-list
/// dialect explicitly. Static model arrays can only be shown for inspection.
///
/// Error codes are fixed and non-leaking: `account_unavailable`,
/// `runner_unavailable`, `forbidden`, `protocol`, `timeout`, `worker_failed`
/// or `invalid_models`.
pub(crate) async fn read_models_for_pre_enrollment(
    store: Arc<FileStore>,
    data_dir: PathBuf,
    pre_enroll_account_id: String,
    expected_lock: &Lock,
    now_ms: u64,
    mode: CatalogRead,
) -> Result<RuntimeCatalogModels, &'static str> {
    const ACCOUNT_UNAVAILABLE: &str = "account_unavailable";
    const RUNNER_UNAVAILABLE: &str = "runner_unavailable";
    const FORBIDDEN: &str = "forbidden";

    let accounts = ProviderAccounts::new(&store, data_dir).map_err(|_| ACCOUNT_UNAVAILABLE)?;
    let view = accounts
        .find_by_pre_enrollment(&pre_enroll_account_id, now_ms)
        .map_err(|_| ACCOUNT_UNAVAILABLE)?;
    let lock = view.source_lock();
    if view.status() != Status::Active
        || !view.credential_present()
        || !view.dispatch_eligible()
        || lock != expected_lock
    {
        return Err(ACCOUNT_UNAVAILABLE);
    }

    let credential_fence = match mode {
        CatalogRead::Inspect => None,
        CatalogRead::LegacySync | CatalogRead::Refresh => {
            Some(view.catalog_credential_fence().ok_or(ACCOUNT_UNAVAILABLE)?)
        }
    };
    let lease = global_registry()
        .acquire(lock.id())
        .map_err(|_| RUNNER_UNAVAILABLE)?;
    if !lease.family().is_wasm_provider() {
        return Err(RUNNER_UNAVAILABLE);
    }
    if lease.version() != lock.version() {
        return Err(FORBIDDEN);
    }
    let digest_matches = lease
        .package_digest()
        .is_some_and(|digest| digest.eq_ignore_ascii_case(lock.archive_sha256()));
    if !digest_matches {
        return Err(FORBIDDEN);
    }

    let provider_account_id = view.id().to_owned();
    let binding = ProviderAuthBinding {
        tenant_id: view.tenant_id().to_owned(),
        account_id: provider_account_id.clone(),
        account_generation: view.generation(),
        plugin_id: lock.id().to_owned(),
        plugin_version: lock.version().to_owned(),
        package_sha256: Some(lock.archive_sha256().to_owned()),
        source_lock: binding_source_lock(lock),
    };
    let mut params = json!({
        "provider": view.provider(),
        "account": provider_account_id.as_str(),
    });
    let method = match mode {
        CatalogRead::LegacySync | CatalogRead::Inspect => METHOD_MODELS_LIST,
        CatalogRead::Refresh => {
            params["force"] = json!(true);
            METHOD_MODELS_REFRESH
        }
    };
    let started = std::time::Instant::now();
    let call = ProviderAuthCall::new(binding, method, params, MODELS_TIMEOUT);
    let outcome = invoke_provider_auth(&lease, call)
        .await
        .map_err(|failure| map_runtime_failure(&failure))?;
    let ids = match mode {
        CatalogRead::Inspect => parse_declared_model_ids(&outcome.result),
        CatalogRead::LegacySync => parse_models_list(&outcome.result),
        CatalogRead::Refresh => {
            let receipt = &outcome.result;
            match receipt.get("refreshed").and_then(Value::as_bool) {
                Some(true) => {}
                Some(false) => return Err("not_refreshed"),
                None => return Err("protocol"),
            }
            let ids = parse_models_list(&outcome.result)
                .map_err(|failure| map_runtime_failure(&failure))?;
            let count = receipt.get("count").and_then(Value::as_u64);
            if count != Some(ids.len() as u64) {
                return Err("protocol");
            }
            Ok(ids)
        }
    }
    .map_err(|failure| map_runtime_failure(&failure))?;
    if !valid_models(&ids) {
        return Err("invalid_models");
    }
    // Recheck after the await: a credential may have been disabled, renewed
    // or expired while the plugin was returning a syntactically valid list.
    let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let current = accounts
        .find_by_pre_enrollment(&pre_enroll_account_id, now_ms.saturating_add(elapsed))
        .map_err(|_| ACCOUNT_UNAVAILABLE)?;
    if current.id() != view.id()
        || current.generation() != view.generation()
        || !current.dispatch_eligible()
        || current.source_lock() != expected_lock
    {
        return Err(ACCOUNT_UNAVAILABLE);
    }
    Ok(RuntimeCatalogModels {
        model_ids: ids,
        credential_fence,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::Duration;

    use async_trait::async_trait;
    use uuid::Uuid;

    use crate::plugin_package::provider_accounts::{
        source_lock_evidence, ActionInput, CasUpdateInput, CasUpdateOutcome, CreateInput,
        CredentialMaterial, DriverError, DriverStep, FlowOptions, LoginDriverStart,
        LoginDriverStep, ProviderAccounts, ProviderLoginDriver, RenewalDriverRequest,
    };
    use crate::plugin_runtime::{
        EventSender, InvocationContext, InvocationRequest, PluginFamily, PluginRunner,
    };

    fn digest() -> String {
        "a".repeat(64)
    }

    fn model_ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    fn models_json(ids: &[String]) -> Value {
        json!({
            "refreshed": true,
            "count": ids.len(),
            "models": ids
                .iter()
                .map(|id| json!({"id": id.as_str()}))
                .collect::<Vec<_>>(),
            "meta": {"remote": true, "refreshed_at": 1_700_000_000_i64}
        })
    }

    #[derive(Clone)]
    struct SeenCall {
        method: String,
        params: Value,
        context: Option<InvocationContext>,
    }

    struct ModelsTestRunner {
        family: PluginFamily,
        digest: Option<String>,
        result: Mutex<Result<Value, RuntimeFailure>>,
        seen: Mutex<Vec<SeenCall>>,
        before_return: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl ModelsTestRunner {
        fn new(result: Result<Value, RuntimeFailure>) -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                digest: Some(digest()),
                result: Mutex::new(result),
                seen: Mutex::new(Vec::new()),
                before_return: None,
            }
        }

        fn with_digest(mut self, digest: Option<String>) -> Self {
            self.digest = digest;
            self
        }

        fn with_family(mut self, family: PluginFamily) -> Self {
            self.family = family;
            self
        }

        fn set_result(&self, result: Result<Value, RuntimeFailure>) {
            *self.result.lock().unwrap() = result;
        }

        fn seen(&self) -> Vec<SeenCall> {
            self.seen.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl PluginRunner for ModelsTestRunner {
        fn family(&self) -> PluginFamily {
            self.family
        }

        fn package_digest(&self) -> Option<String> {
            self.digest.clone()
        }

        async fn invoke(
            &self,
            request: InvocationRequest,
            _events: Option<EventSender>,
        ) -> Result<Value, RuntimeFailure> {
            self.seen.lock().unwrap().push(SeenCall {
                method: request.method.clone(),
                params: request.params.clone(),
                context: request.context.clone(),
            });
            if let Some(hook) = &self.before_return {
                hook();
            }
            self.result.lock().unwrap().clone()
        }
    }

    struct ActivateDriver {
        material: String,
        expires_at_ms: Option<u64>,
    }

    #[async_trait]
    impl ProviderLoginDriver for ActivateDriver {
        async fn start_login(&self, _request: LoginDriverStart) -> Result<DriverStep, DriverError> {
            Ok(DriverStep::Authorized {
                credential: CredentialMaterial::new(self.material.clone()),
                expires_at_ms: self.expires_at_ms,
            })
        }

        async fn step_login(&self, _request: LoginDriverStep) -> Result<DriverStep, DriverError> {
            Err(DriverError::new("unsupported"))
        }

        async fn renew(&self, _request: RenewalDriverRequest) -> Result<DriverStep, DriverError> {
            Err(DriverError::new("unsupported"))
        }
    }

    #[allow(dead_code)]
    struct Fixture {
        _dir: tempfile::TempDir,
        store: Arc<FileStore>,
        data_dir: PathBuf,
        plugin_id: String,
        plugin_version: String,
        pre_enroll_id: String,
        account_id: String,
        lock: Lock,
    }

    async fn setup(active: bool, expires_at_ms: Option<u64>) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(FileStore::open(dir.path().to_path_buf()).unwrap());
        let plugin_id = format!("catalog-plugin-{}", Uuid::new_v4());
        let plugin_version = "1.2.3".to_owned();
        let archive_digest = digest();
        let lock_json = json!({
            "id": plugin_id.as_str(),
            "version": plugin_version.as_str(),
            "target": "wasm32-unknown-unknown",
            "catalog_sha256": "c".repeat(64),
            "archive_sha256": archive_digest.as_str(),
            "archive_bytes": 4096,
        });
        store
            .put(
                "plugin_source_locks:v1",
                &json!({"schema": 1, "entries": [lock_json.clone()]}),
            )
            .unwrap();
        let lock: Lock = serde_json::from_value(lock_json).unwrap();
        let pre_enroll_id = crate::plugin_package::account_registry::Registry::new(&store)
            .unwrap()
            .create(lock.clone(), "fixture-admin".to_owned())
            .unwrap()
            .id;
        let data_dir = dir.path().to_path_buf();
        let account_id = {
            let accounts = ProviderAccounts::new(&store, data_dir.clone()).unwrap();
            let created = accounts
                .create(
                    CreateInput {
                        tenant_id: Some("tenant-a".to_owned()),
                        channel_id: "channel-a".to_owned(),
                        provider: "provider-a".to_owned(),
                        source_lock: lock.clone(),
                        pre_enroll_account_id: Some(pre_enroll_id.clone()),
                    },
                    "fixture-admin".to_owned(),
                    1_000,
                )
                .unwrap();
            let id = serde_json::to_value(&created).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();
            if active {
                let material = serde_json::to_string(&json!({
                    "id": id.as_str(),
                    "provider": "provider-a",
                    "identity": "identity-a",
                    "secret": {"accessToken": "catalog-secret-marker"},
                    "public": {}
                }))
                .unwrap();
                let driver: Arc<dyn ProviderLoginDriver> = Arc::new(ActivateDriver {
                    material,
                    expires_at_ms,
                });
                accounts
                    .start_login_flow(
                        "tenant-a",
                        &id,
                        ActionInput {
                            expected_revision: 1,
                            actor: "fixture-admin".to_owned(),
                        },
                        driver,
                        FlowOptions {
                            now_ms: 1_100,
                            timeout: Duration::from_secs(1),
                        },
                    )
                    .await
                    .unwrap();
            }
            id
        };
        Fixture {
            _dir: dir,
            store,
            data_dir,
            plugin_id,
            plugin_version,
            pre_enroll_id,
            account_id,
            lock,
        }
    }

    async fn sync(fixture: &Fixture, now_ms: u64) -> Result<Vec<String>, &'static str> {
        read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            &fixture.lock,
            now_ms,
            CatalogRead::Refresh,
        )
        .await
        .map(RuntimeCatalogModels::into_model_ids)
    }

    fn install(fixture: &Fixture, runner: Arc<ModelsTestRunner>) {
        global_registry()
            .install_and_activate(&fixture.plugin_id, &fixture.plugin_version, 1, runner)
            .unwrap();
    }

    fn cleanup(fixture: &Fixture) {
        let _ = global_registry().remove(&fixture.plugin_id);
    }

    #[tokio::test]
    async fn catalog_refresh_binds_pre_enrollment_account_and_returns_ids() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "model-a", "model-b",
        ])))));
        install(&fixture, runner.clone());
        let expected_evidence = source_lock_evidence(&fixture.lock);

        let result = sync(&fixture, 2_000).await;
        assert_eq!(result, Ok(vec!["model-a".to_owned(), "model-b".to_owned()]));

        let seen = runner.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].method, METHOD_MODELS_REFRESH);
        assert_eq!(
            seen[0].params,
            json!({"provider": "provider-a", "account": fixture.account_id.as_str(), "force": true})
        );
        let context = seen[0].context.as_ref().unwrap();
        assert_eq!(context.tenant_id, "tenant-a");
        assert_eq!(context.account_id, fixture.account_id);
        assert_eq!(context.account_generation, 2);
        assert_eq!(
            context.source_lock.as_deref(),
            Some(expected_evidence.as_str())
        );
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn static_model_array_is_inspectable_but_never_marks_a_remote_refresh_fresh() {
        use crate::plugin_package::account_registry::{Refusal, Registry};

        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(json!([{"id": "listed-only"}]))));
        install(&fixture, runner.clone());
        let inspected = read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            &fixture.lock,
            2_000,
            CatalogRead::Inspect,
        )
        .await
        .unwrap();
        assert_eq!(inspected.model_ids, model_ids(&["listed-only"]));
        let registry = Registry::new(&fixture.store).unwrap();
        let original = registry.catalog(&fixture.pre_enroll_id).unwrap();
        let before = serde_json::to_value(original).unwrap();
        let input = serde_json::from_value(json!({
            "expected_account_revision": 1,
            "expected_catalog_revision": 0,
        }))
        .unwrap();
        let target = registry
            .catalog_sync_target(&fixture.pre_enroll_id, &input)
            .unwrap();
        let error = registry
            .sync_runtime_catalog(
                fixture.pre_enroll_id.clone(),
                input,
                target,
                Ok(inspected),
                "fixture-admin".to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::Conflict)
        ));
        assert_eq!(
            serde_json::to_value(registry.catalog(&fixture.pre_enroll_id).unwrap()).unwrap(),
            before
        );
        assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));
        runner.set_result(Err(RuntimeFailure::new("forbidden", "denied", false)));
        assert_eq!(sync(&fixture, 2_000).await, Err("forbidden"));
        let seen = runner.seen();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[0].method, METHOD_MODELS_LIST);
        assert_eq!(seen[1].method, METHOD_MODELS_REFRESH);
        assert_eq!(seen[2].method, METHOD_MODELS_REFRESH);
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn refresh_requires_same_response_receipt_but_legacy_remote_list_still_works() {
        let fixture = setup(true, None).await;
        let remote = json!({
            "models": [{"id": "legacy"}],
            "meta": {"remote": true, "refreshed_at": 23}
        });
        let runner = Arc::new(ModelsTestRunner::new(Ok(remote.clone())));
        install(&fixture, runner.clone());
        assert_eq!(
            read_models_for_pre_enrollment(
                fixture.store.clone(),
                fixture.data_dir.clone(),
                fixture.pre_enroll_id.clone(),
                &fixture.lock,
                2_000,
                CatalogRead::LegacySync,
            )
            .await
            .map(RuntimeCatalogModels::into_model_ids),
            Ok(model_ids(&["legacy"]))
        );
        assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));
        for (receipt, expected) in [
            (json!({"refreshed": true}), "protocol"),
            (json!({"refreshed": true, "count": 9}), "protocol"),
            (json!({"refreshed": false, "count": 1}), "not_refreshed"),
        ] {
            let mut result = remote.clone();
            for (field, value) in receipt.as_object().unwrap() {
                result[field.as_str()] = value.clone();
            }
            runner.set_result(Ok(result));
            assert_eq!(sync(&fixture, 2_000).await, Err(expected));
        }
        let seen = runner.seen();
        assert_eq!(seen.len(), 5);
        assert_eq!(seen[0].method, METHOD_MODELS_LIST);
        assert!(seen[0].params.get("force").is_none());
        for call in &seen[1..] {
            assert_eq!(call.method, METHOD_MODELS_REFRESH);
        }
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn late_models_after_provider_account_disable_are_not_returned() {
        let fixture = setup(true, None).await;
        let store = fixture.store.clone();
        let dir = fixture.data_dir.clone();
        let account_id = fixture.account_id.clone();
        let mut runner = ModelsTestRunner::new(Ok(models_json(&model_ids(&["late"]))));
        runner.before_return = Some(Box::new(move || {
            ProviderAccounts::new(&store, dir.clone())
                .unwrap()
                .disable(
                    "tenant-a",
                    &account_id,
                    ActionInput {
                        expected_revision: 2,
                        actor: "fixture-admin".to_owned(),
                    },
                    2_001,
                )
                .unwrap();
        }));
        let runner = Arc::new(runner);
        install(&fixture, runner.clone());
        assert_eq!(sync(&fixture, 2_000).await, Err("account_unavailable"));
        assert_eq!(runner.seen().len(), 1);
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn late_models_after_credential_rotation_are_rejected_until_explicit_refresh() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let fixture = setup(true, None).await;
        let store = fixture.store.clone();
        let dir = fixture.data_dir.clone();
        let account_id = fixture.account_id.clone();
        let rotated = AtomicBool::new(false);
        let mut runner = ModelsTestRunner::new(Ok(models_json(&model_ids(&["old-generation"]))));
        runner.before_return = Some(Box::new(move || {
            if rotated.swap(true, Ordering::Relaxed) {
                return;
            }
            let accounts = ProviderAccounts::new(&store, dir.clone()).unwrap();
            assert!(matches!(
                accounts
                    .update_credential_cas(
                        "tenant-a",
                        &account_id,
                        CasUpdateInput {
                            expected_generation: 2,
                            expect_secret: json!({"accessToken": "catalog-secret-marker"}),
                            secret: json!({"accessToken": "rotated-fixture-marker"}),
                            public: json!({}),
                        },
                        2_001,
                    )
                    .unwrap(),
                CasUpdateOutcome::Updated(_)
            ));
        }));
        let runner = Arc::new(runner);
        install(&fixture, runner.clone());

        // A valid same-call receipt is still stale if credentials rotated
        // while it was in flight. No implicit extra plugin call is allowed.
        assert_eq!(sync(&fixture, 2_000).await, Err("account_unavailable"));
        assert_eq!(runner.seen().len(), 1);
        let current = ProviderAccounts::new(&fixture.store, fixture.data_dir.clone())
            .unwrap()
            .find_by_pre_enrollment(&fixture.pre_enroll_id, 2_002)
            .unwrap();
        assert_eq!(current.id(), fixture.account_id.as_str());
        assert_eq!(current.status(), Status::Active);
        assert_eq!(current.generation(), 3);
        assert_eq!(current.source_lock(), &fixture.lock);

        runner.set_result(Ok(models_json(&model_ids(&["new-generation"]))));
        assert_eq!(
            sync(&fixture, 2_002).await,
            Ok(model_ids(&["new-generation"]))
        );
        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        for (call, generation) in seen.iter().zip([2, 3]) {
            assert_eq!(call.method, METHOD_MODELS_REFRESH);
            assert_eq!(
                call.params,
                json!({"provider": "provider-a", "account": fixture.account_id.as_str(), "force": true})
            );
            let context = call.context.as_ref().unwrap();
            assert_eq!(context.account_generation, generation);
            assert_eq!(context.account_id, fixture.account_id);
            assert_eq!(context.tenant_id, "tenant-a");
        }
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_maps_runtime_failures_without_leaking() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "model-a",
        ])))));
        install(&fixture, runner.clone());

        for (runtime_code, expected) in [
            ("cancelled", "timeout"),
            ("timeout", "timeout"),
            ("timed_out", "timeout"),
            ("not_ready", "runner_unavailable"),
            ("runner_unavailable", "runner_unavailable"),
            ("forbidden", "forbidden"),
            ("invalid_request", "forbidden"),
            ("protocol", "protocol"),
            ("worker_crashed", "worker_failed"),
            ("host_call", "worker_failed"),
        ] {
            // Reinstall per case so repeated runner failures do not trip the
            // registry failure threshold and mask the code mapping under test.
            cleanup(&fixture);
            install(&fixture, runner.clone());
            runner.set_result(Err(RuntimeFailure::new(
                runtime_code,
                "catalog-secret-marker detail",
                true,
            )));
            let result = sync(&fixture, 2_000).await;
            assert_eq!(result, Err(expected), "runtime code {runtime_code}");
        }
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_validates_ids_and_parse_contract() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(json!(null))));
        install(&fixture, runner.clone());

        // Parser protocol failures map to "protocol".
        for malformed in [
            json!(null),
            json!({"models": [{"id": "missing-meta"}]}),
            json!({
                "models": [{"id": "m"}],
                "meta": {"remote": false, "refreshed_at": 1}
            }),
            json!({
                "models": [{"id": "m"}],
                "meta": {"remote": true, "refreshed_at": -1}
            }),
            json!({
                "models": [{"id": ""}],
                "meta": {"remote": true, "refreshed_at": 1}
            }),
        ] {
            runner.set_result(Ok(malformed));
            assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));
        }

        // Parser accepts these shapes but the local model validator rejects.
        let long_id = "x".repeat(129);
        let spaced_id = " model-with-space".to_owned();
        let bulk_ids: Vec<String> = (0..33).map(|index| format!("model-{index}")).collect();
        let heavy_ids: Vec<String> = (0..20)
            .map(|index| format!("{index:02}-{}", "y".repeat(118)))
            .collect();
        for invalid in [
            models_json(&model_ids(&["dup", "dup"])),
            models_json(&[long_id]),
            models_json(&[spaced_id]),
            models_json(&bulk_ids),
            models_json(&heavy_ids),
        ] {
            runner.set_result(Ok(invalid));
            assert_eq!(sync(&fixture, 2_000).await, Err("invalid_models"));
        }
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn rotation_after_runtime_receipt_refuses_final_catalog_commit() {
        use crate::plugin_package::account_registry::{Refusal, Registry};
        use crate::plugin_package::provider_accounts::{CasUpdateInput, CasUpdateOutcome};

        let fixture = setup(true, None).await;
        let registry = Registry::new(&fixture.store).unwrap();
        let actor = "fixture-admin";
        let staged = registry
            .stage_catalog(
                fixture.pre_enroll_id.clone(),
                serde_json::from_value(json!({
                    "expected_account_revision": 1,
                    "expected_catalog_revision": 0,
                    "model_ids": ["prior-draft"],
                }))
                .unwrap(),
                actor.to_owned(),
            )
            .unwrap();
        let prior = serde_json::to_value(staged).unwrap();
        let input = serde_json::from_value(json!({
            "expected_account_revision": 1,
            "expected_catalog_revision": 1,
        }))
        .unwrap();
        let target = registry
            .catalog_sync_target(&fixture.pre_enroll_id, &input)
            .unwrap();
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "stale",
        ])))));
        install(&fixture, runner.clone());

        let stale = super::read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            &fixture.lock,
            2_000,
            CatalogRead::Refresh,
        )
        .await
        .unwrap();

        // Already past the runtime's post-await check. Rotate the exact
        // credential through an independent SQLite connection before commit.
        let independent = FileStore::open(fixture.data_dir.clone()).unwrap();
        let independent_accounts =
            ProviderAccounts::new(&independent, fixture.data_dir.clone()).unwrap();
        assert!(matches!(
            independent_accounts
                .update_credential_cas(
                    "tenant-a",
                    &fixture.account_id,
                    CasUpdateInput {
                        expected_generation: 2,
                        expect_secret: json!({"accessToken": "catalog-secret-marker"}),
                        secret: json!({"accessToken": "committed-rotation-marker"}),
                        public: json!({}),
                    },
                    2_001,
                )
                .unwrap(),
            CasUpdateOutcome::Updated(_)
        ));
        let audit_prefix = "plugin_account_pre_enrollment_audit:v1:";
        let prior_audit = independent.list(audit_prefix).unwrap();
        let error = registry
            .sync_runtime_catalog(
                fixture.pre_enroll_id.clone(),
                input.clone(),
                target.clone(),
                Ok(stale),
                actor.to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::Conflict)
        ));
        assert_eq!(independent.list(audit_prefix).unwrap(), prior_audit);
        let read_back = Registry::new(&independent)
            .unwrap()
            .catalog(&fixture.pre_enroll_id)
            .unwrap();
        assert_eq!(serde_json::to_value(read_back).unwrap(), prior);
        assert_eq!(runner.seen().len(), 1);

        // Disable/re-enable can change the account revision without rotating
        // its credential generation. This old view is also unsafe to commit.
        let stale_revision = super::read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            &fixture.lock,
            2_002,
            CatalogRead::Refresh,
        )
        .await
        .unwrap();
        independent_accounts
            .disable(
                "tenant-a",
                &fixture.account_id,
                ActionInput {
                    expected_revision: 3,
                    actor: actor.to_owned(),
                },
                2_003,
            )
            .unwrap();
        let enabled = independent_accounts
            .enable(
                "tenant-a",
                &fixture.account_id,
                ActionInput {
                    expected_revision: 4,
                    actor: actor.to_owned(),
                },
                2_004,
            )
            .unwrap();
        assert_eq!(enabled.generation(), 3);
        let error = registry
            .sync_runtime_catalog(
                fixture.pre_enroll_id.clone(),
                input.clone(),
                target.clone(),
                Ok(stale_revision),
                actor.to_owned(),
            )
            .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Refusal>(),
            Some(Refusal::Conflict)
        ));
        assert_eq!(independent.list(audit_prefix).unwrap(), prior_audit);
        assert_eq!(runner.seen().len(), 2);

        runner.set_result(Ok(models_json(&model_ids(&["new-generation"]))));
        let current = super::read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            &fixture.lock,
            2_005,
            CatalogRead::Refresh,
        )
        .await;
        let saved = registry
            .sync_runtime_catalog(
                fixture.pre_enroll_id.clone(),
                input,
                target,
                current,
                actor.to_owned(),
            )
            .unwrap();
        let saved = serde_json::to_value(saved).unwrap();
        assert_eq!(saved["model_ids"], json!(["new-generation"]));
        assert_eq!(saved["sync_state"], json!("fresh"));
        assert_eq!(saved["catalog_revision"], json!(2));
        assert_eq!(
            independent.list(audit_prefix).unwrap().len(),
            prior_audit.len() + 1
        );
        let seen = runner.seen();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen[2].method, METHOD_MODELS_REFRESH);
        let context = seen[2].context.as_ref().unwrap();
        assert_eq!(context.account_id, fixture.account_id);
        assert_eq!(context.account_generation, 3);
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_fails_closed_without_account_or_matching_runner() {
        // Unknown pre-enrollment mapping.
        let fixture = setup(true, None).await;
        let unknown = read_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            Uuid::new_v4().to_string(),
            &fixture.lock,
            2_000,
            CatalogRead::Refresh,
        )
        .await;
        assert_eq!(unknown.unwrap_err(), "account_unavailable");

        // None of these source locks may invoke the mapped account's runner.
        let probe = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&["m"])))));
        install(&fixture, probe.clone());
        for (field, value) in [
            ("id", json!("other-plugin")),
            ("version", json!("9.9.9")),
            ("target", json!("wasm32-wasi")),
            ("catalog_sha256", json!("d".repeat(64))),
            ("archive_sha256", json!("e".repeat(64))),
            ("archive_bytes", json!(4097)),
        ] {
            let mut evidence = serde_json::to_value(&fixture.lock).unwrap();
            evidence[field] = value;
            let mismatched = serde_json::from_value(evidence).unwrap();
            let result = read_models_for_pre_enrollment(
                fixture.store.clone(),
                fixture.data_dir.clone(),
                fixture.pre_enroll_id.clone(),
                &mismatched,
                2_000,
                CatalogRead::Refresh,
            )
            .await;
            assert_eq!(result.unwrap_err(), "account_unavailable", "{field}");
        }
        assert!(probe.seen().is_empty());
        cleanup(&fixture);

        // No runner installed -> runner_unavailable.
        assert_eq!(sync(&fixture, 2_000).await, Err("runner_unavailable"));

        // Wrong active version -> forbidden.
        let wrong_version = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "model-a",
        ])))));
        global_registry()
            .install_and_activate(&fixture.plugin_id, "9.9.9", 1, wrong_version.clone())
            .unwrap();
        assert_eq!(sync(&fixture, 2_000).await, Err("forbidden"));
        assert!(wrong_version.seen().is_empty());
        cleanup(&fixture);

        // Digest mismatch / missing digest -> forbidden.
        for digest_value in [Some("b".repeat(64)), None] {
            let fixture = setup(true, None).await;
            let wrong_digest = Arc::new(
                ModelsTestRunner::new(Ok(models_json(&model_ids(&["model-a"]))))
                    .with_digest(digest_value),
            );
            install(&fixture, wrong_digest.clone());
            assert_eq!(sync(&fixture, 2_000).await, Err("forbidden"));
            assert!(wrong_digest.seen().is_empty());
            cleanup(&fixture);
        }

        // Non-provider family -> runner_unavailable.
        let task_fixture = setup(true, None).await;
        let task_runner = Arc::new(
            ModelsTestRunner::new(Ok(models_json(&model_ids(&["model-a"]))))
                .with_family(PluginFamily::QuickJsTask),
        );
        install(&task_fixture, task_runner.clone());
        assert_eq!(sync(&task_fixture, 2_000).await, Err("runner_unavailable"));
        assert!(task_runner.seen().is_empty());
        cleanup(&task_fixture);

        // Pending account without credential -> account_unavailable.
        let pending = setup(false, None).await;
        assert_eq!(sync(&pending, 2_000).await, Err("account_unavailable"));
        cleanup(&pending);

        // Expired credential is ineligible for dispatch at now_ms.
        let expired = setup(true, Some(1_200)).await;
        assert_eq!(sync(&expired, 2_000).await, Err("account_unavailable"));
        cleanup(&expired);
    }
}
