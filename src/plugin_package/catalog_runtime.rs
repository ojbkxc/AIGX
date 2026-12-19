//! Runtime-backed `models.refresh` sync for pre-enrollment-mapped provider
//! accounts.
//!
//! The sync resolves the pre-enrollment UUID to its mapped provider account
//! in the local sealed store, requires the exact source-lock plugin
//! id/version, an active eligible account with a credential, and acquires a
//! pinned lease whose family/version/archive digest match. Only ids are
//! returned; credential material never leaves the server-side host bridge.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::account_registry::valid_models;
use super::login_runtime::binding_source_lock;
use super::provider_accounts::{ProviderAccounts, Status};
use crate::plugin_runtime::auth::{parse_models_list, METHOD_MODELS_LIST, METHOD_MODELS_REFRESH};
use crate::plugin_runtime::{
    failure_code, global_registry, invoke_provider_auth, ProviderAuthBinding, ProviderAuthCall,
    RuntimeFailure,
};
use crate::storage::FileStore;

const MODELS_REFRESH_TIMEOUT: Duration = Duration::from_secs(120);
const MODELS_LIST_TIMEOUT: Duration = Duration::from_secs(30);

fn map_runtime_failure(failure: &RuntimeFailure) -> &'static str {
    match failure.code.as_str() {
        failure_code::CANCELLED | failure_code::TIMEOUT | "timed_out" => "timeout",
        failure_code::NOT_READY | "runner_unavailable" => "runner_unavailable",
        failure_code::FORBIDDEN | failure_code::INVALID_REQUEST => "forbidden",
        failure_code::PROTOCOL => "protocol",
        _ => "worker_failed",
    }
}

/// Fetches the remote model ids for a mapped pre-enrollment account through
/// the isolated plugin runtime's `models.refresh` method (with a bounded
/// `models.list` fallback for legacy plugins that do not implement refresh).
///
/// Original Agent2Providers packages (WorkBuddy 国内/国际, Raccoon, Loomy,
/// CodeArts) only hit the upstream when `models.refresh` is called; their
/// `models.list` returns the cached/static snapshot. `models.refresh` returns
/// the A2A `RefreshOutcome` fields (`refreshed`, `count`, optional `message`)
/// together with the remote `ModelList` on success; failures keep the prior
/// account draft stale instead of overwriting it.
///
/// Error codes are fixed and non-leaking: `account_unavailable`,
/// `runner_unavailable`, `forbidden`, `protocol`, `timeout`, `worker_failed`,
/// `invalid_models`, `not_refreshed` or `incomplete`.
pub(crate) async fn sync_models_for_pre_enrollment(
    store: Arc<FileStore>,
    data_dir: PathBuf,
    pre_enroll_account_id: String,
    plugin_id: String,
    plugin_version: String,
    now_ms: u64,
) -> Result<Vec<String>, &'static str> {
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
        || lock.id() != plugin_id
        || lock.version() != plugin_version
    {
        return Err(ACCOUNT_UNAVAILABLE);
    }

    let lease = global_registry()
        .acquire(&plugin_id)
        .map_err(|_| RUNNER_UNAVAILABLE)?;
    if !lease.family().is_wasm_provider() {
        return Err(RUNNER_UNAVAILABLE);
    }
    if lease.version() != plugin_version {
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
        plugin_id,
        plugin_version,
        package_sha256: Some(lock.archive_sha256().to_owned()),
        source_lock: binding_source_lock(lock),
    };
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
                    json!({
                        "provider": provider.as_str(),
                        "account": provider_account_id.as_str(),
                    }),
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
    // WorkBuddy's `models.refresh` returns a provider-level display union (its
    // enterprise entries are marked `workbuddyAccountScoped`). Follow up with
    // `models.list` to obtain the account-scoped catalog when available; keep
    // the refresh result if that read returns a fallback or fails.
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
    if !valid_models(&ids) {
        return Err("invalid_models");
    }
    Ok(ids)
}

