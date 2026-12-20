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

use super::account_registry::valid_models;
use super::login_runtime::binding_source_lock;
use super::provider_accounts::{CatalogCredentialFence, ProviderAccounts, Status};
use super::source_match::source_locks::Lock;
use crate::plugin_runtime::auth::{
    parse_declared_model_ids, parse_models_list, METHOD_MODELS_LIST, METHOD_MODELS_REFRESH,
};
use crate::plugin_runtime::{
    failure_code, global_registry, invoke_provider_auth, parse_provider_http_metadata,
    ProviderAuthBinding, ProviderAuthCall, RuntimeFailure,
};
use crate::storage::FileStore;

const MODELS_REFRESH_TIMEOUT: Duration = Duration::from_secs(120);
const MODELS_LIST_TIMEOUT: Duration = Duration::from_secs(30);

fn map_runtime_failure(failure: &RuntimeFailure) -> &'static str {
    if let Some(metadata) = parse_provider_http_metadata(&failure.code) {
        if matches!(metadata.status, 400 | 401 | 403 | 404 | 422) {
            return "forbidden";
        }
        return "worker_failed";
    }
    match failure.code.as_str() {
        failure_code::CANCELLED | failure_code::TIMEOUT | "timed_out" => "timeout",
        failure_code::NOT_READY | "runner_unavailable" => "runner_unavailable",
        failure_code::FORBIDDEN | failure_code::INVALID_REQUEST => "forbidden",
        failure_code::PROTOCOL => "protocol",
        _ => "worker_failed",
    }
}

fn refresh_method_unsupported(failure: &RuntimeFailure) -> bool {
    matches!(
        failure.code.as_str(),
        "unsupported" | "no_method" | "method_not_found"
    )
}

fn parse_refresh_result(value: &Value) -> Result<Vec<String>, &'static str> {
    let object = value.as_object().ok_or("protocol")?;
    if let Some(refreshed) = object.get("refreshed") {
        if !refreshed.as_bool().ok_or("protocol")? {
            let pending = object
                .get("readingPending")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || object
                    .get("incomplete")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            return Err(if pending {
                "incomplete"
            } else {
                "not_refreshed"
            });
        }
        let count = object
            .get("count")
            .and_then(Value::as_u64)
            .and_then(|count| usize::try_from(count).ok())
            .ok_or("protocol")?;
        let ids = parse_models_list(value).map_err(|failure| map_runtime_failure(&failure))?;
        if ids.len() != count {
            return Err("protocol");
        }
        Ok(ids)
    } else {
        parse_models_list(value).map_err(|failure| map_runtime_failure(&failure))
    }
}

