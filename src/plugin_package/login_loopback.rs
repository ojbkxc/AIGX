//! Minimal loopback HTTP callback listener for `mode=external` browser login
//! flows whose plugin requires an explicit `callbackOrigin` (Raccoon external
//! web login).
//!
//! Security boundary:
//! - binds only `127.0.0.1` on a random high port (lazy, process-wide);
//! - only accepts `GET /api/session/login/remote-callback` with a unique
//!   `state` that matches a currently registered flow (10 minute TTL, at most
//!   64 pending flows), a single `code` / `authorization_code`, and rejects
//!   `error` callbacks, duplicate parameters, unknown paths and oversized
//!   requests;
//! - each callback can be consumed once by [`take_callback`]; responses are
//!   fixed text and never reflect request input.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CALLBACK_PATH: &str = "/api/session/login/remote-callback";
const MAX_PENDING_FLOWS: usize = 64;
const FLOW_TTL: Duration = Duration::from_secs(600);
const MAX_REQUEST_BYTES: usize = 16 * 1024;
const MAX_TARGET_BYTES: usize = 8 * 1024;
const MAX_QUERY_FIELDS: usize = 32;
const MAX_VALUE_BYTES: usize = 8 * 1024;
const MAX_ACTIVE_CONNECTIONS: usize = 8;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

struct FlowEntry {
    callback: Option<String>,
    expires_at: Instant,
}

impl FlowEntry {
    fn expired(&self, now: Instant) -> bool {
        self.expires_at <= now
    }
}

fn flows() -> &'static Mutex<HashMap<String, FlowEntry>> {
    static FLOWS: OnceLock<Mutex<HashMap<String, FlowEntry>>> = OnceLock::new();
    FLOWS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn listener_port() -> Option<u16> {
    static PORT: OnceLock<Option<u16>> = OnceLock::new();
    *PORT.get_or_init(|| {
        let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        std::thread::Builder::new()
            .name("aigx-login-loopback".to_string())
            .spawn(move || accept_loop(listener, port))
            .ok()?;
        Some(port)
    })
}

fn accept_loop(listener: TcpListener, port: u16) {
    static ACTIVE: AtomicUsize = AtomicUsize::new(0);
    for stream in listener.incoming() {
        let Ok(stream) = stream else {
            continue;
        };
        if ACTIVE
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |active| {
                (active < MAX_ACTIVE_CONNECTIONS).then_some(active + 1)
            })
            .is_err()
        {
            drop(stream);
            continue;
        }
        std::thread::spawn(move || {
            handle_connection(stream, port);
            ACTIVE.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn handle_connection(mut stream: TcpStream, port: u16) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(count) => {
                buffer.extend_from_slice(&chunk[..count]);
                if let Some(pos) = find_header_end(&buffer) {
                    break pos;
                }
                if buffer.len() >= MAX_REQUEST_BYTES {
                    respond(&mut stream, "400 Bad Request", "request too large\n");
                    return;
                }
            }
            Err(_) => return,
        }
    };
    if header_end > MAX_REQUEST_BYTES {
        respond(&mut stream, "400 Bad Request", "request too large\n");
        return;
    }
    let Ok(head) = std::str::from_utf8(&buffer[..header_end]) else {
        respond(&mut stream, "400 Bad Request", "invalid request\n");
        return;
    };
    let request_line = head.lines().next().unwrap_or("").trim_end_matches('\r');
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        respond(&mut stream, "400 Bad Request", "invalid request line\n");
        return;
    };
    if method != "GET" {
        respond(
            &mut stream,
            "405 Method Not Allowed",
            "method not allowed\n",
        );
        return;
    }
    if !version.starts_with("HTTP/1.") {
        respond(&mut stream, "400 Bad Request", "invalid HTTP version\n");
        return;
    }
    if target.len() > MAX_TARGET_BYTES
        || !target.starts_with('/')
        || target.contains('\\')
        || target
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        respond(&mut stream, "400 Bad Request", "invalid request target\n");
        return;
    }
    let Some((path, query)) = target.split_once('?') else {
        respond(&mut stream, "404 Not Found", "not found\n");
        return;
    };
    if path != CALLBACK_PATH {
        respond(&mut stream, "404 Not Found", "not found\n");
        return;
    }
    let mut seen_keys = HashSet::new();
    let mut state: Option<String> = None;
    let mut code: Option<String> = None;
    let mut authorization_code: Option<String> = None;
    let mut error: Option<String> = None;
    let mut field_count = 0usize;
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        field_count += 1;
        if field_count > MAX_QUERY_FIELDS {
            respond(
                &mut stream,
                "400 Bad Request",
                "too many query parameters\n",
            );
            return;
        }
        if key.is_empty()
            || value.len() > MAX_VALUE_BYTES
            || value.chars().any(char::is_control)
            || value.contains('\\')
            || !seen_keys.insert(key.to_string())
        {
            respond(&mut stream, "400 Bad Request", "invalid query parameters\n");
            return;
        }
        match key.as_ref() {
            "state" => state = Some(value.into_owned()),
            "code" => code = Some(value.into_owned()),
            "authorization_code" => authorization_code = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            _ => {}
        }
    }
    if error.is_some_and(|value| !value.trim().is_empty()) {
        respond(
            &mut stream,
            "400 Bad Request",
            "authorization was not granted\n",
        );
        return;
    }
    let Some(state) = state else {
        respond(&mut stream, "400 Bad Request", "missing state\n");
        return;
    };
    if state.is_empty() || state.len() > 256 || state.chars().any(char::is_control) {
        respond(&mut stream, "400 Bad Request", "invalid state\n");
        return;
    }
    if code.is_some() && authorization_code.is_some() {
        respond(
            &mut stream,
            "400 Bad Request",
            "multiple authorization codes\n",
        );
        return;
    }
    let Some(code) = code.or(authorization_code) else {
        respond(
            &mut stream,
            "400 Bad Request",
            "missing authorization code\n",
        );
        return;
    };
    if code.trim().is_empty() || code.len() > MAX_VALUE_BYTES || code.chars().any(char::is_control)
    {
        respond(
            &mut stream,
            "400 Bad Request",
            "invalid authorization code\n",
        );
        return;
    }
    let Ok(mut map) = flows().lock() else {
        respond(&mut stream, "500 Internal Server Error", "unavailable\n");
        return;
    };
    let now = Instant::now();
    map.retain(|_, entry| !entry.expired(now));
    let Some(entry) = map.get_mut(&state) else {
        respond(
            &mut stream,
            "400 Bad Request",
            "unknown or expired login flow\n",
        );
        return;
    };
    if entry.callback.is_some() {
        respond(
            &mut stream,
            "400 Bad Request",
            "callback already received\n",
        );
        return;
    }
    entry.callback = Some(format!("http://127.0.0.1:{port}{target}"));
    drop(map);
    respond(
        &mut stream,
        "200 OK",
        "Login callback received. You can return to the application.\n",
    );
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| position + 4)
}

