//! Test-only ABI exercise for a repository-authored synthetic module.
//! There is no file input, production host, plugin activation or host import.
use std::ops::Range;

#[path = "a2a_provider_abi_smoke/host_calls.rs"]
mod host_calls;

use wasmtime::{Config, Engine, Instance, Module, Store, StoreLimits, StoreLimitsBuilder};

const INPUT: &[u8] = br#"{"method":"ping","params":{}}"#;
const REPLY: &[u8] = br#"{"result":true}"#;
const MEMORY_BYTES: usize = 65_536;
const MAX_MESSAGE: usize = 1024;
const MAX_MODULE: usize = 4096;
const OUTPUT_PTR: u32 = 4096;
const INPUT_PTR: i32 = 1024;
const SMOKE_FUEL: u64 = 20_000;

#[derive(Debug)]
enum Rejected {
    Module,
    HostImport,
    Instance,
    Exports,
    AbiVersion,
    AllocRange,
    Call,
    ResultRange,
    UnexpectedReply,
}

fn memory_range(ptr: u32, len: usize, memory: usize) -> Option<Range<usize>> {
    if len == 0 || len > MAX_MESSAGE {
        return None;
    }
    let start = usize::try_from(ptr).ok()?;
    let end = start.checked_add(len)?;
    (end <= memory).then_some(start..end)
}

fn invoke(bytes: &[u8], input: &[u8]) -> Result<Vec<u8>, Rejected> {
    let reply = invoke_raw(bytes, input)?;
    if reply != REPLY {
        return Err(Rejected::UnexpectedReply);
    }
    Ok(reply)
}

fn invoke_raw(bytes: &[u8], input: &[u8]) -> Result<Vec<u8>, Rejected> {
    if bytes.len() > MAX_MODULE {
        return Err(Rejected::Module);
    }
    let mut config = Config::new();
    config.consume_fuel(true);
    let engine = Engine::new(&config).map_err(|_| Rejected::Module)?;
    let module = Module::from_binary(&engine, bytes).map_err(|_| Rejected::Module)?;
    if module.imports().next().is_some() {
        return Err(Rejected::HostImport);
    }
    let limits = StoreLimitsBuilder::new()
        .memory_size(MEMORY_BYTES)
        .memories(1)
        .tables(0)
        .instances(1)
        .build();
    let mut store = Store::new(&engine, limits);
    store.limiter(|limits: &mut StoreLimits| limits);
    store.set_fuel(SMOKE_FUEL).map_err(|_| Rejected::Instance)?;
    let instance = Instance::new(&mut store, &module, &[]).map_err(|_| Rejected::Instance)?;
    let memory = instance
        .get_memory(&mut store, "memory")
        .ok_or(Rejected::Exports)?;
    let version = instance
        .get_typed_func::<(), i32>(&mut store, "a2a_abi_version")
        .map_err(|_| Rejected::Exports)?;
    let alloc = instance
        .get_typed_func::<i32, i32>(&mut store, "a2a_alloc")
        .map_err(|_| Rejected::Exports)?;
    let call = instance
        .get_typed_func::<(i32, i32), i64>(&mut store, "a2a_call")
        .map_err(|_| Rejected::Exports)?;
    if version.call(&mut store, ()).map_err(|_| Rejected::Call)? != 1 {
        return Err(Rejected::AbiVersion);
    }
    if input.is_empty() || input.len() > MAX_MESSAGE {
        return Err(Rejected::AllocRange);
    }
    let len = i32::try_from(input.len()).map_err(|_| Rejected::AllocRange)?;
    let ptr = alloc.call(&mut store, len).map_err(|_| Rejected::Call)?;
    let target = memory_range(ptr as u32, input.len(), memory.data_size(&store))
        .ok_or(Rejected::AllocRange)?;
    memory
        .write(&mut store, target.start, input)
        .map_err(|_| Rejected::AllocRange)?;
    let packed = call
        .call(&mut store, (ptr, len))
        .map_err(|_| Rejected::Call)? as u64;
    let result_ptr = packed as u32;
    let result_len = (packed >> 32) as usize;
    let result = memory_range(result_ptr, result_len, memory.data_size(&store))
        .ok_or(Rejected::ResultRange)?;
    Ok(memory.data(&store)[result].to_vec())
}

// Minimal encoder only for the fixed smoke artifacts below. Sections contain
// no compiler-generated code and never take bytes from outside this test.
fn leb(mut n: u64, out: &mut Vec<u8>) {
    loop {
        let low = (n & 127) as u8;
        n >>= 7;
        out.push(low | if n == 0 { 0 } else { 128 });
        if n == 0 {
            return;
        }
    }
}

