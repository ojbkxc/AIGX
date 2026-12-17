//! Test-only ABI exercise for a repository-authored synthetic module.
//! There is no file input, production host, plugin activation or host import.
use std::ops::Range;

use wasmtime::{Config, Engine, Instance, Module, Store, StoreLimits, StoreLimitsBuilder};

const INPUT: &[u8] = br#"{"method":"ping","params":{}}"#;
const REPLY: &[u8] = br#"{"ok":true,"result":{"pong":true}}"#;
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
    let reply = &memory.data(&store)[result];
    if reply != REPLY {
        return Err(Rejected::UnexpectedReply);
    }
    Ok(reply.to_vec())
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
    // Function checks the exact payload byte-for-byte: any mismatch leaves
    // the block and returns zero length. Only fixed ping returns the fixture.
    let mut call = vec![0, 0x02, 0x40, 0x20, 1]; // locals=0; block; local.get 1
    constant(0x41, INPUT.len() as i64, &mut call);
    call.extend([0x47, 0x0d, 0]); // i32.ne; br_if 0
    for (offset, byte) in INPUT.iter().copied().enumerate() {
        call.extend([0x20, 0, 0x2d, 0]); // local.get 0; i32.load8_u align=0
        leb(offset as u64, &mut call);
        constant(0x41, i64::from(byte), &mut call);
        call.extend([0x47, 0x0d, 0]);
    }
    let packed = (u64::from(f.result_len) << 32) | u64::from(f.result_ptr);
    constant(0x42, packed as i64, &mut call);
    call.extend([0x0f, 0x0b]); // return; end block
    constant(0x42, 0, &mut call);
    call.push(0x0b);
    if f.spin {
        // A synthetic nonterminating loop has no I/O. Fuel traps before
        // the statically typed fallback result could be reached.
        call = vec![0, 0x03, 0x40, 0x0c, 0, 0x0b, 0x42, 0, 0x0b];
    }
    blob(&call, &mut code);
    section(10, &code, &mut bytes);
    let mut data = vec![1, 0]; // one active data segment for memory index 0
    constant(0x41, i64::from(OUTPUT_PTR), &mut data);
    data.push(0x0b);
    blob(REPLY, &mut data);
    section(11, &data, &mut bytes);
    bytes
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