/// Register a pending login flow and return the loopback origin to pass as
/// the plugin's `payload.callbackOrigin`.
pub(crate) fn register_flow(flow: &str) -> Option<String> {
    if flow.is_empty() || flow.len() > 256 || flow.chars().any(char::is_control) {
        return None;
    }
    let port = listener_port()?;
    let mut map = flows().lock().ok()?;
    let now = Instant::now();
    map.retain(|_, entry| !entry.expired(now));
    if !map.contains_key(flow) && map.len() >= MAX_PENDING_FLOWS {
        return None;
    }
    map.insert(
        flow.to_string(),
        FlowEntry {
            callback: None,
            expires_at: now + FLOW_TTL,
        },
    );
    Some(format!("http://127.0.0.1:{port}"))
}

/// Consume a captured callback URL for `flow`, if one has arrived.
pub(crate) fn take_callback(flow: &str) -> Option<String> {
    let mut map = flows().lock().ok()?;
    let now = Instant::now();
    let expired = map.get(flow).is_some_and(|entry| entry.expired(now));
    if expired {
        map.remove(flow);
        return None;
    }
    if map
        .get(flow)
        .and_then(|entry| entry.callback.as_ref())
        .is_none()
    {
        return None;
    }
    map.remove(flow).and_then(|entry| entry.callback)
}

