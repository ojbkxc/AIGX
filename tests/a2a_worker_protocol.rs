//! Isolated contract test only. Neither subprocesses nor guest code run here.

use sha2::{Digest, Sha256};

const POLICY_V1: u16 = 1;
const MAX_MODULE_BYTES: usize = 16 * 1024 * 1024;
const PREFIX_BYTES: usize = 4;
const HEADER_BYTES: usize = 20; // kind, policy BE, method, nonce
const MAX_REQUEST_BODY: usize = HEADER_BYTES + MAX_MODULE_BYTES;
const ACK_BODY: usize = HEADER_BYTES + 32;
const REQUEST: u8 = 1;
const ACK: u8 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Method {
    Ping = 1,
    ProviderInfo = 2,
}

impl Method {
    fn parse(value: u8) -> Result<Self, Rejected> {
        match value {
            1 => Ok(Self::Ping),
            2 => Ok(Self::ProviderInfo),
            _ => Err(Rejected::UnsupportedMethod),
        }
    }

    fn a2a_name(self) -> &'static str {
        match self {
            Self::Ping => "ping",
            Self::ProviderInfo => "provider.info",
        }
    }
}

// Supplied out of band by a trusted caller. Never deserialized from the frame
// being checked, nor derived from a ZIP's self-declared metadata.
struct Pin {
    policy: u16,
    sha256: [u8; 32],
}

#[derive(Debug, Eq, PartialEq)]
struct Header {
    policy: u16,
    method: Method,
    nonce: [u8; 16],
}

#[derive(Debug, Eq, PartialEq)]
struct Request<'a> {
    header: Header,
    module: &'a [u8],
    verified_sha256: [u8; 32],
}

#[derive(Debug, Eq, PartialEq)]
enum Rejected {
    Truncated,
    Oversized,
    TrailingBytes,
    WrongKind,
    UnsupportedPolicy,
    UnsupportedMethod,
    EmptyModule,
    DigestMismatch,
    RequestMismatch,
}

fn frame_body(frame: &[u8], max_body: usize) -> Result<&[u8], Rejected> {
    let (prefix, after) = frame
        .split_first_chunk::<PREFIX_BYTES>()
        .ok_or(Rejected::Truncated)?;
    let declared = usize::try_from(u32::from_be_bytes(*prefix)).map_err(|_| Rejected::Oversized)?;
    if declared > max_body {
        return Err(Rejected::Oversized);
    }
    match after.len().cmp(&declared) {
        std::cmp::Ordering::Less => Err(Rejected::Truncated),
        std::cmp::Ordering::Greater => Err(Rejected::TrailingBytes),
        std::cmp::Ordering::Equal => Ok(after),
    }
}

fn header(body: &[u8], kind: u8) -> Result<(Header, &[u8]), Rejected> {
    let (head, payload) = body
        .split_first_chunk::<HEADER_BYTES>()
        .ok_or(Rejected::Truncated)?;
    if head[0] != kind {
        return Err(Rejected::WrongKind);
    }
    let policy = u16::from_be_bytes([head[1], head[2]]);
    if policy != POLICY_V1 {
        return Err(Rejected::UnsupportedPolicy);
    }
    let method = Method::parse(head[3])?;
    let mut nonce = [0; 16];
    nonce.copy_from_slice(&head[4..]);
    Ok((
        Header {
            policy,
            method,
            nonce,
        },
        payload,
    ))
}

fn check_request<'a>(frame: &'a [u8], pin: &Pin) -> Result<Request<'a>, Rejected> {
    if pin.policy != POLICY_V1 {
        return Err(Rejected::UnsupportedPolicy);
    }
    let (header, module) = header(frame_body(frame, MAX_REQUEST_BODY)?, REQUEST)?;
    if module.is_empty() {
        return Err(Rejected::EmptyModule);
    }
    let actual: [u8; 32] = Sha256::digest(module).into();
    if actual != pin.sha256 {
        return Err(Rejected::DigestMismatch);
    }
    Ok(Request {
        header,
        module,
        verified_sha256: actual,
    })
}

// A transport correlation/integrity check, not worker authentication and
// never proof that the WASM module was executed or that its reply was valid.
fn check_ack(frame: &[u8], request: &Request<'_>) -> Result<(), Rejected> {
    let (echo, digest) = header(frame_body(frame, ACK_BODY)?, ACK)?;
    if echo != request.header {
        return Err(Rejected::RequestMismatch);
    }
    if digest.len() != 32 {
        return Err(Rejected::Truncated);
    }
    if digest != request.verified_sha256.as_slice() {
        return Err(Rejected::DigestMismatch);
    }
    Ok(())
}

