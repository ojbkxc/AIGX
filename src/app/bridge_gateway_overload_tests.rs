//! Fixed overload behavior, not a load generator or a production setting.
use super::*;
use std::net::{Ipv4Addr, SocketAddr};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinSet,
};

const HELD: usize = 4;
const REJECTED: usize = 8;
const RECOVERY: &str = "fixture-slot-recovery";

pub(super) type Sender = hyper::client::conn::http1::SendRequest<Body>;
pub(super) type Connection =
    hyper::client::conn::http1::Connection<hyper_util::rt::TokioIo<TcpStream>, Body>;
pub(super) type Wire = (StatusCode, axum::http::HeaderMap, bytes::Bytes);

pub(super) async fn connect(addr: SocketAddr) -> anyhow::Result<(Sender, Connection)> {
    let io = hyper_util::rt::TokioIo::new(TcpStream::connect(addr).await?);
    Ok(hyper::client::conn::http1::handshake(io).await?)
}

pub(super) async fn one(addr: SocketAddr, auth: &str, marker: &str) -> anyhow::Result<Wire> {
    one_with_sequence(addr, auth, marker, None).await
}

pub(super) async fn one_with_sequence(
    addr: SocketAddr,
    auth: &str,
    marker: &str,
    sequence: Option<usize>,
) -> anyhow::Result<Wire> {
    let (mut sender, connection) = connect(addr).await?;
    let mut tasks = JoinSet::new();
    tasks.spawn(connection);
    let result = request_on(&mut sender, addr, auth, marker, sequence).await;
    drop(sender);
    tasks.shutdown().await;
    result
}

pub(super) async fn request_on(
    sender: &mut Sender,
    addr: SocketAddr,
    auth: &str,
    marker: &str,
    sequence: Option<usize>,
) -> anyhow::Result<Wire> {
    let mut request = Request::post("/v1/chat/completions")
        .header("host", addr.to_string())
        .header("authorization", auth)
        .header("content-type", "application/json");
    if let Some(sequence) = sequence {
        request = request.header(super::paced::SEQUENCE_HEADER, sequence.to_string());
    }
    let message = request.body(Body::from(
        json!({
            "model":MODEL,"stream":true,"max_tokens":32,
            "messages":[{"role":"user","content":marker}]
        })
        .to_string(),
    ))?;
    exchange(sender, message).await
}

pub(super) async fn exchange(sender: &mut Sender, message: Request<Body>) -> anyhow::Result<Wire> {
    sender.ready().await?;
    let response = sender.send_request(message).await?;
    assert_eq!(response.version(), axum::http::Version::HTTP_11);
    let (parts, body) = response.into_parts();
    let body = to_bytes(Body::new(body), 256 * 1024).await?;
    Ok((parts.status, parts.headers, body))
}

