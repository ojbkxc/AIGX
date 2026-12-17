//! Paired-size, isolated localhost observation. No 10k/s or production claim.
use super::*;
use std::{
    collections::HashSet,
    net::{Ipv4Addr, SocketAddr},
    sync::{atomic::AtomicUsize, OnceLock},
};
use tokio::{net::TcpListener, task::JoinSet};

pub(crate) static WARM: AtomicBool = AtomicBool::new(false);
pub(crate) static PLANNED: AtomicUsize = AtomicUsize::new(0);
const MAX_INFLIGHT: usize = 32;
const WINDOW_US: u64 = 1_000_000;
const PREFIX: &str = "fixture-slot-paced-";

pub(super) const SEQUENCE_HEADER: &str = "x-aigx-fixture-paced-sequence";

struct Arrivals {
    start: OnceLock<Instant>,
    first: Vec<OnceLock<Duration>>,
    invalid: AtomicUsize,
    duplicates: AtomicUsize,
}

impl Arrivals {
    fn new(width: usize) -> Self {
        Self {
            start: OnceLock::new(),
            first: (0..width).map(|_| OnceLock::new()).collect(),
            invalid: AtomicUsize::new(0),
            duplicates: AtomicUsize::new(0),
        }
    }

    fn record(&self, request: &Request<Body>) {
        if request.uri().path() != "/v1/chat/completions" {
            return;
        }
        let at = Instant::now();
        let values = request.headers().get_all(SEQUENCE_HEADER);
        let mut sequences = values.iter();
        let first = sequences
            .next()
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok())
            .and_then(|id| self.first.get(id));
        match (self.start.get(), first, sequences.next()) {
            (Some(start), Some(first), None) if at >= *start => {
                if first.set(at.duration_since(*start)).is_err() {
                    self.duplicates.fetch_add(1, Ordering::Relaxed);
                }
            }
            _ => {
                self.invalid.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

#[derive(Default)]
struct Results {
    attempted_ids: HashSet<usize>,
    response_ids: HashSet<usize>,
    driver_missed: usize,
    inflight_overflow: usize,
    transport_errors: usize,
    other_http: usize,
    rejected: usize,
    complete: HashSet<String>,
    complete_us: Vec<u64>,
    reused_attempts: usize,
}

type Wire = (StatusCode, axum::http::HeaderMap, bytes::Bytes);
type Attempt = (usize, String, u64, anyhow::Result<Wire>);

impl Results {
    fn add(&mut self, (sequence, id, us, result): Attempt) -> anyhow::Result<()> {
        if result.is_ok() {
            assert!(self.response_ids.insert(sequence));
        }
        match result {
            Err(_) => self.transport_errors += 1,
            Ok(wire) if wire.0 == StatusCode::OK => {
                overload::terminal(wire)?;
                assert!(self.complete.insert(id));
                self.complete_us.push(us);
            }
            Ok((status, headers, body)) if status == StatusCode::SERVICE_UNAVAILABLE => {
                let error = serde_json::from_slice::<Value>(&body).ok();
                if headers.get("retry-after").and_then(|v| v.to_str().ok()) == Some("1")
                    && error.is_some_and(|e| {
                        e["error"]["type"] == "gateway_busy" && e["error"]["code"] == "gateway_busy"
                    })
                {
                    self.rejected += 1;
                } else {
                    self.other_http += 1;
                }
            }
            Ok(_) => self.other_http += 1,
        }
        Ok(())
    }
}

async fn paced(
    addr: SocketAddr,
    auth: String,
    width: usize,
    warm: bool,
    arrivals: &Arrivals,
) -> anyhow::Result<Results> {
    let mut connections = JoinSet::new();
    let mut idle = Vec::new();
    if warm {
        for _ in 0..MAX_INFLIGHT {
            let (mut sender, connection) = overload::connect(addr).await?;
            connections.spawn(connection);
            let health = overload::exchange(
                &mut sender,
                Request::get("/livez")
                    .header("host", addr.to_string())
                    .body(Body::empty())?,
            )
            .await?;
            assert_eq!(health.0, StatusCode::OK);
            assert!(!sender.is_closed(), "prewarm socket opened and then closed");
            idle.push(sender);
        }
    }
    let start = Instant::now();
    assert!(arrivals.start.set(start).is_ok());
    let mut next = 0;
    let mut jobs = JoinSet::new();
    let mut report = Results::default();
    loop {
        while let Some(job) = jobs.try_join_next() {
            let (attempt, sender): (Attempt, Option<overload::Sender>) = job?;
            report.add(attempt)?;
            if let Some(sender) = sender {
                idle.push(sender);
            }
        }
        let elapsed = start.elapsed().as_micros() as u64;
        if elapsed >= WINDOW_US {
            report.driver_missed += width - next;
            break;
        }
        let due = (elapsed * width as u64 / WINDOW_US) as usize + 1;
        if due > next {
            report.driver_missed += due - next - 1;
            next = due;
            if jobs.len() == MAX_INFLIGHT || (warm && idle.is_empty()) {
                report.inflight_overflow += 1;
            } else {
                let sequence = due - 1;
                let id = format!("{PREFIX}{sequence:03}");
                let auth = auth.clone();
                let issued = Instant::now();
                assert!(report.attempted_ids.insert(sequence));
                let mut sender = if warm { idle.pop() } else { None };
                if warm {
                    assert!(sender.is_some());
                    report.reused_attempts += 1;
                }
                jobs.spawn(async move {
                    let wire = if let Some(owned) = &mut sender {
                        overload::request_on(owned, addr, &auth, &id, Some(sequence)).await
                    } else {
                        overload::one_with_sequence(addr, &auth, &id, Some(sequence)).await
                    };
                    let ready = sender.filter(|socket| wire.is_ok() && !socket.is_closed());
                    (
                        (sequence, id, issued.elapsed().as_micros() as u64, wire),
                        ready,
                    )
                });
            }
        }
        let due_micros = (WINDOW_US * next as u64).div_ceil(width as u64);
        let next_slot = tokio::time::Instant::from_std(start + Duration::from_micros(due_micros));
        tokio::time::sleep_until(next_slot).await;
    }
    while let Some(job) = jobs.join_next().await {
        let (attempt, sender) = job?;
        report.add(attempt)?;
        if let Some(sender) = sender {
            idle.push(sender);
        }
    }
    if warm {
        assert_eq!(
            idle.len(),
            MAX_INFLIGHT,
            "a warmed socket closed; no silent reconnect"
        );
        assert_eq!(report.reused_attempts, report.attempted_ids.len());
    }
    drop(idle);
    connections.shutdown().await;
    Ok(report)
}

pub(crate) async fn exercise(
    state: AppState,
    config: &crate::config::AppConfig,
    width: usize,
) -> anyhow::Result<()> {
    require_network_isolation()?;
    assert!(matches!(width, 256 | 512));
    assert!(state.channel_store.list().is_empty());
    let (bridge, user, auth) = provision_route(&state, MODEL)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let addr = listener.local_addr()?;
    let arrivals = Arc::new(Arrivals::new(width));
    let server_arrivals = Arc::clone(&arrivals);
    // At the parsed HTTP layer, before gateway admission. Not a TCP arrival time.
    let router = build_router(state, config).layer(axum::middleware::from_fn(
        move |request: Request<Body>, next: axum::middleware::Next| {
            let arrivals = Arc::clone(&server_arrivals);
            async move {
                arrivals.record(&request);
                next.run(request).await
            }
        },
    ));
    let (stop, shutdown) = tokio::sync::oneshot::channel::<()>();
    let mut server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown.await;
        })
        .await
    });
    let warm = WARM.swap(false, Ordering::AcqRel);
    let observed = tokio::time::timeout(
        Duration::from_secs(12),
        paced(addr, auth, width, warm, &arrivals),
    )
    .await;
    let _ = stop.send(());
    let stopped = tokio::time::timeout(Duration::from_secs(2), &mut server).await;
    if stopped.is_err() {
        server.abort();
        let _ = server.await;
    }
    let mut observed = observed??;
    stopped???;

    let attempted = observed.attempted_ids.len();
    let window = Duration::from_micros(WINDOW_US);
    let mut in_window = 0;
    let mut arrived = HashSet::new();
    for (id, first) in arrivals.first.iter().enumerate() {
        if let Some(at) = first.get() {
            arrived.insert(id);
            if *at < window {
                in_window += 1;
            }
        }
    }
    let missing_attempted = observed.attempted_ids.difference(&arrived).count();
    let unexpected = arrived.difference(&observed.attempted_ids).count();
    let missing_response = observed.response_ids.difference(&arrived).count();
    let invalid = arrivals.invalid.load(Ordering::Relaxed);
    let duplicates = arrivals.duplicates.load(Ordering::Relaxed);

    assert_eq!(
        attempted + observed.driver_missed + observed.inflight_overflow,
        width
    );
    assert_eq!(
        attempted,
        observed.complete.len()
            + observed.transport_errors
            + observed.other_http
            + observed.rejected
    );
    let n = observed.complete.len();
    observed.complete_us.sort_unstable();
    let p99 = n
        .checked_sub(1)
        .map(|_| observed.complete_us[(99 * n).div_ceil(100) - 1]);
    println!(
        "synthetic-paced-report {}",
        json!({
            "transport":if warm {"prewarmed_http1_loopback"} else {"fresh_http1_loopback"}, "reused_attempts":observed.reused_attempts, "window_ms":1000, "planned":width,
            "driver_attempted":attempted, "driver_missed":observed.driver_missed,
            "gateway_arrived_in_window":in_window, "gateway_arrived_after_window":arrived.len()-in_window,
            "attempted_without_gateway_arrival":missing_attempted, "unexpected_gateway_arrival_ids":unexpected,
            "response_without_gateway_arrival":missing_response, "invalid_gateway_arrivals":invalid,
            "duplicate_gateway_arrivals":duplicates,
            "local_inflight_overflow":observed.inflight_overflow, "driver_inflight_cap":MAX_INFLIGHT,
            "complete":n, "gateway_busy":observed.rejected, "transport_errors":observed.transport_errors,
            "other_http":observed.other_http, "complete_client_p99_us":p99
        })
    );
    assert_eq!(
        (unexpected, missing_response, invalid, duplicates),
        (0, 0, 0, 0)
    );
    assert!(missing_attempted <= observed.transport_errors);
    assert!(n > 0, "empty completed cohort");
    assert_eq!(
        observed.transport_errors + observed.other_http,
        0,
        "unqualified observation"
    );
    let markers = bridge.loopback_markers.lock();
    let dispatched = markers.iter().cloned().collect::<HashSet<_>>();
    assert_eq!(
        dispatched.len(),
        markers.len(),
        "duplicate upstream dispatch"
    );
    assert_eq!(dispatched, observed.complete, "dispatch evidence mismatch");
    assert_eq!(bridge.success.calls(), n);
    drop(markers);

    let path = crate::config::expand_path(&config.server.data_dir).join("data");
    let persisted = crate::user::UserStore::new(Arc::new(crate::storage::FileStore::open(path)?));
    persisted.load()?;
    let mut cursor = None;
    let mut delta = 0i128;
    let mut ids = HashSet::new();
    for _ in 0..8 {
        let page = serde_json::to_value(
            persisted
                .wallet_ledger_page(&user, 100, cursor)?
                .expect("fixture wallet"),
        )?;
        assert_eq!(page["reserved_quota"], "0");
        assert_eq!(page["truncated"], false);
        for row in page["entries"].as_array().expect("wallet rows") {
            if row["kind"] == "wallet_usage" {
                assert!(ids.insert(row["id"].as_str().expect("entry ID").to_owned()));
                let debit: i128 = row["delta_quota"].as_str().expect("entry delta").parse()?;
                assert!(debit < 0);
                delta = delta.checked_add(debit).expect("balance arithmetic");
            }
        }
        let Some(next) = page["next_cursor"].as_str() else {
            assert_eq!(ids.len(), n);
            assert_eq!(
                page["book_balance_quota"],
                (i128::from(STARTING_QUOTA) + delta).to_string()
            );
            return Ok(());
        };
        let next: u64 = next
            .strip_prefix("v1-")
            .expect("wallet cursor version")
            .parse()?;
        assert!(cursor.is_none_or(|before| next < before));
        cursor = Some(next);
    }
    anyhow::bail!("wallet journal did not drain within the test limit")
}
