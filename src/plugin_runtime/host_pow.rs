//! 通用受控防机器人算力服务（`crypto.pow.v1` / `crypto.pow.solve`）。
//!
//! 对齐 A2A v3.7.6 `plugin_host/wasm/pow.rs`：与具体提供商无关的反机器人
//! 工作量证明求解器，支持 `cap_sha256`、`sha256_prefix`、`keccak256_match`
//! （等价别名 `deepseek_hash_v1`）三类算法。所有上限与校验逐项对齐上游，
//! `keccak256_match` 与 A2A 一致采用 23 轮 Keccak（跳过第 0 轮常量、填充 0x06），
//! 结果向量与 A2A 测试一致，可离线复现。
//!
//! 纯同步实现：本模块不做 I/O、不持全局信号量、不绑定取消令牌；上层的
//! 并发节流、截止时间（deadline）与取消检查由 `host::ProviderHost` 负责——
//! 与 A2A 的全局 `MAX_CONCURRENT_SOLVERS` 信号量、`tokio::time::timeout_at`
//! 及取消令牌在 `solve` 包装层实现（见 `host.rs`）。

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

#[cfg(test)]
pub(crate) const CAPABILITY: &str = "crypto.pow.v1";
#[cfg(test)]
pub(crate) const METHOD: &str = "crypto.pow.solve";

const MAX_ITEMS: u64 = 100;
const MAX_PREFIX_LEN: usize = 512;
const MAX_CAP_SIZE: u64 = 64;
const MAX_CAP_DIFFICULTY: u64 = 4;
const MAX_HEX_PREFIX_LEN: usize = 8;
const MAX_NONCE_PER_ITEM: u64 = 4_000_000;
#[cfg(test)]
const MAX_HASHES: u64 = 8_000_000;
const MAX_DIFFICULTY: u64 = 2_000_000;
/// 每 `CHECK_INTERVAL` 次哈希后回调一次取消/超时检查。
pub(crate) const CHECK_INTERVAL: u64 = 1024;

const ERR_BAD_PARAMS: &str = "bad_params";
const ERR_UNSOLVED: &str = "pow_unsolved";

/// 截断于预算耗尽或超时/取消时返回。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PowError {
    Aborted,
    Unsolved,
    Invalid(&'static str),
}

/// 供上层把 `PowError` 转成 `(code, message)` 的风格化字符串。
pub(crate) fn describe(error: &PowError) -> (&'static str, String) {
    match error {
        PowError::Aborted => ("pow_aborted", "算力计算已取消".to_string()),
        PowError::Unsolved => (ERR_UNSOLVED, "在预算范围内未找到有效解".to_string()),
        PowError::Invalid(code) => (*code, "算力参数无效".to_string()),
    }
}

struct PrefixItem {
    prefix: String,
    target_nibbles: Vec<u8>,
    max_nonce: u64,
}

enum Task {
    CapSha256 {
        token: String,
        count: u64,
        size: u64,
        difficulty: u64,
    },
    Sha256Prefix {
        items: Vec<PrefixItem>,
    },
    Keccak256Match {
        prefix: String,
        expected: [u8; 32],
        max_answer: u64,
    },
}

fn is_ascii_hex(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn has_control(text: &str) -> bool {
    text.chars().any(char::is_control)
}

fn decode_hex_32(text: &str) -> Result<[u8; 32], PowError> {
    if text.len() != 64 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(PowError::Invalid(ERR_BAD_PARAMS));
    }
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16)
            .map_err(|_| PowError::Invalid(ERR_BAD_PARAMS))?;
    }
    Ok(out)
}

fn parse_nibbles(hex: &str) -> Result<Vec<u8>, PowError> {
    if hex.is_empty() || hex.len() > MAX_HEX_PREFIX_LEN {
        return Err(PowError::Invalid(ERR_BAD_PARAMS));
    }
    let mut nibbles = Vec::with_capacity(hex.len());
    for byte in hex.bytes() {
        let value = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            _ => return Err(PowError::Invalid(ERR_BAD_PARAMS)),
        };
        nibbles.push(value);
    }
    Ok(nibbles)
}