fn signed_leb(mut n: i64, out: &mut Vec<u8>) {
    loop {
        let low = (n & 127) as u8;
        n >>= 7;
        let done = (n == 0 && low & 64 == 0) || (n == -1 && low & 64 != 0);
        out.push(low | if done { 0 } else { 128 });
        if done {
            return;
        }
    }
}

fn blob(bytes: &[u8], out: &mut Vec<u8>) {
    leb(bytes.len() as u64, out);
    out.extend_from_slice(bytes);
}

fn section(id: u8, bytes: &[u8], module: &mut Vec<u8>) {
    module.push(id);
    blob(bytes, module);
}

fn export(name: &[u8], kind: u8, index: u8, out: &mut Vec<u8>) {
    blob(name, out);
    out.extend([kind, index]);
}

fn constant(opcode: u8, value: i64, out: &mut Vec<u8>) {
    out.push(opcode);
    signed_leb(value, out);
}

#[derive(Clone, Copy)]
struct Fixture {
    abi: i32,
    allocator: i32,
    call_export: u8,
    result_ptr: u32,
    result_len: u32,
    memory_pages: u8,
    table: bool,
    spin: bool,
}

impl Default for Fixture {
    fn default() -> Self {
        Self {
            abi: 1,
            allocator: INPUT_PTR,
            call_export: 2,
            result_ptr: OUTPUT_PTR,
            result_len: REPLY.len() as u32,
            memory_pages: 1,
            table: false,
            spin: false,
        }
    }
}

fn fixture(f: Fixture) -> Vec<u8> {
    fixture_with_reply(f, REPLY)
}

fn fixture_with_reply(f: Fixture, reply: &[u8]) -> Vec<u8> {
    fixture_with_calls(
        f,
        &[(INPUT, f.result_ptr, f.result_len)],
        &[(OUTPUT_PTR, reply)],
    )
}

type FixedCall<'a> = (&'a [u8], u32, u32);
type ActiveData<'a> = (u32, &'a [u8]);

fn fixture_with_calls(f: Fixture, calls: &[FixedCall<'_>], segments: &[ActiveData<'_>]) -> Vec<u8> {
    let mut bytes = b"\0asm\x01\0\0\0".to_vec();
    // Three types: () -> i32, (i32) -> i32, (i32,i32) -> i64.
    section(
        1,
        &[
            3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e,
        ],
        &mut bytes,
    );
    section(3, &[3, 0, 1, 2], &mut bytes);
    if f.table {
        section(4, &[1, 0x70, 0, 1], &mut bytes);
    }
    // One memory with an explicit one-page maximum in the ordinary fixture.
    section(5, &[1, 1, f.memory_pages, f.memory_pages], &mut bytes);
    let mut exports = vec![4];
    export(b"memory", 2, 0, &mut exports);
    export(b"a2a_abi_version", 0, 0, &mut exports);
    export(b"a2a_alloc", 0, 1, &mut exports);
    export(b"a2a_call", 0, f.call_export, &mut exports);
    section(7, &exports, &mut bytes);

    let mut code = vec![3];
    for output in [f.abi, f.allocator] {
        let mut insn = vec![0];
        constant(0x41, i64::from(output), &mut insn);
        insn.push(0x0b);
        blob(&insn, &mut code);
    }
    // Exact byte matches only; each mismatch falls through to the next case.
    let mut call = vec![0]; // no locals
    for &(input, ptr, len) in calls {
        call.extend([0x02, 0x40, 0x20, 1]); // block; local.get len
        constant(0x41, input.len() as i64, &mut call);
        call.extend([0x47, 0x0d, 0]); // i32.ne; br_if 0
        for (offset, byte) in input.iter().copied().enumerate() {
            call.extend([0x20, 0, 0x2d, 0]); // local.get ptr; i32.load8_u align=0
            leb(offset as u64, &mut call);
            constant(0x41, i64::from(byte), &mut call);
            call.extend([0x47, 0x0d, 0]);
        }
        let packed = (u64::from(len) << 32) | u64::from(ptr);
        constant(0x42, packed as i64, &mut call);
        call.extend([0x0f, 0x0b]); // return; end block
    }
    constant(0x42, 0, &mut call); // no known request: caller rejects zero-length result
    call.push(0x0b);
    if f.spin {
        // A synthetic nonterminating loop has no I/O. Fuel traps before
        // the statically typed fallback result could be reached.
        call = vec![0, 0x03, 0x40, 0x0c, 0, 0x0b, 0x42, 0, 0x0b];
    }
    blob(&call, &mut code);
    section(10, &code, &mut bytes);
    let mut data = Vec::new();
    leb(segments.len() as u64, &mut data);
    for &(ptr, reply) in segments {
        data.push(0); // active segment for memory 0
        constant(0x41, i64::from(ptr), &mut data);
        data.push(0x0b);
        blob(reply, &mut data);
    }
    section(11, &data, &mut bytes);
    bytes
}

