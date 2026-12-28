use super::*;
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tower::ServiceExt;

#[path = "bridge_gateway_custody_browser_tests.rs"]
pub(super) mod custody_browser;
#[path = "bridge_gateway_magpie_tests.rs"]
mod magpie;

#[path = "bridge_gateway_overload_tests.rs"]
pub(super) mod overload;
#[path = "bridge_gateway_paced_tests.rs"]
pub(super) mod paced;

pub(super) static ACTIVE: AtomicBool = AtomicBool::new(false);
pub(super) static MAGPIE_BRIDGE_ACTIVE: AtomicBool = AtomicBool::new(false);
pub(super) static LOOPBACK_ACTIVE: AtomicBool = AtomicBool::new(false);
pub(super) static OVERLOAD_ACTIVE: AtomicBool = AtomicBool::new(false);
#[cfg(feature = "experimental-plugin-trial")]
pub(super) static WORKER_BRIDGE_ACTIVE: AtomicBool = AtomicBool::new(false);
const CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_gateway_child";
const LOOPBACK_CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_loopback_child";
const OVERLOAD_CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_overload_child";
const PACED_SMALL_CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_paced_256_child";
const PACED_LARGE_CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_paced_512_child";
const PACED_WARM_256: &str = "app::bootstrap::bridge_gateway_tests::isolated_paced_warm_256";
const PACED_WARM_512: &str = "app::bootstrap::bridge_gateway_tests::isolated_paced_warm_512";
const MODEL: &str = "aigx-synthetic-bridge-route";
const HOME_PREFIX: &str = "aigx-gateway-fixture-";
const MARKER: &str = ".aigx-test-disposable";
const STARTING_QUOTA: i64 = 50_000_000;

fn require_network_isolation() -> anyhow::Result<()> {
    let mut ifaces = fs::read_dir("/sys/class/net")?;
    anyhow::ensure!(
        ifaces
            .next()
            .transpose()?
            .is_some_and(|e| e.file_name() == "lo")
            && ifaces.next().is_none(),
        "this fixture must run in a network-isolated Linux container"
    );
    Ok(())
}

#[test]
#[ignore = "run only in a no-network container"]
fn isolated_gateway_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(CHILD, "synthetic-gateway-fixture-passed", 30)
}

#[test]
#[ignore = "bounded HTTP transport smoke in a no-network container"]
fn isolated_loopback_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(LOOPBACK_CHILD, "synthetic-loopback-256-passed", 50)
}

#[test]
#[ignore = "fixed overload invariant in an isolated loopback container"]
fn isolated_overload_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(OVERLOAD_CHILD, "synthetic-overload-guard-passed", 30)
}

#[cfg(feature = "experimental-plugin-trial")]
#[test]
#[ignore = "actual built-in worker executable mounted only in isolated CI"]
fn isolated_worker_bridge_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(
        "app::bootstrap::bridge_gateway_tests::isolated_worker_bridge_child",
        "synthetic-worker-bridge-passed",
        25,
    )
}

#[test]
#[ignore = "pinned offline Magpie relay available only in isolated CI"]
fn isolated_magpie_bridge_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(
        "app::bootstrap::bridge_gateway_tests::isolated_magpie_bridge_child",
        "synthetic-magpie-bridge-passed",
        35,
    )
}

#[tokio::test]
#[ignore = "child of isolated_magpie_bridge_subprocess"]
async fn isolated_magpie_bridge_child() -> anyhow::Result<()> {
    run_child(&MAGPIE_BRIDGE_ACTIVE, "synthetic-magpie-bridge-passed").await
}

pub(super) async fn exercise_magpie_bridge(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    require_network_isolation()?;
    assert!(state.channel_store.list().is_empty());
    let reject_magpie_reply = magpie::truncated_mode();
    let bridge = Arc::new(OrderedBridge {
        mounted_magpie: true,
        reject_magpie_reply,
        ..Default::default()
    });
    let (user, auth) = provision_with_bridge(&state, MODEL, bridge.clone())?;
    if reject_magpie_reply {
        return verify_rejected_magpie(state, config, bridge, user, auth).await;
    }
    verify_provisioned_route(
        state,
        config,
        MODEL,
        bridge,
        user,
        auth,
        FixtureExpectation {
            text: "ok",
            usage: Some((2, 1, 3)),
            rust_calls: 0,
        },
    )
    .await
}

