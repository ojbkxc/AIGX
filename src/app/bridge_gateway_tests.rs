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

pub(super) static ACTIVE: AtomicBool = AtomicBool::new(false);
const CHILD: &str = "app::bootstrap::bridge_gateway_tests::isolated_gateway_child";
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
    let mut child = Command::new(std::env::current_exe()?)
        .args(["--ignored", "--exact", CHILD, "--nocapture"])
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output)
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(30);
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
        status.success() && captured.contains("synthetic-gateway-fixture-passed"),
        "fixture child failed: {captured}"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "child test: launch isolated_gateway_subprocess only"]
async fn isolated_gateway_child() -> anyhow::Result<()> {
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
    crate::install_rustls_provider_for_tests();
    ACTIVE.store(true, Ordering::Release);
    run().await?;
    anyhow::ensure!(
        !ACTIVE.load(Ordering::Acquire),
        "fixture hook was not reached"
    );
    println!("synthetic-gateway-fixture-passed");
    Ok(())
}

pub(super) async fn exercise(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    let bridge = Arc::new(crate::hub::tests::Fixture::default());
    state.hub.register_specialized("cloudflare", bridge.clone());
    let channel: crate::channel::Channel = serde_json::from_value(json!({
        "id":"synthetic-gateway-channel","name":"Synthetic gateway fixture",
        "channel_type":"cloudflare","models":[MODEL]
    }))?;
    assert!(
        state.channel_store.list().is_empty(),
        "fixture must start without production channels"
    );
    state.channel_store.add(channel)?;
    state
        .pricing_store
        .upsert_price(crate::pricing::ModelPrice::new(MODEL, 5000.0, 10000.0))?;
    let user = state.user_store.create(
        "synthetic-fixture@example.test",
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
            allowed_models: Some(vec![MODEL.into()]),
            allowed_providers: None,
            expires_at: None,
            quota_limit: None,
            ip_limit: None,
            max_concurrent: None,
            custom_key: None,
        })?;
    let router = build_router(state.clone(), config);
    let auth = format!("Bearer {}", key.key);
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
            .is_some_and(|rows| rows.iter().any(|row| row["id"] == MODEL)),
        "{catalog}"
    );

    let response = router.oneshot(Request::builder().method("POST").uri("/v1/chat/completions")
        .header("authorization", auth.as_str()).header("content-type", "application/json")
        .body(Body::from(json!({"model":MODEL,"stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Fixture"}]}).to_string()))?
    ).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream")));
    let body = to_bytes(response.into_body(), 256 * 1024).await?;
    let wire = std::str::from_utf8(&body)?;
    let (mut content_count, mut stop_count, mut done_count) = (0, 0, 0);
    for line in wire
        .lines()
        .filter_map(|line| line.strip_prefix("data:").map(str::trim))
    {
        if line == "[DONE]" {
            done_count += 1;
            continue;
        }
        assert_eq!(done_count, 0, "data after [DONE]: {wire}");
        let chunk: Value = serde_json::from_str(line)?;
        assert!(chunk.get("error").is_none(), "{chunk}");
        content_count += usize::from(chunk["choices"][0]["delta"]["content"] == "fixture reply");
        stop_count += usize::from(chunk["choices"][0]["finish_reason"] == "stop");
    }
    assert_eq!((content_count, stop_count, done_count), (1, 1, 1), "{wire}");
    assert_eq!(bridge.calls(), 1);

    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let reopened = Arc::new(crate::storage::FileStore::open(dir)?);
    let persisted = crate::user::UserStore::new(reopened);
    persisted.load()?;
    let page = serde_json::to_value(
        persisted
            .wallet_ledger_page(&user.id, 100, None)?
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