// Synthetic, deliberately restricted envelopes. The pinned upstream method names
// are exercised, not their full payload contract or a real provider package.
const DISCOVERY: [(&[u8], &[u8]); 4] = [
    (
        br#"{"method":"init","params":{"abi":1}}"#,
        br#"{"result":[{"id":"aigx-fixture","default_models":[{"id":"fixture-model"}]}]}"#,
    ),
    (
        br#"{"method":"provider.info","params":{"provider":"aigx-fixture"}}"#,
        br#"{"result":{"id":"aigx-fixture","default_models":[{"id":"fixture-model"}]}}"#,
    ),
    (
        br#"{"method":"account.identity","params":{"provider":"aigx-fixture"}}"#,
        br#"{"result":{"id":"fixture-account"}}"#,
    ),
    (
        br#"{"method":"models.list","params":{"provider":"aigx-fixture"}}"#,
        br#"{"result":[{"id":"fixture-model"}]}"#,
    ),
];

fn discovery_fixture() -> Vec<u8> {
    let segments: [ActiveData<'static>; 4] = std::array::from_fn(|i| {
        let reply = DISCOVERY[i].1;
        assert!(reply.len() <= MAX_MESSAGE);
        (OUTPUT_PTR + i as u32 * MAX_MESSAGE as u32, reply)
    });
    let calls: [FixedCall<'static>; 4] = std::array::from_fn(|i| {
        let (ptr, reply) = segments[i];
        (DISCOVERY[i].0, ptr, reply.len() as u32)
    });
    let module = fixture_with_calls(Fixture::default(), &calls, &segments);
    assert!(module.len() <= MAX_MODULE);
    module
}

#[test]
fn provider_abi_roundtrips_fixed_discovery_with_fresh_stores() {
    let module = discovery_fixture();
    for (request, expected) in DISCOVERY {
        assert_eq!(invoke_raw(&module, request).unwrap(), expected);
    }
}

#[test]
fn provider_abi_fixed_discovery_rejects_wrong_provider_or_input() {
    let module = discovery_fixture();
    for bad in [
        br#"{"method":"provider.info","params":{"provider":"aigx-fixturx"}}"#.as_slice(),
        br#"{"method":"account.identity","params":{}}"#.as_slice(),
        br#"{"method":"models.list","params":{"provider":"aigx-fixture","account":"other"}}"#
            .as_slice(),
        br#"{"method":"account.view","params":{"provider":"aigx-fixture"}}"#.as_slice(),
        br#"{"method":"init","params":{"abi":2}}"#.as_slice(),
        br#"{"params":{"abi":1},"method":"init"}"#.as_slice(),
    ] {
        assert!(matches!(
            invoke_raw(&module, bad),
            Err(Rejected::ResultRange)
        ));
    }
}

#[test]
fn provider_abi_one_roundtrips_exact_ping_bytes() {
    let bytes = fixture(Fixture::default());
    assert_eq!(invoke(&bytes, INPUT).unwrap(), REPLY);
    let mut wrong = INPUT.to_vec();
    wrong[12] ^= 1;
    assert!(matches!(invoke(&bytes, &wrong), Err(Rejected::ResultRange)));
}

#[test]
fn provider_abi_rejects_nonmatching_export_type_and_version() {
    let wrong_type = fixture(Fixture {
        call_export: 0,
        ..Default::default()
    });
    assert!(matches!(invoke(&wrong_type, INPUT), Err(Rejected::Exports)));
    let wrong_version = fixture(Fixture {
        abi: 2,
        ..Default::default()
    });
    assert!(matches!(
        invoke(&wrong_version, INPUT),
        Err(Rejected::AbiVersion)
    ));
}