#[test]
#[ignore = "fixed paced cases in a network-isolated container"]
fn isolated_paced_subprocess() -> anyhow::Result<()> {
    launch_fixture_child(PACED_SMALL_CHILD, "synthetic-paced-256-fresh-passed", 25)?;
    launch_fixture_child(PACED_WARM_256, "synthetic-paced-256-warm-passed", 25)?;
    launch_fixture_child(PACED_WARM_512, "synthetic-paced-512-warm-passed", 25)?;
    launch_fixture_child(PACED_LARGE_CHILD, "synthetic-paced-512-fresh-passed", 25)
}
fn launch_fixture_child(name: &str, expected: &str, timeout_secs: u64) -> anyhow::Result<()> {
    require_network_isolation()?;
    let temporary = tempfile::Builder::new().prefix(HOME_PREFIX).tempdir()?;
    let home = temporary.path();
    fs::write(home.join(MARKER), "temporary fixture")?;
    fs::create_dir(home.join(".aigx"))?;
    fs::write(
        home.join(".aigx/config.toml"),
        "[server]\nhost='127.0.0.1'\ndata_dir='fixture-data'\n[usage]\nmodels_dev_enabled=false\nhub_fallback_enabled=false\n[security]\ncaptcha_enabled=false\n",
    )?;
    let output_path = home.join("fixture-output");
    let output = fs::File::create(&output_path)?;
    let mut command = Command::new(std::env::current_exe()?);
    command
        .args(["--ignored", "--exact", name, "--nocapture"])
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output);
    if name == custody_browser::CHILD {
        command.env("AIGX_EXPERIMENTAL_PRIVATE_TASK_INSTALL", "enabled");
        for key in ["AIGX_CUSTODY_BROWSER_NODE", "PLAYWRIGHT_BROWSERS_PATH"] {
            command.env(
                key,
                std::env::var_os(key).ok_or_else(|| anyhow::anyhow!("missing {key}"))?,
            );
        }
    }
    let mut child = command.spawn()?;
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            result => {
                let _ = child.kill();
                let _ = child.wait();
                result?;
                anyhow::bail!("gateway fixture subprocess timed out");
            }
        }
    };
    let mut captured = Vec::new();
    fs::File::open(output_path)?
        .take(64 * 1024)
        .read_to_end(&mut captured)?;
    let captured = String::from_utf8_lossy(&captured);
    anyhow::ensure!(
        status.success() && captured.contains(expected),
        "fixture child failed: {captured}"
    );
    for line in captured.lines().filter(|line| {
        line.starts_with("synthetic-paced-report ")
            || *line == "synthetic-codearts-admin-single-use-cancel-drain-verified"
            || *line == custody_browser::PRIVATE_INSTALL_PROOF
    }) {
        println!("{line}");
    }
    Ok(())
}