pub(super) fn terminal(
    stream: (StatusCode, axum::http::HeaderMap, bytes::Bytes),
) -> anyhow::Result<()> {
    let (status, headers, body) = stream;
    assert_eq!(status, StatusCode::OK);
    assert!(headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/event-stream")));
    let mut content = 0;
    let mut stop = 0;
    let mut done = 0;
    for data in std::str::from_utf8(&body)?
        .lines()
        .filter_map(|line| line.strip_prefix("data:").map(str::trim))
    {
        assert_eq!(done, 0, "extra data after terminal");
        if data == "[DONE]" {
            done += 1;
            continue;
        }
        let chunk: Value = serde_json::from_str(data)?;
        assert!(chunk.get("error").is_none());
        if let Some(value) = chunk["choices"][0]["delta"]["content"].as_str() {
            if !value.is_empty() {
                assert_eq!(value, "fixture reply");
                content += 1;
            }
        }
        stop += usize::from(chunk["choices"][0]["finish_reason"] == "stop");
    }
    assert_eq!((content, stop, done), (1, 1, 1));
    Ok(())
}

pub(crate) async fn exercise(
    state: AppState,
    config: &crate::config::AppConfig,
) -> anyhow::Result<()> {
    assert!(state.channel_store.list().is_empty());
    // Valid only for this isolated subprocess; never touch a live capacity setting.
    require_network_isolation()?;
    let settings = crate::runtime_capacity::CapacitySettings {
        mode: crate::runtime_capacity::CapacityMode::Manual,
        max_conversations: HELD,
        ..crate::runtime_capacity::current_settings()
    };
    crate::runtime_capacity::install_settings(settings);
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let bridge = Arc::new(OrderedBridge {
        hold_admission: Some(gate.clone()),
        ..Default::default()
    });
    let (user_id, auth) = provision_with_bridge(&state, MODEL, bridge.clone())?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let router = build_router(state, config);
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

    let observed = tokio::time::timeout(Duration::from_secs(12), async {
        let mut admitted = JoinSet::new();
        for idx in 0..HELD {
            let auth = auth.clone();
            admitted
                .spawn(async move { one(addr, &auth, &format!("fixture-slot-hold-{idx}")).await });
        }
        while bridge.loopback_markers.lock().len() < HELD {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(bridge.loopback_markers.lock().len(), HELD);
        assert_eq!(bridge.success.calls(), 0);
        let mut rejected = JoinSet::new();
        for idx in 0..REJECTED {
            let auth = auth.clone();
            rejected.spawn(
                async move { one(addr, &auth, &format!("fixture-slot-excess-{idx}")).await },
            );
        }
        for _ in 0..REJECTED {
            let (status, headers, body) =
                rejected.join_next().await.expect("fixed reject count")??;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(
                headers.get("retry-after").and_then(|v| v.to_str().ok()),
                Some("1")
            );
            let payload: Value = serde_json::from_slice(&body)?;
            assert_eq!(payload["error"]["type"], "gateway_busy");
            assert_eq!(payload["error"]["code"], "gateway_busy");
        }
        assert_eq!(bridge.calls.lock().len(), HELD);
        assert_eq!(bridge.success.calls(), 0);
        gate.add_permits(HELD);
        for _ in 0..HELD {
            terminal(
                admitted
                    .join_next()
                    .await
                    .expect("fixed admitted count")??,
            )?;
        }
        terminal(one(addr, &auth, RECOVERY).await?)?;
        Ok::<_, anyhow::Error>(())
    })
    .await;

    let _ = stop.send(());
    let shutdown = tokio::time::timeout(Duration::from_secs(2), &mut server).await;
    if shutdown.is_err() {
        server.abort();
        let _ = server.await;
    }
    observed??;
    shutdown???;

    let mut seen = bridge.loopback_markers.lock().clone();
    seen.sort_unstable();
    let mut expected = (0..HELD)
        .map(|i| format!("fixture-slot-hold-{i}"))
        .collect::<Vec<_>>();
    expected.push(RECOVERY.into());
    expected.sort_unstable();
    assert_eq!(seen, expected);
    assert_eq!(bridge.calls.lock().len(), HELD + 1);
    assert_eq!(bridge.success.calls(), HELD + 1);

    let dir = crate::config::expand_path(&config.server.data_dir).join("data");
    let reopened = Arc::new(crate::storage::FileStore::open(dir)?);
    let persisted = crate::user::UserStore::new(reopened);
    persisted.load()?;
    let snapshot = serde_json::to_value(
        persisted
            .wallet_ledger_page(&user_id, 100, None)?
            .expect("fixture wallet"),
    )?;
    let entries = snapshot["entries"]
        .as_array()
        .expect("wallet journal entries");
    let mut ids = std::collections::HashSet::new();
    let mut debit = 0_i128;
    for row in entries
        .iter()
        .filter(|entry| entry["kind"] == "wallet_usage")
    {
        assert!(ids.insert(row["id"].as_str().expect("usage row ID")));
        let delta = row["delta_quota"]
            .as_str()
            .expect("usage quota delta")
            .parse::<i128>()?;
        assert!(delta < 0);
        debit = debit.checked_add(delta).expect("wallet delta overflow");
    }
    assert_eq!(ids.len(), HELD + 1);
    assert_eq!(
        snapshot["book_balance_quota"],
        (i128::from(STARTING_QUOTA) + debit).to_string()
    );
    assert_eq!(snapshot["reserved_quota"], "0");
    assert_eq!(snapshot["reconciliation"], "matched");
    assert_eq!(snapshot["truncated"], false);
    assert!(snapshot["next_cursor"].is_null());
    Ok(())
}
