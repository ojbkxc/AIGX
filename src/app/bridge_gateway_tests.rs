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
        if req.model == PRIMARY {
            return Err(crate::bridge::BridgeError::upstream_status(
                503,
                "synthetic upstream overloaded",
            ));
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

async fn verify_route(
    state: AppState,
    config: &crate::config::AppConfig,
    model: &str,
) -> anyhow::Result<()> {
    let bridge = Arc::new(OrderedBridge::default());
    state.hub.register_specialized("cloudflare", bridge.clone());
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
    } else {
        &[("synthetic-gateway-channel", MODEL, 100)]
    };
    for (id, upstream, priority) in candidates {
        let channel: crate::channel::Channel = serde_json::from_value(json!({
            "id":id,"name":id,"channel_type":"cloudflare","models":[model],
            "model_mapping":{(model):upstream},"priority":priority,"failure_policy":"inherit"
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
            .is_some_and(|rows| rows.iter().any(|row| row["id"] == model)),
        "{catalog}"
    );

    let response = router.oneshot(Request::builder().method("POST").uri("/v1/chat/completions")
        .header("authorization", auth.as_str()).header("content-type", "application/json")
        .body(Body::from(json!({"model":model,"stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Fixture"}]}).to_string()))?
    ).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream")));
    let body = to_bytes(response.into_body(), 256 * 1024).await?;
    let wire = std::str::from_utf8(&body)?;
    let (mut content_count, mut stop_count, mut done_count, mut error_count) = (0, 0, 0, 0);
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
        content_count += usize::from(chunk["choices"][0]["delta"]["content"] == "fixture reply");
        stop_count += usize::from(chunk["choices"][0]["finish_reason"] == "stop");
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
    assert_eq!(bridge.success.calls(), 1);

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