async fn verify_rejected_magpie(
    state: AppState,
    config: &crate::config::AppConfig,
    bridge: Arc<OrderedBridge>,
    user_id: String,
    auth: String,
) -> anyhow::Result<()> {
    let body = json!({"model":MODEL,"stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Fixture"}]});
    let response = build_router(state, config)
        .oneshot(
            Request::post("/v1/chat/completions")
                .header("authorization", auth)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert!(response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json")));
    let body = to_bytes(response.into_body(), 256 * 1024).await?;
    let wire = std::str::from_utf8(&body)?;
    let error: Value = serde_json::from_str(wire)?;
    assert!(
        error["error"].is_object() && error.get("choices").is_none() && !wire.contains("[DONE]"),
        "{error}"
    );
    magpie::assert_truncated_reply()?;
    assert_eq!(
        bridge
            .calls
            .lock()
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        vec![MODEL]
    );
    assert_eq!(bridge.success.calls(), 0);
    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let persisted = crate::user::UserStore::new(Arc::new(crate::storage::FileStore::open(dir)?));
    persisted.load()?;
    let page = serde_json::to_value(
        persisted
            .wallet_ledger_page(&user_id, 100, None)?
            .expect("fixture ledger"),
    )?;
    assert_eq!(page["truncated"], false, "{page}");
    assert!(
        page["entries"]
            .as_array()
            .expect("ledger rows")
            .iter()
            .all(|row| row["kind"] != "wallet_usage"),
        "{page}"
    );
    assert_eq!(
        page["book_balance_quota"],
        STARTING_QUOTA.to_string(),
        "{page}"
    );
    assert_eq!(page["reserved_quota"], "0", "{page}");
    Ok(())
}

#[tokio::test]
#[ignore = "child test: launch isolated_gateway_subprocess only"]
async fn isolated_gateway_child() -> anyhow::Result<()> {
    run_child(&ACTIVE, "synthetic-gateway-fixture-passed").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_loopback_subprocess only"]
async fn isolated_loopback_child() -> anyhow::Result<()> {
    run_child(&LOOPBACK_ACTIVE, "synthetic-loopback-256-passed").await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_overload_subprocess only"]
async fn isolated_overload_child() -> anyhow::Result<()> {
    run_child(&OVERLOAD_ACTIVE, "synthetic-overload-guard-passed").await
}

#[cfg(feature = "experimental-plugin-trial")]
#[tokio::test]
#[ignore = "child of isolated_worker_bridge_subprocess"]
async fn isolated_worker_bridge_child() -> anyhow::Result<()> {
    run_child(&WORKER_BRIDGE_ACTIVE, "synthetic-worker-bridge-passed").await
}

#[cfg(feature = "experimental-plugin-trial")]
pub(super) async fn exercise_worker_bridge(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    require_network_isolation()?;
    assert!(state.channel_store.list().is_empty());
    let bridge = Arc::new(OrderedBridge {
        mounted_worker: true,
        ..Default::default()
    });
    let (user, auth) = provision_with_bridge(&state, MODEL, bridge.clone())?;
    verify_provisioned_route(
        state,
        config,
        MODEL,
        bridge,
        user,
        auth,
        FixtureExpectation {
            text: "builtin fixture completed",
            usage: Some((3, 2, 5)),
            rust_calls: 1,
        },
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_paced_subprocess only"]
async fn isolated_paced_256_child() -> anyhow::Result<()> {
    run_paced_child(256, false).await
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_paced_subprocess only"]
async fn isolated_paced_512_child() -> anyhow::Result<()> {
    run_paced_child(512, false).await
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_paced_subprocess only"]
async fn isolated_paced_warm_256() -> anyhow::Result<()> {
    run_paced_child(256, true).await
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "child test: launch isolated_paced_subprocess only"]
async fn isolated_paced_warm_512() -> anyhow::Result<()> {
    run_paced_child(512, true).await
}
async fn run_paced_child(width: usize, warm: bool) -> anyhow::Result<()> {
    require_disposable_fixture()?;
    crate::install_rustls_provider_for_tests();
    paced::WARM.store(warm, Ordering::Release);
    paced::PLANNED.store(width, Ordering::Release);
    run().await?;
    anyhow::ensure!(
        paced::PLANNED.load(Ordering::Acquire) == 0,
        "paced fixture hook was not reached"
    );
    println!(
        "synthetic-paced-{width}-{}-passed",
        if warm { "warm" } else { "fresh" }
    );
    Ok(())
}
fn require_disposable_fixture() -> anyhow::Result<()> {
    require_network_isolation()?;
    let home = dirs::home_dir().ok_or_else(|| anyhow::anyhow!("missing fixture HOME"))?;
    anyhow::ensure!(
        home.file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.starts_with(HOME_PREFIX))
            && std::env::current_dir()? == home
            && home.join(MARKER).is_file()
            && home.join(".aigx/config.toml").is_file(),
        "not running in disposable fixture HOME"
    );
    Ok(())
}

async fn run_child(active: &AtomicBool, success: &str) -> anyhow::Result<()> {
    require_disposable_fixture()?;
    crate::install_rustls_provider_for_tests();
    active.store(true, Ordering::Release);
    run().await?;
    anyhow::ensure!(
        !active.load(Ordering::Acquire),
        "fixture hook was not reached"
    );
    println!("{success}");
    Ok(())
}

pub(super) async fn exercise(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    assert!(
        state.channel_store.list().is_empty(),
        "fixture must start with no channels"
    );
    verify_route(state.clone(), config, MODEL).await?;
    verify_route(state.clone(), config, FAILOVER_MODEL).await?;
    verify_route(state.clone(), config, INTERRUPTED_MODEL).await?;
    verify_package_receipts(state, config).await
}

const FAILOVER_MODEL: &str = "aigx-synthetic-bridge-failover";
const PRIMARY: &str = "synthetic-primary-upstream";
const BACKUP: &str = "synthetic-backup-upstream";
const INTERRUPTED_MODEL: &str = "aigx-synthetic-bridge-interrupted";
const INTERRUPTED_PRIMARY: &str = "synthetic-interrupted-upstream";
const INTERRUPTED_BACKUP: &str = "synthetic-unreplayed-upstream";

#[derive(Default)]
struct OrderedBridge {
    success: crate::hub::tests::Fixture,
    calls: parking_lot::Mutex<Vec<String>>,
    loopback_markers: parking_lot::Mutex<Vec<String>>,
    hold_admission: Option<Arc<tokio::sync::Semaphore>>,
    #[cfg(feature = "experimental-plugin-trial")]
    mounted_worker: bool,
    mounted_magpie: bool,
    reject_magpie_reply: bool,
}

#[async_trait::async_trait]
impl crate::bridge::Bridge for OrderedBridge {
    fn name(&self) -> &'static str {
        "synthetic-ordered-bridge"
    }

    async fn chat(
        &self,
        _req: &crate::bridge::ChatFormat,
        _ctx: &crate::bridge::BridgeContext,
    ) -> Result<crate::bridge::ChatResponse, crate::bridge::BridgeError> {
        Err(crate::bridge::BridgeError::Unsupported(
            "stream-only fixture".into(),
        ))
    }

    async fn chat_stream(
        &self,
        req: &crate::bridge::ChatFormat,
        ctx: &crate::bridge::BridgeContext,
    ) -> Result<crate::bridge::ChatChunkStream, crate::bridge::BridgeError> {
        self.calls.lock().push(req.model.clone());
        if let Some(marker) = req
            .messages
            .iter()
            .map(|m| m.content_str())
            .find(|content| content.starts_with("fixture-slot-"))
        {
            self.loopback_markers.lock().push(marker.to_owned());
            if let Some(gate) = &self.hold_admission {
                if marker.starts_with("fixture-slot-hold-") {
                    gate.acquire()
                        .await
                        .map_err(|_| crate::bridge::BridgeError::StreamAborted)?
                        .forget();
                }
            }
        }
        if req.model == PRIMARY {
            return Err(crate::bridge::BridgeError::upstream_status(
                503,
                "synthetic upstream overloaded",
            ));
        }
        if self.mounted_magpie && !(self.reject_magpie_reply && req.model == BACKUP) {
            return magpie::fixture_stream(&req.model).await.map_err(|error| {
                eprintln!("offline Magpie fixture rejected reply: {error:#}");
                crate::bridge::BridgeError::StreamAborted
            });
        }
        #[cfg(feature = "experimental-plugin-trial")]
        if self.mounted_worker {
            use futures::StreamExt;
            let summary = crate::plugin_trial::run_mounted_fixture_child()
                .await
                .map_err(|_| crate::bridge::BridgeError::StreamAborted)?;
            let stream = crate::bridge::Bridge::chat_stream(&self.success, req, ctx).await?;
            return Ok(stream
                .map(move |item| {
                    item.map(|mut chunk| {
                        if chunk.delta.content.is_some() {
                            chunk.delta.content = Some(summary.output.into());
                        }
                        chunk
                    })
                })
                .boxed());
        }
        let stream = crate::bridge::Bridge::chat_stream(&self.success, req, ctx).await?;
        if req.model == INTERRUPTED_PRIMARY {
            use futures::{stream as streams, StreamExt};
            return Ok(stream
                .take(1)
                .chain(streams::iter([Err(
                    crate::bridge::BridgeError::StreamAborted,
                )]))
                .boxed());
        }
        Ok(stream)
    }
}

fn provision_route(
    state: &AppState,
    model: &str,
) -> anyhow::Result<(Arc<OrderedBridge>, String, String)> {
    let bridge = Arc::new(OrderedBridge::default());
    let (user_id, auth) = provision_with_bridge(state, model, bridge.clone())?;
    Ok((bridge, user_id, auth))
}

fn provision_with_bridge(
    state: &AppState,
    model: &str,
    bridge: Arc<OrderedBridge>,
) -> anyhow::Result<(String, String)> {
    let reject_magpie_reply = bridge.reject_magpie_reply;
    state.hub.register_specialized("cloudflare", bridge);
    let interrupted = model == INTERRUPTED_MODEL;
    let candidates: &[(&str, &str, i64)] = if model == FAILOVER_MODEL {
        &[
            ("synthetic-primary", PRIMARY, 200),
            ("synthetic-backup", BACKUP, 100),
        ]
    } else if interrupted {
        &[
            ("synthetic-interrupt-primary", INTERRUPTED_PRIMARY, 200),
            ("synthetic-interrupt-backup", INTERRUPTED_BACKUP, 100),
        ]
    } else if reject_magpie_reply {
        &[
            ("synthetic-gateway-channel", MODEL, 200),
            ("synthetic-magpie-backup", BACKUP, 100),
        ]
    } else {
        &[("synthetic-gateway-channel", MODEL, 100)]
    };
    for (id, upstream, priority) in candidates {
        let failure_policy = if reject_magpie_reply && *upstream == MODEL {
            "request_only"
        } else {
            "inherit"
        };
        let channel: crate::channel::Channel = serde_json::from_value(json!({
            "id":id,"name":id,"channel_type":"cloudflare","models":[model],
            "model_mapping":{(model):upstream},"priority":priority,"failure_policy":failure_policy
        }))?;
        state.channel_store.add(channel)?;
    }
    state
        .pricing_store
        .upsert_price(crate::pricing::ModelPrice::new(model, 5000.0, 10000.0))?;
    let email = format!("{model}@example.test");
    let user = state.user_store.create(
        &email,
        "Fixture-Pass-Long-123",
        crate::user::Role::User,
        STARTING_QUOTA,
    )?;
    let key = state
        .api_key_store
        .generate_with_options(crate::api::auth::CreateApiKeyOptions {
            name: "synthetic-fixture".into(),
            user_id: Some(user.id.clone()),
            group: "default".into(),
            allowed_models: Some(vec![model.into()]),
            allowed_providers: None,
            allowed_accounts: None,
            allowed_routing_groups: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            provider_list_mode: String::new(),
            account_list_mode: String::new(),
            routing_group_list_mode: String::new(),
            model_list_mode: String::new(),
            custom_key: None,
        })?;
    Ok((user.id, format!("Bearer {}", key.key)))
}

async fn verify_route(
    state: AppState,
    config: &crate::config::AppConfig,
    model: &str,
) -> anyhow::Result<()> {
    let (bridge, user_id, auth) = provision_route(&state, model)?;
    verify_provisioned_route(
        state,
        config,
        model,
        bridge,
        user_id,
        auth,
        FixtureExpectation {
            text: "fixture reply",
            usage: None,
            rust_calls: 1,
        },
    )
    .await
}

struct FixtureExpectation {
    text: &'static str,
    usage: Option<(u64, u64, u64)>,
    rust_calls: usize,
}

async fn verify_provisioned_route(
    state: AppState,
    config: &crate::config::AppConfig,
    model: &str,
    bridge: Arc<OrderedBridge>,
    user_id: String,
    auth: String,
    expected_fixture: FixtureExpectation,
) -> anyhow::Result<()> {
    let interrupted = model == INTERRUPTED_MODEL;
    let router = build_router(state.clone(), config);
    let models = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/models")
                .header("authorization", auth.as_str())
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(models.status(), StatusCode::OK);
    let catalog: Value = serde_json::from_slice(&to_bytes(models.into_body(), 256 * 1024).await?)?;
    assert!(
        catalog["data"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["id"] == model)),
        "{catalog}"
    );

    let mut body = json!({"model":model,"stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Fixture"}]});
    if expected_fixture.usage.is_some() {
        body["stream_options"] = json!({"include_usage": true});
    }
    let response = router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/v1/chat/completions")
                .header("authorization", auth.as_str())
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream")));
    let body = to_bytes(response.into_body(), 256 * 1024).await?;
    let wire = std::str::from_utf8(&body)?;
    let (mut content_count, mut stop_count, mut done_count, mut error_count) = (0, 0, 0, 0);
    let mut expected_usage_count = 0;
    for line in wire
        .lines()
        .filter_map(|line| line.strip_prefix("data:").map(str::trim))
    {
        // On error, the existing completion hook yields an empty SSE data
        // frame after settlement, rather than a normal [DONE] frame.
        if line.is_empty() {
            assert!(interrupted && error_count == 1 && done_count == 0, "{wire}");
            continue;
        }
        if line == "[DONE]" {
            done_count += 1;
            continue;
        }
        assert_eq!(done_count, 0, "data after [DONE]: {wire}");
        let chunk: Value = serde_json::from_str(line)?;
        if let Some(error) = chunk.get("error") {
            assert!(interrupted, "{chunk}");
            assert_eq!(
                content_count, 1,
                "error must follow one content chunk: {wire}"
            );
            assert_eq!(error["type"], "stream_aborted");
            assert_eq!(error["code"], "stream_aborted");
            error_count += 1;
            continue;
        }
        assert_eq!(error_count, 0, "data after interruption: {wire}");
        if let Some(text) = chunk["choices"][0]["delta"]["content"]
            .as_str()
            .filter(|text| !text.is_empty())
        {
            if expected_fixture.usage.is_some() {
                assert_eq!(text, expected_fixture.text, "{wire}");
            }
            content_count += usize::from(text == expected_fixture.text);
        }
        stop_count += usize::from(chunk["choices"][0]["finish_reason"] == "stop");
        if let Some((prompt, completion, total)) = expected_fixture.usage {
            if let Some(usage) = chunk.get("usage").filter(|usage| !usage.is_null()) {
                assert_eq!(usage["prompt_tokens"], prompt, "{wire}");
                assert_eq!(usage["completion_tokens"], completion, "{wire}");
                assert_eq!(usage["total_tokens"], total, "{wire}");
                expected_usage_count += 1;
            }
        }
    }
    if interrupted {
        assert_eq!(
            (content_count, stop_count, done_count, error_count),
            (1, 0, 0, 1),
            "{wire}"
        );
        assert_eq!(
            wire.lines().filter(|line| *line == "event: error").count(),
            1,
            "{wire}"
        );
    } else {
        assert_eq!(
            (content_count, stop_count, done_count, error_count),
            (1, 1, 1, 0),
            "{wire}"
        );
    }
    if expected_fixture.usage.is_some() {
        assert_eq!(
            expected_usage_count, 1,
            "usage must come from one synthetic terminal"
        );
    }
    let expected: &[&str] = if model == FAILOVER_MODEL {
        &[PRIMARY, BACKUP]
    } else if interrupted {
        &[INTERRUPTED_PRIMARY]
    } else {
        &[MODEL]
    };
    assert_eq!(
        bridge
            .calls
            .lock()
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(bridge.success.calls(), expected_fixture.rust_calls);

    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let reopened = Arc::new(crate::storage::FileStore::open(dir)?);
    let persisted = crate::user::UserStore::new(reopened);
    persisted.load()?;
    let page = serde_json::to_value(
        persisted
            .wallet_ledger_page(&user_id, 100, None)?
            .expect("fixture ledger"),
    )?;
    let usage: Vec<_> = page["entries"]
        .as_array()
        .expect("ledger rows")
        .iter()
        .filter(|row| row["kind"] == "wallet_usage")
        .collect();
    assert_eq!(usage.len(), 1, "{page}");
    let delta: i64 = usage[0]["delta_quota"]
        .as_str()
        .expect("quota delta")
        .parse()?;
    assert!(delta < 0, "{page}");
    assert_eq!(
        page["book_balance_quota"],
        (STARTING_QUOTA + delta).to_string(),
        "{page}"
    );
    assert_eq!(page["reserved_quota"], "0", "{page}");
    Ok(())
}

pub(super) async fn exercise_loopback(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    use std::net::{Ipv4Addr, SocketAddr};
    use tokio::net::{TcpListener, TcpStream};
    const COUNT: usize = 256;
    assert!(state.channel_store.list().is_empty());
    let (bridge, user_id, auth) = provision_route(&state, MODEL)?;
    let router = build_router(state, config);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let (stop, graceful) = tokio::sync::oneshot::channel::<()>();
    let mut server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = graceful.await;
        })
        .await
    });
    let outcome = async {
        let io = hyper_util::rt::TokioIo::new(TcpStream::connect(addr).await?);
        let (mut sender, connection) = hyper::client::conn::http1::handshake(io).await?;
        // JoinSet aborts the connection if this request loop is cancelled.
        let mut tasks = tokio::task::JoinSet::new();
        tasks.spawn(connection);
        for i in 0..COUNT {
            let message = format!("fixture-slot-{i:03}");
            let request = Request::post("/v1/chat/completions")
                .header("host", addr.to_string())
                .header("authorization", auth.as_str())
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "model":MODEL, "stream":true, "max_tokens":32,
                        "messages":[{"role":"user","content":message}],
                    })
                    .to_string(),
                ))?;
            sender.ready().await?;
            let response = sender.send_request(request).await?;
            assert_eq!(response.version(), axum::http::Version::HTTP_11);
            assert_eq!(response.status(), StatusCode::OK, "fixture slot {i} failed");
            assert!(response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.starts_with("text/event-stream")));
            let body = to_bytes(Body::new(response.into_body()), 256 * 1024).await?;
            let wire = std::str::from_utf8(&body)?;
            let (mut content, mut stop, mut done) = (0, 0, 0);
            assert!(!wire.lines().any(|line| line == "event: error"));
            for data in wire
                .lines()
                .filter_map(|line| line.strip_prefix("data:").map(str::trim))
            {
                assert_ne!(data, "", "unexpected empty SSE frame");
                assert_eq!(done, 0, "data after [DONE]");
                if data == "[DONE]" {
                    done += 1;
                    continue;
                }
                let chunk: Value = serde_json::from_str(data)?;
                assert!(chunk.get("error").is_none());
                let choice = &chunk["choices"][0];
                if let Some(value) = choice["delta"]["content"].as_str() {
                    if !value.is_empty() {
                        assert_eq!(value, "fixture reply");
                        content += 1;
                    }
                }
                stop += usize::from(choice["finish_reason"] == "stop");
            }
            assert_eq!((content, stop, done), (1, 1, 1), "fixture slot {i}");
        }
        drop(sender);
        tasks.shutdown().await;
        Ok::<_, anyhow::Error>(())
    };
    let outcome = tokio::time::timeout(Duration::from_secs(35), outcome).await;
    let _ = stop.send(());
    let shutdown = tokio::time::timeout(Duration::from_secs(2), &mut server).await;
    if shutdown.is_err() {
        server.abort();
        let _ = server.await;
    }
    outcome??;
    shutdown???;

    assert_eq!(bridge.success.calls(), COUNT);
    assert_eq!(
        bridge.calls.lock().as_slice(),
        vec![MODEL.to_owned(); COUNT]
    );
    assert_eq!(
        bridge.loopback_markers.lock().as_slice(),
        (0..COUNT)
            .map(|i| format!("fixture-slot-{i:03}"))
            .collect::<Vec<_>>(),
    );
    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let persisted = crate::user::UserStore::new(Arc::new(crate::storage::FileStore::open(dir)?));
    persisted.load()?;
    let mut cursor = None;
    let mut total: i128 = 0;
    let mut ids = std::collections::HashSet::new();
    let mut finished = false;
    for _ in 0..8 {
        let snapshot = serde_json::to_value(
            persisted
                .wallet_ledger_page(&user_id, 100, cursor)?
                .expect("fixture ledger"),
        )?;
        for row in snapshot["entries"].as_array().expect("typed ledger") {
            if row["kind"] != "wallet_usage" {
                continue;
            }
            assert!(ids.insert(row["id"].as_str().expect("usage row ID").to_owned()));
            let delta = row["delta_quota"]
                .as_str()
                .expect("usage quota delta")
                .parse::<i128>()?;
            assert!(delta < 0);
            total = total.checked_add(delta).expect("wallet delta overflow");
        }
        assert_eq!(snapshot["reserved_quota"], "0");
        assert_eq!(snapshot["reconciliation"], "matched");
        assert_eq!(snapshot["truncated"], false);
        if let Some(next) = snapshot["next_cursor"].as_str() {
            let next: u64 = next
                .strip_prefix("v1-")
                .expect("ledger cursor version")
                .parse()?;
            assert!(cursor.is_none_or(|before| next < before));
            cursor = Some(next);
        } else {
            assert_eq!(
                snapshot["book_balance_quota"],
                (i128::from(STARTING_QUOTA) + total).to_string()
            );
            finished = true;
            break;
        }
    }
    assert!(finished, "ledger pagination did not complete");
    assert_eq!(ids.len(), COUNT);
    Ok(())
}