const MODULE: &[u8] = b"fixture bytes: intentionally not WASM";
const NONCE: [u8; 16] = [0xA5; 16];

fn make_frame(kind: u8, policy: u16, method: u8, nonce: [u8; 16], bytes: &[u8]) -> Vec<u8> {
    let mut frame = u32::try_from(HEADER_BYTES + bytes.len())
        .unwrap()
        .to_be_bytes()
        .to_vec();
    frame.push(kind);
    frame.extend(policy.to_be_bytes());
    frame.push(method);
    frame.extend(nonce);
    frame.extend(bytes);
    frame
}

fn pin() -> Pin {
    Pin {
        policy: POLICY_V1,
        sha256: Sha256::digest(MODULE).into(),
    }
}

#[test]
fn exact_bytes_allow_only_fixed_offline_methods() {
    for (method, name) in [
        (Method::Ping, "ping"),
        (Method::ProviderInfo, "provider.info"),
    ] {
        let trusted = pin();
        let bytes = make_frame(REQUEST, POLICY_V1, method as u8, NONCE, MODULE);
        let request = check_request(&bytes, &trusted).unwrap();
        assert_eq!(request.header.method.a2a_name(), name);
        assert_eq!(request.module, MODULE);
        let ack = make_frame(ACK, POLICY_V1, method as u8, NONCE, &trusted.sha256);
        assert_eq!(check_ack(&ack, &request), Ok(()));
    }
}

#[test]
fn altered_module_and_bad_policy_are_rejected() {
    let trusted = pin();
    let mut frame = make_frame(REQUEST, POLICY_V1, 1, NONCE, MODULE);
    *frame.last_mut().unwrap() ^= 1;
    assert_eq!(
        check_request(&frame, &trusted),
        Err(Rejected::DigestMismatch)
    );
    frame = make_frame(REQUEST, 2, 1, NONCE, MODULE);
    assert_eq!(
        check_request(&frame, &trusted),
        Err(Rejected::UnsupportedPolicy)
    );
    frame = make_frame(REQUEST, POLICY_V1, 1, NONCE, MODULE);
    let unsupported = Pin {
        policy: 2,
        ..trusted
    };
    assert_eq!(
        check_request(&frame, &unsupported),
        Err(Rejected::UnsupportedPolicy)
    );
}

#[test]
fn strict_frames_reject_extra_truncated_or_unexpected_input() {
    let trusted = pin();
    let mut frame = make_frame(REQUEST, POLICY_V1, 1, NONCE, MODULE);
    frame.push(0);
    assert_eq!(
        check_request(&frame, &trusted),
        Err(Rejected::TrailingBytes)
    );
    frame.truncate(frame.len() - 2);
    assert_eq!(check_request(&frame, &trusted), Err(Rejected::Truncated));
    let prefix = u32::try_from(MAX_REQUEST_BODY + 1).unwrap().to_be_bytes();
    assert_eq!(check_request(&prefix, &trusted), Err(Rejected::Oversized));
    let bad_kind = make_frame(ACK, POLICY_V1, 1, NONCE, MODULE);
    assert_eq!(check_request(&bad_kind, &trusted), Err(Rejected::WrongKind));
    let bad_method = make_frame(REQUEST, POLICY_V1, 3, NONCE, MODULE);
    assert_eq!(
        check_request(&bad_method, &trusted),
        Err(Rejected::UnsupportedMethod)
    );
    let empty = make_frame(REQUEST, POLICY_V1, 1, NONCE, &[]);
    assert_eq!(check_request(&empty, &trusted), Err(Rejected::EmptyModule));
}

#[test]
fn ack_must_correlate_to_exact_method_nonce_and_pin() {
    let trusted = pin();
    let bytes = make_frame(REQUEST, POLICY_V1, 1, NONCE, MODULE);
    let request = check_request(&bytes, &trusted).unwrap();
    for bad in [
        make_frame(ACK, POLICY_V1, 2, NONCE, &trusted.sha256),
        make_frame(ACK, POLICY_V1, 1, [0; 16], &trusted.sha256),
    ] {
        assert_eq!(check_ack(&bad, &request), Err(Rejected::RequestMismatch));
    }
    let bad_digest = make_frame(ACK, POLICY_V1, 1, NONCE, &[0; 32]);
    assert_eq!(
        check_ack(&bad_digest, &request),
        Err(Rejected::DigestMismatch)
    );
    let bad_length = make_frame(ACK, POLICY_V1, 1, NONCE, &[0; 33]);
    assert_eq!(check_ack(&bad_length, &request), Err(Rejected::Oversized));
}