#[test]
fn provider_abi_rejects_checked_ranges_before_reading_or_writing() {
    let bad_alloc = fixture(Fixture {
        allocator: -1,
        ..Default::default()
    });
    assert!(matches!(
        invoke(&bad_alloc, INPUT),
        Err(Rejected::AllocRange)
    ));
    for (result_ptr, result_len) in [
        (u32::MAX, REPLY.len() as u32),
        (MEMORY_BYTES as u32 - 1, REPLY.len() as u32),
        (OUTPUT_PTR, MAX_MESSAGE as u32 + 1),
        (OUTPUT_PTR, 0),
    ] {
        let bad_result = fixture(Fixture {
            result_ptr,
            result_len,
            ..Default::default()
        });
        assert!(matches!(
            invoke(&bad_result, INPUT),
            Err(Rejected::ResultRange)
        ));
    }
}

#[test]
fn provider_abi_disallows_imports_tables_and_excess_memory() {
    let mut imports_only = b"\0asm\x01\0\0\0".to_vec();
    section(1, &[1, 0x60, 0, 0], &mut imports_only);
    section(2, &[1, 1, b'x', 1, b'y', 0, 0], &mut imports_only);
    assert!(matches!(
        invoke(&imports_only, INPUT),
        Err(Rejected::HostImport)
    ));
    let table = fixture(Fixture {
        table: true,
        ..Default::default()
    });
    assert!(matches!(invoke(&table, INPUT), Err(Rejected::Instance)));
    let oversize = fixture(Fixture {
        memory_pages: 2,
        ..Default::default()
    });
    assert!(matches!(invoke(&oversize, INPUT), Err(Rejected::Instance)));
}

#[test]
fn provider_abi_limits_module_size_and_stops_guest_when_fuel_runs_out() {
    assert!(matches!(
        invoke(&[0; MAX_MODULE + 1], INPUT),
        Err(Rejected::Module)
    ));
    let budget = fixture(Fixture {
        spin: true,
        ..Default::default()
    });
    assert!(matches!(invoke(&budget, INPUT), Err(Rejected::Call)));
}