/// Drop any pending state for `flow` (cancel, manual callback or error).
pub(crate) fn forget_flow(flow: &str) {
    if let Ok(mut map) = flows().lock() {
        map.remove(flow);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send(port: u16, raw: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let _ = stream.write_all(raw.as_bytes());
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out);
        out
    }

    fn get(port: u16, target: &str) -> String {
        send(
            port,
            &format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"),
        )
    }

    fn port_of(origin: &str) -> u16 {
        origin.rsplit(':').next().unwrap().parse::<u16>().unwrap()
    }

    #[test]
    fn callback_registration_captures_once_and_rejects_replay() {
        let flow = "loopback-flow-basic";
        let origin = register_flow(flow).unwrap();
        assert!(origin.starts_with("http://127.0.0.1:"));
        let port = port_of(&origin);
        let target = format!("{CALLBACK_PATH}?state={flow}&code=auth-code-1");
        let response = get(port, &target);
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert_eq!(
            take_callback(flow).as_deref(),
            Some(format!("http://127.0.0.1:{port}{target}").as_str())
        );
        assert_eq!(take_callback(flow), None);
        // Replaying the same callback after consumption is rejected.
        let replay = get(port, &target);
        assert!(replay.starts_with("HTTP/1.1 400"), "{replay}");
    }

    #[test]
    fn callback_rejects_unknown_state_error_duplicate_params_and_wrong_paths() {
        let flow = "loopback-flow-invalid";
        let origin = register_flow(flow).unwrap();
        let port = port_of(&origin);
        // Unknown state.
        let unknown = get(port, &format!("{CALLBACK_PATH}?state=other&code=x"));
        assert!(unknown.starts_with("HTTP/1.1 400"), "{unknown}");
        assert_eq!(take_callback(flow), None);
        // OAuth error callbacks are not stored.
        let error = get(port, &format!("{CALLBACK_PATH}?state={flow}&error=denied"));
        assert!(error.starts_with("HTTP/1.1 400"), "{error}");
        // Duplicate code params.
        let duplicate = get(port, &format!("{CALLBACK_PATH}?state={flow}&code=a&code=b"));
        assert!(duplicate.starts_with("HTTP/1.1 400"), "{duplicate}");
        // Both code and authorization_code.
        let both = get(
            port,
            &format!("{CALLBACK_PATH}?state={flow}&code=a&authorization_code=b"),
        );
        assert!(both.starts_with("HTTP/1.1 400"), "{both}");
        // Missing code.
        let missing = get(port, &format!("{CALLBACK_PATH}?state={flow}"));
        assert!(missing.starts_with("HTTP/1.1 400"), "{missing}");
        // Wrong path and method.
        let wrong_path = get(port, "/other?state=x&code=y");
        assert!(wrong_path.starts_with("HTTP/1.1 404"), "{wrong_path}");
        let post = send(
            port,
            &format!("POST {CALLBACK_PATH}?state={flow}&code=a HTTP/1.1\r\nHost: x\r\n\r\n"),
        );
        assert!(post.starts_with("HTTP/1.1 405"), "{post}");
        // Oversized request head.
        let oversized = format!(
            "GET {CALLBACK_PATH}?state={flow}&code={} HTTP/1.1\r\nX: {}\r\n\r\n",
            "a".repeat(64),
            "b".repeat(MAX_REQUEST_BYTES)
        );
        let big = send(port, &oversized);
        assert!(big.starts_with("HTTP/1.1 400"), "{big}");
        // No invalid request stored a callback.
        assert_eq!(take_callback(flow), None);
        // authorization_code remains accepted as the single code parameter.
        let response = get(
            port,
            &format!("{CALLBACK_PATH}?state={flow}&authorization_code=ok-code"),
        );
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");
        assert!(take_callback(flow)
            .unwrap()
            .ends_with(&format!("state={flow}&authorization_code=ok-code")));
        forget_flow("loopback-flow-never-registered");
    }

    #[test]
    fn flow_registration_is_bounded_and_flows_can_be_forgotten() {
        let mut registered = Vec::new();
        for index in 0..=MAX_PENDING_FLOWS {
            let flow = format!("loopback-cap-{}-{index}", std::process::id());
            if register_flow(&flow).is_some() {
                registered.push(flow);
            } else {
                break;
            }
        }
        assert!(!registered.is_empty());
        assert!(registered.len() <= MAX_PENDING_FLOWS);
        assert!(register_flow("loopback-cap-overflow").is_none());
        forget_flow(&registered[0]);
        assert!(register_flow("loopback-cap-reuse").is_some());
        forget_flow("loopback-cap-reuse");
        for flow in &registered {
            forget_flow(flow);
        }
        // Expired flows are dropped and their callbacks are not consumed.
        let flow = format!("loopback-expired-{}", std::process::id());
        let origin = register_flow(&flow).unwrap();
        expire_flow_for_test(&flow);
        assert_eq!(take_callback(&flow), None);
        let port = port_of(&origin);
        let response = get(port, &format!("{CALLBACK_PATH}?state={flow}&code=late"));
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
    }

    #[test]
    fn invalid_flow_names_are_rejected() {
        assert!(register_flow("").is_none());
        assert!(register_flow(&"f".repeat(257)).is_none());
        assert!(register_flow("bad\nflow").is_none());
    }

    fn expire_flow_for_test(flow: &str) {
        if let Ok(mut map) = flows().lock() {
            if let Some(entry) = map.get_mut(flow) {
                entry.expires_at = Instant::now() - Duration::from_secs(1);
            }
        }
    }
}