fn refresh_method_unsupported(failure: &RuntimeFailure) -> bool {
    matches!(
        failure.code.as_str(),
        "unsupported" | "no_method" | "method_not_found"
    )
}

/// Parse the A2A `models.refresh` result: `{refreshed, count, message?}` with
/// the remote `ModelList` (`models` + `meta.remote` + `meta.refreshed_at`) on
/// success. A bare legacy `ModelList` without `refreshed` is accepted so older
/// synthetic fixtures keep working; `refreshed: false` is never a success.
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_package::account_registry::MAX_MODELS;
    use std::sync::Mutex;
    use std::time::Duration;

    use async_trait::async_trait;
    use serde_json::{json, Value};
    use uuid::Uuid;

    use crate::plugin_package::provider_accounts::{
        source_lock_evidence, ActionInput, CreateInput, CredentialMaterial, DriverError,
        DriverStep, FlowOptions, LoginDriverStart, LoginDriverStep, ProviderAccounts,
        ProviderLoginDriver, RenewalDriverRequest,
    };
    use crate::plugin_package::source_match::source_locks::Lock;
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
            "models": ids
                .iter()
                .map(|id| json!({"id": id.as_str()}))
                .collect::<Vec<_>>(),
            "meta": {"remote": true, "refreshed_at": 1_700_000_000_i64}
        })
    }

    fn refresh_json(ids: &[String]) -> Value {
        let mut value = models_json(ids);
        value["refreshed"] = json!(true);
        value["count"] = json!(ids.len());
        value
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
    }

    impl ModelsTestRunner {
        fn new(result: Result<Value, RuntimeFailure>) -> Self {
            Self {
                family: PluginFamily::AgentWasm,
                digest: Some(digest()),
                result: Mutex::new(result),
                by_method: Mutex::new(std::collections::HashMap::new()),
                seen: Mutex::new(Vec::new()),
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
        let pre_enroll_id = Uuid::new_v4().to_string();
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
        sync_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            fixture.plugin_id.clone(),
            fixture.plugin_version.clone(),
            now_ms,
        )
        .await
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
    async fn catalog_sync_models_refresh_binds_pre_enrollment_account_and_returns_ids() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(refresh_json(&model_ids(&[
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
            json!({
                "provider": "provider-a",
                "account": fixture.account_id.as_str(),
                "force": true,
            })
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
    async fn catalog_sync_models_accepts_original_refresh_shapes_and_rejects_non_refreshed() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(refresh_json(&model_ids(&[
            "model-a",
        ])))));
        install(&fixture, runner.clone());

        // WorkBuddy 国内/国际 display shape with extra fields and metadata.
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
            let mut value = refresh_json(&model_ids(&["model-a"]));
            if let Some(extra) = extra.as_object() {
                for (key, item) in extra {
                    value[key] = item.clone();
                }
            }
            runner.set_result(Ok(value));
            assert_eq!(sync(&fixture, 2_000).await, Ok(vec!["model-a".to_owned()]));
        }

        // refreshed:false keeps the previous draft stale instead of accepting
        // the embedded old/static snapshot as a successful refresh.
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
                json!({"refreshed": false, "count": 0, "message": "no account"}),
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
                    "refreshed": false,
                    "incomplete": true,
                    "count": 0,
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
                    "refreshed": true,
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

        // A bare legacy ModelList (older fixtures) is still accepted.
        runner.set_result(Ok(models_json(&model_ids(&["legacy-model"]))));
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
        assert_eq!(
            seen[1].params,
            json!({"provider": "provider-a", "account": fixture.account_id.as_str()})
        );

        // If the follow-up list returns a non-remote fallback or fails, keep
        // the refresh result rather than discarding a successful refresh.
        for result in [
            Ok(json!({
                "models": [{"id": "public-model"}],
                "meta": {"remote": false, "refreshed_at": 0_i64},
            })),
            Err(RuntimeFailure::new(
                "forbidden",
                "no account context",
                false,
            )),
        ] {
            cleanup(&fixture);
            let runner = Arc::new(ModelsTestRunner::new(Ok(union.clone())));
            runner.set_method_result(METHOD_MODELS_LIST, result);
            install(&fixture, runner);
            assert_eq!(
                sync(&fixture, 2_000).await,
                Ok(vec![
                    "public-model".to_owned(),
                    "enterprise-a".to_owned(),
                    "enterprise-b".to_owned(),
                ])
            );
        }
        cleanup(&fixture);
    }

    #[tokio::test]
    async fn catalog_sync_models_accepts_large_original_catalogs_and_bounds_them() {
        let fixture = setup(true, None).await;
        let runner = Arc::new(ModelsTestRunner::new(Ok(refresh_json(&model_ids(&[
            "model-a",
        ])))));
        install(&fixture, runner.clone());

        // Real catalogs exceed the old 32-model / 128-byte-id / 2 KiB draft
        // limits (CodeArts allows up to 1024 models with ids up to 256 bytes).
        let long_ids: Vec<String> = (0..40)
            .map(|index| format!("provider-model-{index:02}-{}", "x".repeat(180)))
            .collect();
        runner.set_result(Ok(refresh_json(&long_ids)));
        assert_eq!(sync(&fixture, 2_000).await, Ok(long_ids));

        let max_id = "m".repeat(512);
        runner.set_result(Ok(refresh_json(&[max_id.clone()])));
        assert_eq!(sync(&fixture, 2_000).await, Ok(vec![max_id]));

        let many_ids: Vec<String> = (0..MAX_MODELS)
            .map(|index| format!("model-{index:04}"))
            .collect();
        runner.set_result(Ok(refresh_json(&many_ids)));
        assert_eq!(sync(&fixture, 2_000).await, Ok(many_ids));

        let too_long = "m".repeat(513);
        runner.set_result(Ok(refresh_json(&[too_long])));
        assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));

        let too_many: Vec<String> = (0..=MAX_MODELS)
            .map(|index| format!("model-{index:04}"))
            .collect();
        runner.set_result(Ok(refresh_json(&too_many)));
        assert_eq!(sync(&fixture, 2_000).await, Err("invalid_models"));

        let heavy: Vec<String> = (0..600)
            .map(|index| format!("heavy-{index:03}-{}", "y".repeat(480)))
            .collect();
        runner.set_result(Ok(refresh_json(&heavy)));
        assert_eq!(sync(&fixture, 2_000).await, Err("invalid_models"));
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
        let long_id = "x".repeat(513);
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
            models_json(&[long_id]),
        ] {
            runner.set_result(Ok(malformed));
            assert_eq!(sync(&fixture, 2_000).await, Err("protocol"));
        }

        // Parser accepts these shapes but the local model validator rejects.
        let spaced_id = " model-with-space".to_owned();
        let bulk_ids: Vec<String> = (0..=MAX_MODELS)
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
    async fn catalog_sync_models_fails_closed_without_account_or_matching_runner() {
        // Unknown pre-enrollment mapping.
        let fixture = setup(true, None).await;
        let unknown = sync_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            Uuid::new_v4().to_string(),
            fixture.plugin_id.clone(),
            fixture.plugin_version.clone(),
            2_000,
        )
        .await;
        assert_eq!(unknown, Err("account_unavailable"));

        // Plugin id mismatch against the account source lock.
        let mismatched = sync_models_for_pre_enrollment(
            fixture.store.clone(),
            fixture.data_dir.clone(),
            fixture.pre_enroll_id.clone(),
            "other-plugin".to_owned(),
            fixture.plugin_version.clone(),
            2_000,
        )
        .await;
        assert_eq!(mismatched, Err("account_unavailable"));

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