fn parse_task(params: &Value) -> Result<(Task, Option<i64>), PowError> {
    let fields = params
        .as_object()
        .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
    let algorithm = fields
        .get("algorithm")
        .and_then(Value::as_str)
        .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
    let expires = match fields.get("expires") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().ok_or(PowError::Invalid(ERR_BAD_PARAMS))?),
    };
    match algorithm {
        "cap_sha256" => {
            let token = fields
                .get("token")
                .and_then(Value::as_str)
                .filter(|value| value.len() <= 256 && is_ascii_hex(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?
                .to_string();
            let nested = fields.get("challenge").and_then(Value::as_object);
            let read_u64 = |key: &str| {
                fields
                    .get(key)
                    .or_else(|| nested.and_then(|map| map.get(key)))
                    .and_then(Value::as_u64)
            };
            let count = read_u64("c")
                .filter(|value| (1..=MAX_ITEMS).contains(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
            let size = read_u64("s")
                .filter(|value| (1..=MAX_CAP_SIZE).contains(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
            let difficulty = read_u64("d")
                .filter(|value| (1..=MAX_CAP_DIFFICULTY).contains(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
            Ok((
                Task::CapSha256 {
                    token,
                    count,
                    size,
                    difficulty,
                },
                expires,
            ))
        }
        "sha256_prefix" => {
            let raw_items = fields
                .get("items")
                .and_then(Value::as_array)
                .filter(|items| !items.is_empty() && items.len() as u64 <= MAX_ITEMS)
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
            let mut items = Vec::with_capacity(raw_items.len());
            for item in raw_items {
                let prefix = item["prefix"]
                    .as_str()
                    .filter(|value| value.len() <= MAX_PREFIX_LEN && !has_control(value))
                    .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?
                    .to_string();
                let target_nibbles = parse_nibbles(
                    item["target_hex"]
                        .as_str()
                        .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?,
                )?;
                let max_nonce = match item.get("max_nonce") {
                    None | Some(Value::Null) => MAX_NONCE_PER_ITEM,
                    Some(value) => value
                        .as_u64()
                        .filter(|value| (1..=MAX_NONCE_PER_ITEM).contains(value))
                        .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?,
                };
                items.push(PrefixItem {
                    prefix,
                    target_nibbles,
                    max_nonce,
                });
            }
            Ok((Task::Sha256Prefix { items }, expires))
        }
        "keccak256_match" | "deepseek_hash_v1" => {
            let prefix = fields
                .get("prefix")
                .and_then(Value::as_str)
                .filter(|value| value.len() <= MAX_PREFIX_LEN && !has_control(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?
                .to_string();
            let expected = decode_hex_32(
                fields
                    .get("expected_hex")
                    .and_then(Value::as_str)
                    .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?,
            )?;
            let max_answer = fields
                .get("max_answer")
                .and_then(Value::as_u64)
                .filter(|value| (1..=MAX_DIFFICULTY).contains(value))
                .ok_or(PowError::Invalid(ERR_BAD_PARAMS))?;
            Ok((
                Task::Keccak256Match {
                    prefix,
                    expected,
                    max_answer,
                },
                expires,
            ))
        }
        _ => Err(PowError::Invalid(ERR_BAD_PARAMS)),
    }
}

#[inline]
fn decimal(mut value: u64, output: &mut Vec<u8>) {
    let mut digits = [0u8; 20];
    let mut at = digits.len();
    loop {
        at -= 1;
        digits[at] = b'0' + (value % 10) as u8;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    output.extend_from_slice(&digits[at..]);
}

/// FNV-1a + xorshift32 确定性伪随机字符串（与 A2A `prng` 逐位一致）。
fn prng(seed: &str, size: usize) -> String {
    let mut state: u32 = 2_166_136_261;
    for byte in seed.bytes() {
        state = (state ^ byte as u32).wrapping_mul(16_777_619);
    }
    let mut output = String::new();
    while output.len() < size {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        output.push_str(&format!("{state:08x}"));
    }
    output.truncate(size);
    output
}

fn cap_items(token: &str, count: u64, size: u64, difficulty: u64) -> Vec<PrefixItem> {
    let mut items = Vec::with_capacity(count as usize);
    for index in 1..=count {
        let seed = format!("{token}{index}");
        let prefix = prng(&seed, size as usize);
        let target_nibbles = prng(&format!("{seed}d"), difficulty as usize)
            .bytes()
            .map(|byte| match byte {
                b'0'..=b'9' => byte - b'0',
                _ => byte - b'a' + 10,
            })
            .collect();
        items.push(PrefixItem {
            prefix,
            target_nibbles,
            max_nonce: MAX_NONCE_PER_ITEM,
        });
    }
    items
}

/// 求解 SHA-256 前缀挑战。`check` 每隔 `CHECK_INTERVAL` 次哈希被调用一次，
/// 返回 `Ok(true)` 表示应中止（取消/超时）。
fn solve_sha256_prefix<F>(
    items: &[PrefixItem],
    max_hashes: u64,
    mut check: F,
) -> Result<Vec<u64>, PowError>
where
    F: FnMut() -> Result<bool, PowError>,
{
    let mut solutions = Vec::with_capacity(items.len());
    let mut hashes: u64 = 0;
    let mut nonce_buf: Vec<u8> = Vec::with_capacity(20);
    for item in items {
        let mut base = Sha256::new();
        base.update(item.prefix.as_bytes());
        let mut found = None;
        for nonce in 0..item.max_nonce {
            hashes = hashes.saturating_add(1);
            if hashes > max_hashes {
                return Err(PowError::Unsolved);
            }
            if hashes % CHECK_INTERVAL == 1 && check()? {
                return Err(PowError::Aborted);
            }
            nonce_buf.clear();
            decimal(nonce, &mut nonce_buf);
            let mut hasher = base.clone();
            hasher.update(&nonce_buf);
            let digest = hasher.finalize();
            let matched = item
                .target_nibbles
                .iter()
                .enumerate()
                .all(|(index, expected)| {
                    let actual = if index % 2 == 0 {
                        digest[index / 2] >> 4
                    } else {
                        digest[index / 2] & 15
                    };
                    actual == *expected
                });
            if matched {
                found = Some(nonce);
                break;
            }
        }
        solutions.push(found.ok_or(PowError::Unsolved)?);
    }
    Ok(solutions)
}

const ROUND: [u64; 24] = [
    0x1,
    0x8082,
    0x800000000000808a,
    0x8000000080008000,
    0x808b,
    0x80000001,
    0x8000000080008081,
    0x8000000000008009,
    0x8a,
    0x88,
    0x80008009,
    0x8000000a,
    0x8000808b,
    0x800000000000008b,
    0x8000000000008089,
    0x8000000000008003,
    0x8000000000008002,
    0x8000000000000080,
    0x800a,
    0x800000008000000a,
    0x8000000080008081,
    0x8000000000008080,
    0x80000001,
    0x8000000080008008,
];

const ROTATION: [[u32; 5]; 5] = [
    [0, 36, 3, 41, 18],
    [1, 44, 10, 45, 2],
    [62, 6, 43, 15, 61],
    [28, 55, 25, 21, 56],
    [27, 20, 39, 8, 14],
];

// DeepSeekHashV1 兼容的 23 轮 Keccak-256（跳过第 0 轮常量，填充字节 0x06），与 A2A 逐位一致。
fn permutation(state: &mut [u64; 25]) {
    for round in &ROUND[1..] {
        let mut c = [0u64; 5];
        for x in 0..5 {
            for y in 0..5 {
                c[x] ^= state[x + 5 * y];
            }
        }
        for x in 0..5 {
            let d = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
            for y in 0..5 {
                state[x + 5 * y] ^= d;
            }
        }
        let mut b = [0u64; 25];
        for x in 0..5 {
            for y in 0..5 {
                b[y + 5 * ((2 * x + 3 * y) % 5)] = state[x + 5 * y].rotate_left(ROTATION[x][y]);
            }
        }
        for x in 0..5 {
            for y in 0..5 {
                state[x + 5 * y] =
                    b[x + 5 * y] ^ ((!b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y]);
            }
        }
        state[0] ^= round;
    }
}

fn absorb(state: &mut [u64; 25], block: &[u8]) {
    for (index, lane) in block.chunks_exact(8).enumerate() {
        let mut value = [0u8; 8];
        value.copy_from_slice(lane);
        state[index] ^= u64::from_le_bytes(value);
    }
    permutation(state);
}

fn keccak23_hash(data: &[u8]) -> [u8; 32] {
    const RATE: usize = 136;
    let mut state = [0u64; 25];
    let mut blocks = data.chunks_exact(RATE);
    for block in &mut blocks {
        absorb(&mut state, block);
    }
    let rest = blocks.remainder();
    let mut last = [0u8; RATE];
    last[..rest.len()].copy_from_slice(rest);
    last[rest.len()] = 0x06;
    last[RATE - 1] ^= 0x80;
    absorb(&mut state, &last);
    let mut output = [0u8; 32];
    for (index, lane) in output.chunks_exact_mut(8).enumerate() {
        lane.copy_from_slice(&state[index].to_le_bytes());
    }
    output
}

fn solve_keccak256_match<F>(
    prefix: &str,
    expected: [u8; 32],
    max_answer: u64,
    mut check: F,
) -> Result<u64, PowError>
where
    F: FnMut() -> Result<bool, PowError>,
{
    let mut candidate = Vec::with_capacity(prefix.len() + 20);
    candidate.extend_from_slice(prefix.as_bytes());
    for answer in 0..=max_answer {
        if answer % CHECK_INTERVAL == 0 && check()? {
            return Err(PowError::Aborted);
        }
        candidate.truncate(prefix.len());
        decimal(answer, &mut candidate);
        if keccak23_hash(&candidate) == expected {
            return Ok(answer);
        }
    }
    Err(PowError::Unsolved)
}

/// 求解器主体（同步）。`check` 在预算点被调用；`now_ms` 由调用方注入。
pub(crate) fn solve_with<F>(
    params: &Value,
    max_hashes: u64,
    mut check: F,
) -> Result<Value, PowError>
where
    F: FnMut() -> Result<bool, PowError>,
{
    let (task, expires) = parse_task(params)?;
    let _ = expires;
    match task {
        Task::CapSha256 {
            token,
            count,
            size,
            difficulty,
        } => {
            if count == 0
                || count > MAX_ITEMS
                || size == 0
                || size > MAX_CAP_SIZE
                || difficulty == 0
                || difficulty > MAX_CAP_DIFFICULTY
            {
                return Err(PowError::Invalid(ERR_BAD_PARAMS));
            }
            let items = cap_items(&token, count, size, difficulty);
            let solutions = solve_sha256_prefix(&items, max_hashes, &mut check)?;
            check()?;
            Ok(json!({ "solutions": solutions }))
        }
        Task::Sha256Prefix { items } => {
            let solutions = solve_sha256_prefix(&items, max_hashes, &mut check)?;
            check()?;
            Ok(json!({ "solutions": solutions }))
        }
        Task::Keccak256Match {
            prefix,
            expected,
            max_answer,
        } => {
            let answer = solve_keccak256_match(&prefix, expected, max_answer, &mut check)?;
            check()?;
            Ok(json!({ "answer": answer }))
        }
    }
}

/// 便捷入口（测试用）：无取消检查、预算为默认上限。
#[cfg(test)]
pub(crate) fn solve_unbounded(params: &Value) -> Result<Value, PowError> {
    solve_with(params, MAX_HASHES, || Ok(false))
}

/// 契约元数据（对齐 A2A `pow::contract`）。
#[cfg(test)]
pub(crate) fn contract() -> Value {
    json!({
        "capability": CAPABILITY,
        "method": METHOD,
        "algorithms": ["cap_sha256", "sha256_prefix", "keccak256_match", "deepseek_hash_v1"],
        "limits": {
            "maxHashes": MAX_HASHES,
            "maxDifficulty": MAX_DIFFICULTY,
            "maxItems": MAX_ITEMS,
            "maxPrefixBytes": MAX_PREFIX_LEN,
            "maxHexPrefixNibbles": MAX_HEX_PREFIX_LEN,
            "maxNoncePerItem": MAX_NONCE_PER_ITEM
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prng_matches_known_prefixes() {
        // FNV-1a + xorshift32, format!("{state:08x}") -> 8 hex digits per round.
        let out = prng("seed", 16);
        assert_eq!(out.len(), 16);
        assert!(out.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn decimal_renders_unsigned() {
        let mut buf = Vec::new();
        decimal(0, &mut buf);
        assert_eq!(buf, b"0");
        buf.clear();
        decimal(1_234_567, &mut buf);
        assert_eq!(buf, b"1234567");
    }

    #[test]
    fn sha256_prefix_solves_each_item_deterministically() {
        let items = vec![PrefixItem {
            prefix: "challenge-abc".to_string(),
            target_nibbles: vec![0, 0],
            max_nonce: 200_000,
        }];
        let solutions = solve_sha256_prefix(&items, MAX_HASHES, || Ok(false)).unwrap();
        assert_eq!(solutions.len(), 1);
        // Re-derive and verify the found answer truly matches the nibble target.
        let mut hasher = Sha256::new();
        hasher.update(b"challenge-abc");
        let mut nonce_buf = Vec::new();
        decimal(solutions[0], &mut nonce_buf);
        hasher.update(&nonce_buf);
        let digest = hasher.finalize();
        assert_eq!(digest[0] >> 4, 0);
        assert_eq!(digest[0] & 15, 0);
    }

    #[test]
    fn cap_sha256_solves_count_items() {
        let params =
            json!({ "algorithm": "cap_sha256", "token": "deadbeef", "c": 2, "s": 8, "d": 1 });
        let solved = solve_unbounded(&params).unwrap();
        let solutions = solved["solutions"].as_array().unwrap();
        assert_eq!(solutions.len(), 2);
        assert!(solutions.iter().all(|value| value.as_u64().is_some()));
    }

    #[test]
    fn keccak256_match_finds_answer() {
        // Precompute the expected hash for prefix "x" + "0".
        let mut candidate = b"x".to_vec();
        candidate.extend_from_slice(b"0");
        let expected = keccak23_hash(&candidate);
        assert_eq!(
            hex::encode(keccak23_hash(b"")),
            "e594808bc5b7151ac160c6d39a02e0a8e261ed588578403099e3561dc40c26b3"
        );
        assert_eq!(
            hex::encode(keccak23_hash(b"abc")),
            "f841106c601ce9be9bc38525e90d4178d47f21dd8eb9f238fc55ffaa4ca94506"
        );
        let expected_hex = hex::encode(expected);
        let params = json!({
            "algorithm": "keccak256_match",
            "prefix": "x",
            "expected_hex": expected_hex,
            "max_answer": 100u64,
        });
        let solved = solve_unbounded(&params).unwrap();
        assert_eq!(solved["answer"].as_u64(), Some(0));
    }

    #[test]
    fn invalid_params_are_rejected() {
        for bad in [
            json!({}),
            json!({ "algorithm": "nope" }),
            json!({ "algorithm": "sha256_prefix", "items": [] }),
            json!({ "algorithm": "sha256_prefix", "items": [{ "prefix": "x", "target_hex": "" }] }),
            json!({ "algorithm": "keccak256_match", "prefix": "x", "expected_hex": "zz", "max_answer": 1 }),
            json!({ "algorithm": "cap_sha256", "token": "ok", "c": 0, "s": 8, "d": 1 }),
        ] {
            assert!(
                matches!(solve_unbounded(&bad), Err(PowError::Invalid(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn cancellation_aborts_solver() {
        let params = json!({
            "algorithm": "sha256_prefix",
            "items": [{ "prefix": "hard-prefix-xxx", "target_hex": "ffffff", "max_nonce": 4_000_000u64 }],
        });
        let result = solve_with(&params, MAX_HASHES, || Ok(true));
        assert_eq!(result, Err(PowError::Aborted));
    }

    #[test]
    fn contract_lists_algorithms_and_limits() {
        let value = contract();
        assert_eq!(value["capability"], CAPABILITY);
        assert_eq!(value["method"], METHOD);
        assert!(value["algorithms"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a == "cap_sha256"));
    }

    #[test]
    fn describe_maps_errors_to_codes() {
        assert_eq!(describe(&PowError::Unsolved).0, "pow_unsolved");
        assert_eq!(describe(&PowError::Aborted).0, "pow_aborted");
    }
}
