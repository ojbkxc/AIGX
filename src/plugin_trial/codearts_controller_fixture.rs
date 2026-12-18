//! Disposable, test-only controller exercise. Never registered in the application router.
use super::codearts_grant::{Book, Error as GrantError, Evidence, WASM_SHA};
use super::grant::Owner;
use crate::{
    api::{admin::common::verify_admin_principal, openai::AppState},
    plugin_package::codearts_preview::{
        read_verified_provider_info_pin, VerifiedPin, ARCHIVE, ARCHIVE_BYTES, ID, TARGET, VERSION,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{
        header::{AUTHORIZATION, CACHE_CONTROL},
        HeaderMap, StatusCode,
    },
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{Notify, Semaphore};
use tower::ServiceExt;

const GRANT: &str = "x-aigx-codearts-grant";
const ISSUE: &str = "/fixture/codearts/grant";
const RUN: &str = "/fixture/codearts/run";
const WAIT: Duration = Duration::from_secs(2);

#[derive(PartialEq, Eq)]
struct Principal {
    user: String,
    session: String,
    expires_at: i64,
}

impl Principal {
    fn owner(&self) -> Owner<'_> {
        Owner {
            user: &self.user,
            session: &self.session,
            expires_at: self.expires_at,
        }
    }
}

fn only_bearer(headers: &HeaderMap) -> Result<HeaderMap, StatusCode> {
    let mut values = headers.get_all(AUTHORIZATION).iter();
    let value = values.next().ok_or(StatusCode::UNAUTHORIZED)?;
    let token = value
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if values.next().is_some() || token.is_empty() || token.bytes().any(|b| b.is_ascii_whitespace())
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let mut clean = HeaderMap::new();
    clean.insert(AUTHORIZATION, value.clone());
    Ok(clean)
}

async fn admin(app: &AppState, clean: &HeaderMap) -> Result<Principal, StatusCode> {
    let (_, user, session, expires_at) =
        verify_admin_principal(app, clean).await.map_err(|e| e.0)?;
    Ok(Principal {
        user,
        session,
        expires_at,
    })
}

async fn require_empty(body: Body) -> Result<(), StatusCode> {
    match tokio::time::timeout(Duration::from_millis(500), to_bytes(body, 1)).await {
        Ok(Ok(body)) if body.is_empty() => Ok(()),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

fn status(error: GrantError) -> StatusCode {
    match error {
        GrantError::Busy => StatusCode::TOO_MANY_REQUESTS,
        GrantError::Missing | GrantError::StaleEvidence => StatusCode::CONFLICT,
        GrantError::Expired => StatusCode::GONE,
    }
}

fn digest(text: &str) -> [u8; 32] {
    let mut out = [0; 32];
    hex::decode_to_slice(text, &mut out).expect("fixture digest");
    out
}

fn evidence(pin: Option<VerifiedPin>) -> Option<Evidence> {
    let p = pin?;
    Evidence::from_verified_records(
        p.id,
        p.version,
        p.target,
        p.catalog_sha256,
        p.archive_sha256,
        p.archive_bytes,
        digest(WASM_SHA),
    )
}

struct Fixture {
    app: AppState,
    book: Book,
    capacity: Arc<Semaphore>,
    // None reads the actual store; Some(...) is an explicitly synthetic scenario.
    test_pin: parking_lot::Mutex<Option<Option<VerifiedPin>>>,
    ready: AtomicBool,
    starts: AtomicUsize,
    started: Notify,
    reaper: Notify,
}

impl Fixture {
    async fn pin(&self) -> Result<Option<VerifiedPin>, StatusCode> {
        let injected = *self.test_pin.lock();
        if let Some(pin) = injected {
            return Ok(pin);
        }
        let store = self.app.alert_store.clone();
        tokio::task::spawn_blocking(move || read_verified_provider_info_pin(&store))
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map(Result::ok)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
    }
}

async fn issue(
    State(state): State<Arc<Fixture>>,
    request: Request,
) -> Result<impl IntoResponse, StatusCode> {
    let clean = only_bearer(request.headers())?;
    let initial = admin(&state.app, &clean).await?;
    if request.headers().contains_key(GRANT) {
        return Err(StatusCode::BAD_REQUEST);
    }
    require_empty(request.into_body()).await?;
    let evidence = evidence(state.pin().await?).ok_or(StatusCode::CONFLICT)?;
    if !state.ready.load(Ordering::Acquire) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let current = admin(&state.app, &clean).await?;
    if current != initial {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let issued = state
        .book
        .issue(&current.owner(), || {
            (!state.app.session_registry.is_revoked(&current.session)).then_some(evidence)
        })
        .map_err(status)?;
    Ok((
        [(CACHE_CONTROL, "no-store")],
        Json(json!({
            "grant":issued.grant,"expires_in_millis":issued.expires_in_millis
        })),
    ))
}

async fn run(
    State(state): State<Arc<Fixture>>,
    request: Request,
) -> Result<impl IntoResponse, StatusCode> {
    let clean = only_bearer(request.headers())?;
    let initial = admin(&state.app, &clean).await?;
    let mut values = request.headers().get_all(GRANT).iter();
    let grant = values
        .next()
        .and_then(|v| v.to_str().ok())
        .ok_or(StatusCode::BAD_REQUEST)?;
    if values.next().is_some() || !super::codearts_grant::is_canonical_grant(grant) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let owned_grant = grant.to_owned();
    require_empty(request.into_body()).await?;
    let permit = Arc::clone(&state.capacity)
        .try_acquire_owned()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    if !state.ready.load(Ordering::Acquire) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let evidence = evidence(state.pin().await?);
    let current = admin(&state.app, &clean).await?;
    if current != initial {
        return Err(StatusCode::UNAUTHORIZED);
    }
    state
        .book
        .consume(&current.owner(), &owned_grant, || {
            if state.app.session_registry.is_revoked(&current.session) {
                None
            } else {
                evidence
            }
        })
        .map_err(status)?;
    // No await between consuming and dispatching the admitted owned task.
    let observer = tokio::spawn(async move {
        let _capacity_until_drained = permit;
        state.starts.fetch_add(1, Ordering::AcqRel);
        state.started.notify_one();
        // Simulates the independent supervisor's process-tree drained receipt.
        state.reaper.notified().await;
    });
    observer.await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok((
        [(CACHE_CONTROL, "no-store")],
        Json(json!({"fixture_only":true,"provider":"codearts"})),
    ))
}

fn request(path: &str, auth: &str, grant: Option<&str>, body: Body) -> Request {
    let mut req = Request::post(path).header(AUTHORIZATION, auth);
    if let Some(grant) = grant {
        req = req.header(GRANT, grant);
    }
    req.body(body).unwrap()
}

async fn new_grant(router: &Router, auth: &str) -> anyhow::Result<String> {
    let response = router
        .clone()
        .oneshot(request(ISSUE, auth, None, Body::empty()))
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[CACHE_CONTROL], "no-store");
    let value: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1024).await?)?;
    Ok(value["grant"].as_str().expect("fixture grant").to_owned())
}

fn synthetic_pin(byte: u8) -> VerifiedPin {
    VerifiedPin {
        id: ID,
        version: VERSION,
        target: TARGET,
        catalog_sha256: [byte; 32],
        archive_sha256: digest(ARCHIVE),
        archive_bytes: ARCHIVE_BYTES,
    }
}

pub(crate) async fn exercise(
    app: AppState,
    auth: &str,
    second_session: &str,
    ordinary: &str,
) -> anyhow::Result<()> {
    let state = Arc::new(Fixture {
        app,
        book: Book::new(),
        capacity: Arc::new(Semaphore::new(1)),
        test_pin: parking_lot::Mutex::new(None),
        ready: AtomicBool::new(false),
        starts: AtomicUsize::new(0),
        started: Notify::new(),
        reaper: Notify::new(),
    });
    let router = Router::new()
        .route(ISSUE, post(issue))
        .route(RUN, post(run))
        .with_state(Arc::clone(&state));
    let unread = Body::from_stream(futures::stream::poll_fn(
        |_| -> std::task::Poll<Option<Result<axum::body::Bytes, std::io::Error>>> {
            panic!("unauthorized CodeArts fixture body was polled")
        },
    ));
    assert_eq!(
        router
            .clone()
            .oneshot(request(ISSUE, ordinary, None, unread))
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    let bad_auth = Request::post(ISSUE)
        .header(AUTHORIZATION, "Bearer not-a-session")
        .header(
            "cookie",
            format!("session={}", auth.strip_prefix("Bearer ").unwrap()),
        )
        .body(Body::empty())?;
    assert_eq!(
        router.clone().oneshot(bad_auth).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        router
            .clone()
            .oneshot(request(ISSUE, auth, None, Body::from("x")))
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    // First prove the real store has no matching root pin; success branches are synthetic.
    assert_eq!(
        router
            .clone()
            .oneshot(request(ISSUE, auth, None, Body::empty()))
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    *state.test_pin.lock() = Some(Some(synthetic_pin(1)));
    assert_eq!(
        router
            .clone()
            .oneshot(request(ISSUE, auth, None, Body::empty()))
            .await?
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    state.ready.store(true, Ordering::Release);
    let stale = new_grant(&router, auth).await?;
    *state.test_pin.lock() = Some(Some(synthetic_pin(2)));
    assert_eq!(
        router
            .clone()
            .oneshot(request(RUN, auth, Some(&stale), Body::empty()))
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(state.starts.load(Ordering::Acquire), 0);
    let grant = new_grant(&router, auth).await?;
    assert_eq!(
        router
            .clone()
            .oneshot(request(RUN, second_session, Some(&grant), Body::empty()))
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    let call = tokio::spawn(router.clone().oneshot(request(
        RUN,
        auth,
        Some(&grant),
        Body::empty(),
    )));
    tokio::time::timeout(WAIT, state.started.notified()).await?;
    call.abort();
    assert!(matches!(call.await, Err(error) if error.is_cancelled()));
    assert_eq!(
        router
            .clone()
            .oneshot(request(RUN, auth, Some(&grant), Body::empty()))
            .await?
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    state.reaper.notify_one();
    drop(tokio::time::timeout(WAIT, Arc::clone(&state.capacity).acquire_owned()).await??);
    assert_eq!(
        router
            .oneshot(request(RUN, auth, Some(&grant), Body::empty()))
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(state.starts.load(Ordering::Acquire), 1);
    println!("synthetic-codearts-admin-single-use-cancel-drain-verified");
    Ok(())
}