// Linux CI proof, not a worker launcher: only this integration-test binary
// can enter the child test, and only a byte-identical, repository-authored
// fixture is executed. The pipe is not a production isolation boundary.
#[cfg(target_os = "linux")]
mod separated_process {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        io::{self, Read, Write},
        process::{Child, Command, ExitStatus, Stdio},
        thread,
        time::{Duration, Instant},
    };

    const CHILD_TEST: &str = "separated_process::synthetic_ping_child";
    const NONCE: [u8; 16] = [0xa5; 16];
    const CAP: u64 = 4096;
    const DEADLINE: Duration = Duration::from_secs(20);

    // Reuse the v1 wire layout from a2a_worker_protocol.rs: length
    // prefix, kind, policy, method, nonce, then payload. The child requires
    // exact equality with its internally generated fixture, not merely a
    // digest offered by its parent.
    fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
        let mut bytes = u32::try_from(20 + payload.len())
            .unwrap()
            .to_be_bytes()
            .to_vec();
        bytes.extend([kind, 0, 1, 1]); // request/ACK, policy v1, Ping
        bytes.extend(NONCE);
        bytes.extend_from_slice(payload);
        bytes
    }

    #[test]
    #[ignore = "explicit child entry used only by the Linux integration test"]
    fn synthetic_ping_child() {
        let args = std::env::args_os().collect::<Vec<_>>();
        if !args
            .windows(2)
            .any(|pair| pair[0] == "--exact" && pair[1] == CHILD_TEST)
        {
            return;
        }

        let module = fixture(Fixture::default());
        let expected = frame(1, &module);
        // Read one extra byte at most, the EOF and exact comparison reject
        // truncation, trailing bytes, and alternative module code.
        let mut input = Vec::new();
        io::stdin()
            .lock()
            .take(u64::try_from(expected.len() + 1).unwrap())
            .read_to_end(&mut input)
            .unwrap();
        assert_eq!(input, expected, "unexpected synthetic worker request");

        let reply = invoke(&module, INPUT).unwrap();
        let ack = frame(2, &Sha256::digest(&module));
        // Use stderr directly (not libtest's captured output); stdout is
        // discarded. The bounded test reply follows the ACK as raw bytes.
        let mut output = io::stderr().lock();
        output.write_all(&ack).unwrap();
        output.write_all(&reply).unwrap();
        output.flush().unwrap();
    }

    struct ReapOnDrop(Child);

    impl Drop for ReapOnDrop {
        fn drop(&mut self) {
            if !matches!(self.0.try_wait(), Ok(Some(_))) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
    }

    impl ReapOnDrop {
        fn spawn() -> Self {
            Self(
                Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", CHILD_TEST, "--ignored", "--test-threads=1"])
                    .env_clear()
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap(),
            )
        }

        fn wait_until(&mut self, started: Instant, budget: Duration) -> Option<ExitStatus> {
            loop {
                if let Some(status) = self.0.try_wait().unwrap() {
                    return Some(status);
                }
                if started.elapsed() >= budget {
                    return None;
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
    }

    #[test]
    fn exact_ping_roundtrips_through_a_contained_test_child() {
        let module = fixture(Fixture::default());
        let request = frame(1, &module);
        assert!(request.len() < CAP as usize && request.len() <= 4096);
        let started = Instant::now();
        let mut child = ReapOnDrop::spawn();
        // Initially empty Linux pipe; fixed write below PIPE_BUF. Closing
        // the writer is part of the test protocol, not a cancellable API.
        child.0.stdin.take().unwrap().write_all(&request).unwrap();
        let status = child
            .wait_until(started, DEADLINE)
            .expect("synthetic worker exceeded its deadline");
        assert!(status.success(), "synthetic worker failed: {status}");
        let mut output = Vec::new();
        child
            .0
            .stderr
            .take()
            .unwrap()
            .take(CAP + 1)
            .read_to_end(&mut output)
            .unwrap();
        let mut expected = frame(2, &Sha256::digest(&module));
        expected.extend(REPLY);
        assert_eq!(output, expected);
    }

    #[test]
    fn read_deadline_kills_and_reaps_the_test_child() {
        let started = Instant::now();
        let mut child = ReapOnDrop::spawn();
        // Keep stdin open without sending data to exercise the timeout.
        assert!(child
            .wait_until(started, Duration::from_millis(30))
            .is_none());
        child.0.kill().unwrap();
        let status = child.0.wait().unwrap();
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(9)); // Linux Child::kill sends SIGKILL
        assert_eq!(child.0.try_wait().unwrap(), Some(status)); // already reaped
    }

    // Only the explicit OCI workflow mounts the experimental worker at
    // this absolute path. No operator module paths or command flags enter CI.
    #[cfg(feature = "experimental-a2a-probe")]
    #[test]
    #[ignore = "requires isolated OCI workflow and its fixed worker mount"]
    fn experimental_probe_accepts_only_pinned_synthetic_ping() {
        let module = fixture(Fixture::default());
        let digest = hex::encode(Sha256::digest(&module));
        let spaced_reply = b" \n{ \"result\" : true }\t";
        let spaced_module = fixture_with_reply(
            Fixture {
                result_len: spaced_reply.len() as u32,
                ..Default::default()
            },
            spaced_reply,
        );
        let wrong_reply = br#"{"result":false}"#;
        let wrong_module = fixture_with_reply(
            Fixture {
                result_len: wrong_reply.len() as u32,
                ..Default::default()
            },
            wrong_reply,
        );
        for (request, pin, expected_status, expected_outcome, expected_nonce) in [
            (
                frame(1, &module),
                digest.clone(),
                true,
                "pong",
                Some(hex::encode(NONCE)),
            ),
            (
                frame(1, &spaced_module),
                hex::encode(Sha256::digest(&spaced_module)),
                true,
                "pong",
                Some(hex::encode(NONCE)),
            ),
            (
                frame(1, &wrong_module),
                hex::encode(Sha256::digest(&wrong_module)),
                false,
                "unexpected_reply",
                Some(hex::encode(NONCE)),
            ),
            (
                {
                    let mut bad = frame(1, &module);
                    *bad.last_mut().unwrap() ^= 1;
                    bad
                },
                digest.clone(),
                false,
                "digest_mismatch",
                None,
            ),
            (
                {
                    let mut bad = frame(1, &module);
                    bad.push(0);
                    bad
                },
                digest,
                false,
                "frame_trailing_data",
                None,
            ),
        ] {
            assert!(request.len() < CAP as usize && request.len() <= 4096);
            let started = Instant::now();
            let mut child = ReapOnDrop(
                Command::new("/experimental-a2a-probe")
                    .args(["--policy-v1", &pin])
                    .env_clear()
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            child.0.stdin.take().unwrap().write_all(&request).unwrap();
            let status = child
                .wait_until(started, DEADLINE)
                .expect("probe timed out");
            assert_eq!(status.success(), expected_status);
            let mut output = Vec::new();
            child
                .0
                .stdout
                .take()
                .unwrap()
                .take(513)
                .read_to_end(&mut output)
                .unwrap();
            assert!(output.len() <= 512 && output.ends_with(b"\n"));
            let reply: serde_json::Value = serde_json::from_slice(&output).unwrap();
            assert_eq!(reply["outcome"], expected_outcome);
            assert_eq!(reply["nonce"].as_str(), expected_nonce.as_deref());
        }
    }
}