async fn verify_package_receipts(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    const RECEIPTS: &str = "/api/plugins/package/receipts";
    const INSPECT: &str = "/api/plugins/package/inspect";
    let router = build_router(state.clone(), config);
    let sessions = crate::api::auth::SessionStore::new(&config.admin.session_secret, 1);
    let admin = state.user_store.create(
        "receipt-admin@example.test",
        "Fixture-Pass-Long-321",
        crate::user::Role::Admin,
        0,
    )?;
    let ordinary = state.user_store.create(
        "receipt-user@example.test",
        "Fixture-Pass-Long-321",
        crate::user::Role::User,
        0,
    )?;
    let auth = format!("Bearer {}", sessions.create_session(&admin.email).token);
    let ordinary = format!("Bearer {}", sessions.create_session(&ordinary.email).token);
    #[cfg(feature = "experimental-plugin-trial")]
    {
        let second = format!("Bearer {}", sessions.create_session(&admin.email).token);
        crate::plugin_trial::codearts_controller_fixture::exercise(
            state.clone(),
            &auth,
            &second,
            &ordinary,
        )
        .await?;
    }
    let unread = Body::from_stream(futures::stream::poll_fn(
        |_| -> std::task::Poll<Option<Result<axum::body::Bytes, std::io::Error>>> {
            panic!("unauthorized upload body was polled")
        },
    ));
    let denied = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(RECEIPTS)
                .header("authorization", ordinary.as_str())
                .header("content-type", "application/zip")
                .body(unread)?,
        )
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    receipt_request(
        &router,
        &ordinary,
        "GET",
        RECEIPTS,
        None,
        StatusCode::FORBIDDEN,
    )
    .await?;
    let bytes = receipt_fixture(b"")?;
    let hash = hex::encode(Sha256::digest(&bytes));
    verify_source_match(&router, &auth, &ordinary, &bytes, &hash).await?;
    let inspect = receipt_request(
        &router,
        &auth,
        "POST",
        INSPECT,
        Some((&bytes, &hash)),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(inspect["data"]["inspection"]["layout"], "recognized");
    assert_eq!(
        receipt_request(&router, &auth, "GET", RECEIPTS, None, StatusCode::OK).await?["data"]
            ["receipts"],
        json!([])
    );
    let first = receipt_request(
        &router,
        &auth,
        "POST",
        RECEIPTS,
        Some((&bytes, &hash)),
        StatusCode::OK,
    )
    .await?;
    let record = &first["data"]["receipt"];
    assert_eq!(record["state"], "inspected_pending");
    assert_eq!(record["sha256"], hash);
    assert_eq!(record["expected_digest_matched"], true);
    assert_eq!(first["data"]["authorization"], "not_granted");
    assert_eq!(first["data"]["publisher_signature"], "not_checked");
    for field in [
        "private-location.wasm",
        "raw-fixture-material",
        "runtime_ready",
    ] {
        assert!(!first.to_string().contains(field), "{first}");
    }
    assert_eq!(
        receipt_request(
            &router,
            &auth,
            "POST",
            RECEIPTS,
            Some((&bytes, &hash)),
            StatusCode::OK
        )
        .await?,
        first
    );
    receipt_request(
        &router,
        &auth,
        "POST",
        RECEIPTS,
        Some((&bytes, &"0".repeat(64))),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await?;
    let other = receipt_fixture(b"another-artifact")?;
    let other_hash = hex::encode(Sha256::digest(&other));
    receipt_request(
        &router,
        &auth,
        "POST",
        RECEIPTS,
        Some((&other, &other_hash)),
        StatusCode::CONFLICT,
    )
    .await?;
    assert_eq!(
        receipt_request(&router, &auth, "GET", RECEIPTS, None, StatusCode::OK).await?["data"]
            ["receipts"],
        json!([record])
    );
    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let reopened = crate::storage::FileStore::open(dir)?;
    assert_eq!(
        serde_json::to_value(crate::plugin_package::receipts::list(&reopened)?)?,
        json!([record])
    );
    Ok(())
}

async fn verify_source_match(
    router: &axum::Router,
    admin: &str,
    ordinary: &str,
    archive: &[u8],
    digest: &str,
) -> anyhow::Result<()> {
    use sha2::{Digest, Sha256};
    const URL: &str = "/api/plugins/package/source-match";
    const LOCKS: &str = "/api/plugins/package/source-locks";
    const EVIDENCE: &str = "/api/plugins/previews/codearts/evidence";
    receipt_request(
        router,
        ordinary,
        "GET",
        EVIDENCE,
        None,
        StatusCode::FORBIDDEN,
    )
    .await?;
    assert_eq!(
        receipt_request(router, admin, "GET", EVIDENCE, None, StatusCode::OK).await?["data"],
        json!({
            "id": "agent2api-wasm-codearts", "version": "0.1.0-beta.1",
            "status": "missing_source_lock"
        })
    );
    const CONTENT_TYPE: &str = "multipart/form-data; boundary=aigx-source-fixture";
    let request = |path: &str, auth: &str, pin: &str| {
        Request::post(path)
            .header("authorization", auth)
            .header("content-type", CONTENT_TYPE)
            .header("x-plugin-catalog-sha256", pin)
            .header("x-plugin-id", "receipt-fixture")
            .header("x-plugin-version", "1.0.0")
    };
    let catalog = serde_json::to_vec(&json!({"schemaVersion":2,"plugins":[{
        "id":"receipt-fixture","category":"agent","version":"1.0.0",
        "asset":{"size":archive.len(),"sha256":digest,"target":"wasm32-unknown-unknown",
                 "url":"https://plugins.example.test/provider.zip"},
    }]}))?;
    let pin = hex::encode(Sha256::digest(&catalog));
    let unread = Body::from_stream(futures::stream::poll_fn(
        |_| -> std::task::Poll<Option<Result<axum::body::Bytes, std::io::Error>>> {
            panic!("unauthorized source upload body was polled")
        },
    ));
    let denied = router
        .clone()
        .oneshot(request(LOCKS, ordinary, &pin).body(unread)?)
        .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let upload = |catalog: &[u8]| -> Body {
        let mut bytes = b"--aigx-source-fixture\r\nContent-Disposition: form-data; name=\"catalog\"; filename=\"catalog.json\"\r\nContent-Type: application/json\r\n\r\n".to_vec();
        bytes.extend_from_slice(catalog);
        bytes.extend_from_slice(b"\r\n--aigx-source-fixture\r\nContent-Disposition: form-data; name=\"package\"; filename=\"provider.zip\"\r\nContent-Type: application/zip\r\n\r\n");
        bytes.extend_from_slice(archive);
        bytes.extend_from_slice(b"\r\n--aigx-source-fixture--\r\n");
        Body::from(bytes)
    };
    let wrong_pin = router
        .clone()
        .oneshot(request(LOCKS, admin, &"0".repeat(64)).body(upload(&catalog))?)
        .await?;
    assert_eq!(wrong_pin.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let good = router
        .clone()
        .oneshot(request(URL, admin, &pin).body(upload(&catalog))?)
        .await?;
    let status = good.status();
    let raw = to_bytes(good.into_body(), 256 * 1024).await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&raw));
    let response: Value = serde_json::from_slice(&raw)?;
    let data = &response["data"];
    assert_eq!(data["mode"], "offline_catalog_consistency");
    assert_eq!(data["authorization"], "not_granted");
    assert_eq!(data["publisher_signature"], "not_checked");
    assert_eq!(data["runtime_compatibility"], "not_checked");
    assert_eq!(data["matched"]["archive_sha256"], digest);
    assert_eq!(data["matched"]["catalog_sha256"], pin);
    assert_eq!(data["matched"]["archive_bytes"], archive.len() as u64);
    assert!(!data.to_string().contains("example.test"));
    receipt_request(router, ordinary, "GET", LOCKS, None, StatusCode::FORBIDDEN).await?;
    assert_eq!(
        receipt_request(router, admin, "GET", LOCKS, None, StatusCode::OK).await?["data"]["locks"],
        json!([])
    );
    for _ in 0..2 {
        let locked = router
            .clone()
            .oneshot(request(LOCKS, admin, &pin).body(upload(&catalog))?)
            .await?;
        let status = locked.status();
        let raw = to_bytes(locked.into_body(), 256 * 1024).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&raw));
        let payload: Value = serde_json::from_slice(&raw)?;
        assert_eq!(payload["data"]["authorization"], "not_granted");
        assert_eq!(payload["data"]["lock"], data["matched"]);
    }
    let mut changed = catalog.clone();
    changed.push(b'\n');
    let changed_pin = hex::encode(Sha256::digest(&changed));
    let conflict = router
        .clone()
        .oneshot(request(LOCKS, admin, &changed_pin).body(upload(&changed))?)
        .await?;
    assert_eq!(conflict.status(), StatusCode::CONFLICT);
    assert_eq!(
        receipt_request(router, admin, "GET", LOCKS, None, StatusCode::OK).await?["data"]["locks"],
        json!([data["matched"]])
    );
    Ok(())
}