fn has_account_scoped_union(value: &Value) -> bool {
    value
        .get("models")
        .and_then(Value::as_array)
        .is_some_and(|models| {
            models.iter().any(|model| {
                model
                    .as_object()
                    .is_some_and(|object| object.contains_key("workbuddyAccountScoped"))
            })
        })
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

    let provider = view.provider().to_owned();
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
    let list_params = json!({
        "provider": provider.as_str(),
        "account": provider_account_id.as_str(),
    });
    let started = std::time::Instant::now();
    let ids = match mode {
        CatalogRead::Inspect => {
            let call = ProviderAuthCall::new(
                binding,
                METHOD_MODELS_LIST,
                list_params,
                MODELS_LIST_TIMEOUT,
            );
            let outcome = invoke_provider_auth(&lease, call)
                .await
                .map_err(|failure| map_runtime_failure(&failure))?;
            parse_declared_model_ids(&outcome.result)
                .map_err(|failure| map_runtime_failure(&failure))?
        }
        CatalogRead::LegacySync => {
            let call = ProviderAuthCall::new(
                binding,
                METHOD_MODELS_LIST,
                list_params,
                MODELS_LIST_TIMEOUT,
            );
            let outcome = invoke_provider_auth(&lease, call)
                .await
                .map_err(|failure| map_runtime_failure(&failure))?;
            parse_models_list(&outcome.result).map_err(|failure| map_runtime_failure(&failure))?
        }
        CatalogRead::Refresh => {
            let refresh_call = ProviderAuthCall::new(
                binding.clone(),
                METHOD_MODELS_REFRESH,
                json!({
                    "provider": provider.as_str(),
                    "account": provider_account_id.as_str(),
                    "force": true,
                }),
                MODELS_REFRESH_TIMEOUT,
            );
            let (result, legacy_list) = match invoke_provider_auth(&lease, refresh_call).await {
                Ok(outcome) => (outcome.result, false),
                Err(failure) if refresh_method_unsupported(&failure) => {
                    let outcome = invoke_provider_auth(
                        &lease,
                        ProviderAuthCall::new(
                            binding.clone(),
                            METHOD_MODELS_LIST,
                            list_params,
                            MODELS_LIST_TIMEOUT,
                        ),
                    )
                    .await
                    .map_err(|failure| map_runtime_failure(&failure))?;
                    (outcome.result, true)
                }
                Err(failure) => return Err(map_runtime_failure(&failure)),
            };
            let mut ids = if legacy_list {
                parse_models_list(&result).map_err(|failure| map_runtime_failure(&failure))?
            } else {
                parse_refresh_result(&result)?
            };
            if !legacy_list && has_account_scoped_union(&result) {
                if let Ok(outcome) = invoke_provider_auth(
                    &lease,
                    ProviderAuthCall::new(
                        binding,
                        METHOD_MODELS_LIST,
                        json!({
                            "provider": provider.as_str(),
                            "account": provider_account_id.as_str(),
                        }),
                        MODELS_LIST_TIMEOUT,
                    ),
                )
                .await
                {
                    if let Ok(list_ids) = parse_models_list(&outcome.result) {
                        if valid_models(&list_ids) {
                            ids = list_ids;
                        }
                    }
                }
            }
            ids
        }
    };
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
        by_method: Mutex<std::collections::HashMap<String, Result<Value, RuntimeFailure>>>,
        seen: Mutex<Vec<SeenCall>>,
        before_return: Option<Box<dyn Fn() + Send + Sync>>,
    }

    impl ModelsTestRunner {
        fn new(result: Result<Value, RuntimeFailure>) -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                digest: Some(digest()),
                result: Mutex::new(result),
                by_method: Mutex::new(std::collections::HashMap::new()),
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

        fn set_method_result(&self, method: &str, result: Result<Value, RuntimeFailure>) {
            self.by_method
                .lock()
                .unwrap()
                .insert(method.to_owned(), result);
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
            self.by_method
                .lock()
                .unwrap()
                .get(&request.method)
                .cloned()
                .unwrap_or_else(|| self.result.lock().unwrap().clone())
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
        // Compat: original Agent2Providers packages return a bare legacy
        // ModelList from models.refresh; accept it while still validating
        // any refresh receipt that is present.
        assert_eq!(sync(&fixture, 2_000).await, Ok(model_ids(&["legacy"])));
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
            models_json(&["x".repeat(513)]),
        ] {
            runner.set_result(Ok(malformed));
            assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));
        }

        // Parser accepts these shapes but the local model validator rejects.
        let spaced_id = " model-with-space".to_owned();
        let bulk_ids: Vec<String> = (0..=crate::plugin_package::account_registry::MAX_MODELS)
            .map(|index| format!("model-{index:04}"))
            .collect();
        let heavy_ids: Vec<String> = (0..600)
            .map(|index| format!("heavy-{index:03}-{}", "y".repeat(480)))
            .collect();
        for invalid in [
            models_json(&model_ids(&["dup", "dup"])),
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
    #[tokio::test]
    async fn catalog_sync_models_accepts_original_refresh_shapes_and_rejects_non_refreshed() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "model-a",
        ])))));
        install(&fixture, runner.clone());

        for extra in [
            json!({"warnings": ["enterprise secondary"]}),
            json!({
                "catalogOnly": true,
                "permissionComplete": false,
                "migrationStage": "complete",
                "httpBudget": 128,
                "incomplete": false,
                "readingPending": false,
                "message": "three sources complete",
                "sourceStatus": [{"source": "agent", "ok": true}],
            }),
            json!({"refreshed": true, "count": 1, "models": [{
                "id": "model-a",
                "kind": "chat",
                "workbuddyAccountScoped": false,
                "protocol": "openai",
                "credits": "x1",
            }], "meta": {"remote": true, "refreshed_at": 1_700_000_000_i64}}),
        ] {
            let mut value = models_json(&model_ids(&["model-a"]));
            if let Some(extra) = extra.as_object() {
                for (key, item) in extra {
                    value[key] = item.clone();
                }
            }
            runner.set_result(Ok(value));
            assert_eq!(sync(&fixture, 2_000).await, Ok(vec!["model-a".to_owned()]));
        }

        for (value, expected) in [
            (
                json!({
                    "refreshed": false,
                    "count": 1,
                    "models": [{"id": "stale-model"}],
                    "meta": {"remote": true, "refreshed_at": 1_i64},
                    "message": "upstream failed",
                }),
                "not_refreshed",
            ),
            (
                json!({
                    "refreshed": false,
                    "readingPending": true,
                    "incomplete": true,
                    "count": 1,
                    "models": [{"id": "old"}],
                    "meta": {"remote": false, "refreshed_at": 0_i64},
                }),
                "incomplete",
            ),
            (
                json!({
                    "refreshed": true,
                    "count": 2,
                    "models": [{"id": "model-a"}],
                    "meta": {"remote": true, "refreshed_at": 1_i64},
                }),
                "protocol",
            ),
            (
                json!({
                    "refreshed": "yes",
                    "count": 1,
                    "models": [{"id": "model-a"}],
                    "meta": {"remote": true, "refreshed_at": 1_i64},
                }),
                "protocol",
            ),
            (
                json!({
                    "refreshed": true,
                    "count": 1,
                    "models": [{"id": "model-a"}],
                    "meta": {"remote": false, "refreshed_at": 1_i64},
                }),
                "protocol",
            ),
        ] {
            runner.set_result(Ok(value));
            assert_eq!(sync(&fixture, 2_000).await, Err(expected));
        }

        runner.set_result(Ok({
            let mut value = models_json(&model_ids(&["legacy-model"]));
            value.as_object_mut().unwrap().remove("refreshed");
            value.as_object_mut().unwrap().remove("count");
            value
        }));
        assert_eq!(
            sync(&fixture, 2_000).await,
            Ok(vec!["legacy-model".to_owned()])
        );
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_falls_back_to_models_list_when_refresh_unsupported() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "legacy-a",
        ])))));
        runner.set_method_result(
            METHOD_MODELS_REFRESH,
            Err(RuntimeFailure::new(
                "unsupported",
                "plugin does not implement models.refresh",
                false,
            )),
        );
        install(&fixture, runner.clone());

        assert_eq!(sync(&fixture, 2_000).await, Ok(vec!["legacy-a".to_owned()]));
        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].method, METHOD_MODELS_REFRESH);
        assert_eq!(seen[0].params["force"], json!(true));
        assert_eq!(seen[1].method, METHOD_MODELS_LIST);
        assert_eq!(
            seen[1].params,
            json!({"provider": "provider-a", "account": fixture.account_id.as_str()})
        );
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_workbuddy_scoped_union_reads_account_specific_list() {
        let fixture = setup(true, None).await;
        let union = json!({
            "refreshed": true,
            "count": 3,
            "models": [
                {"id": "public-model", "workbuddyAccountScoped": false},
                {"id": "enterprise-a", "workbuddyAccountScoped": true},
                {"id": "enterprise-b", "workbuddyAccountScoped": true},
            ],
            "meta": {"remote": true, "refreshed_at": 1_700_000_000_i64},
        });
        let runner = Arc::new(ModelsTestRunner::new(Ok(union.clone())));
        runner.set_method_result(
            METHOD_MODELS_LIST,
            Ok(models_json(&model_ids(&["public-model", "enterprise-a"]))),
        );
        install(&fixture, runner.clone());

        assert_eq!(
            sync(&fixture, 2_000).await,
            Ok(vec!["public-model".to_owned(), "enterprise-a".to_owned()])
        );
        let seen = runner.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].method, METHOD_MODELS_REFRESH);
        assert_eq!(seen[1].method, METHOD_MODELS_LIST);
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_accepts_large_original_catalogs_and_bounds_them() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(models_json(&model_ids(&[
            "model-a",
        ])))));
        install(&fixture, runner.clone());

        let long_ids: Vec<String> = (0..40)
            .map(|index| format!("provider-model-{index:02}-{}", "x".repeat(180)))
            .collect();
        runner.set_result(Ok(models_json(&long_ids)));
        assert_eq!(sync(&fixture, 2_000).await, Ok(long_ids));

        let max_id = "m".repeat(512);
        runner.set_result(Ok(models_json(std::slice::from_ref(&max_id))));
        assert_eq!(sync(&fixture, 2_000).await, Ok(vec![max_id]));

        let many_ids: Vec<String> = (0..crate::plugin_package::account_registry::MAX_MODELS)
            .map(|index| format!("model-{index:04}"))
            .collect();
        runner.set_result(Ok(models_json(&many_ids)));
        assert_eq!(sync(&fixture, 2_000).await, Ok(many_ids));
        cleanup(&fixture);
    }
}