async fn receipt_request(
    router: &axum::Router,
    auth: &str,
    method: &str,
    path: &str,
    upload: Option<(&[u8], &str)>,
    status: StatusCode,
) -> anyhow::Result<Value> {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", auth);
    let body = if let Some((bytes, hash)) = upload {
        req = req
            .header("content-type", "application/zip")
            .header("x-plugin-sha256", hash);
        Body::from(bytes.to_vec())
    } else {
        Body::empty()
    };
    let response = router.clone().oneshot(req.body(body)?).await?;
    let actual = response.status();
    let bytes = to_bytes(response.into_body(), 256 * 1024).await?;
    assert_eq!(
        actual,
        status,
        "{method} {path}: {}",
        String::from_utf8_lossy(&bytes)
    );
    Ok(serde_json::from_slice(&bytes)?)
}

fn receipt_fixture(extra: &[u8]) -> anyhow::Result<Vec<u8>> {
    use std::io::{Cursor, Write};
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let opt = zip::write::SimpleFileOptions::default();
    zip.start_file("pack.json", opt)?;
    zip.write_all(br#"{"id":"receipt-fixture","version":"1.0.0","protocol":1,"providers":[{"id":"fixture"}],"entry":{"wasm32-unknown-unknown":"private-location.wasm"}}"#)?;
    zip.start_file("wasm.json", opt)?;
    zip.write_all(br#"{"abi":1,"requires":[],"origins":[],"ignored":"raw-fixture-material"}"#)?;
    zip.start_file("private-location.wasm", opt)?;
    zip.write_all(b"\0asm\x01\0\0\0")?;
    zip.write_all(extra)?;
    Ok(zip.finish()?.into_inner())
}
