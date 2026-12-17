// Test-only. Instantiate this only with the repository-owned fixed guest,
// leaving the existing no-import probe and its gate unchanged.
use anyhow::{anyhow, ensure, Result};
use wasmtime::{Caller, Extern, ExternType, Linker, Memory, Module, StoreLimits};

const MAX_HOST_JSON: usize = 1024;
const OK: &[u8] = br#"{"result":true}"#;
const DENIED: &[u8] = br#"{"error":{"code":"denied","message":"not available"}}"#;

struct TestHost {
    limits: StoreLimits,
    pending: Option<&'static [u8]>,
}

fn verify_fixed_imports(module: &Module) -> Result<()> {
    let (mut call, mut read) = (false, false);
    for import in module.imports() {
        let seen = match (import.module(), import.name()) {
            ("agent2api", "call") => &mut call,
            ("agent2api", "read") => &mut read,
            _ => return Err(anyhow!("unexpected fixture import")),
        };
        ensure!(!*seen, "duplicate fixture import");
        *seen = true;
        let ExternType::Func(signature) = import.ty() else {
            return Err(anyhow!("non-function fixture import"));
        };
        ensure!(
            signature.params().count() == 2
                && signature
                    .params()
                    .all(|t| matches!(t, wasmtime::ValType::I32))
                && signature.results().count() == 1
                && signature
                    .results()
                    .all(|t| matches!(t, wasmtime::ValType::I32)),
            "unexpected fixture import signature"
        );
    }
    ensure!(call && read, "fixture must import exactly call and read");
    Ok(())
}

fn memory(caller: &mut Caller<'_, TestHost>) -> Result<Memory> {
    match caller.get_export("memory") {
        Some(Extern::Memory(memory)) => Ok(memory),
        _ => Err(anyhow!("fixture memory export absent")),
    }
}

fn checked_range(
    ptr: i32,
    len: i32,
    max: usize,
    memory_size: usize,
) -> Result<std::ops::Range<usize>> {
    let start = usize::try_from(ptr)?;
    let len = usize::try_from(len)?;
    ensure!(len <= max, "fixture buffer exceeds limit");
    let end = start
        .checked_add(len)
        .ok_or_else(|| anyhow!("fixture invalid range"))?;
    ensure!(end <= memory_size, "fixture invalid range");
    Ok(start..end)
}

fn call(mut caller: Caller<'_, TestHost>, ptr: i32, len: i32) -> Result<i32> {
    let memory = memory(&mut caller)?;
    let range = checked_range(ptr, len, MAX_HOST_JSON, memory.data_size(&caller))?;
    let packet: serde_json::Value = serde_json::from_slice(&memory.data(&caller)[range])
        .map_err(|_| anyhow!("invalid fixture request JSON"))?;
    let method = packet
        .get("method")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| anyhow!("fixture method must be a string"))?;
    let success = method == "fixture.constant"
        && packet
            .get("params")
            .and_then(serde_json::Value::as_object)
            .is_some_and(|m| m.is_empty());
    let reply = if success { OK } else { DENIED };
    caller.data_mut().pending = Some(reply);
    Ok(reply.len() as i32)
}

fn read(mut caller: Caller<'_, TestHost>, ptr: i32, capacity: i32) -> Result<i32> {
    let memory = memory(&mut caller)?;
    let start = usize::try_from(ptr)?;
    let capacity = usize::try_from(capacity)?;
    let reply = caller.data_mut().pending.take().unwrap_or_default();
    ensure!(reply.len() <= capacity, "fixture destination too short");
    // Validate the bytes actually written, including zero bytes for an empty read.
    ensure!(
        start
            .checked_add(reply.len())
            .is_some_and(|end| end <= memory.data_size(&caller)),
        "fixture invalid destination"
    );
    if !reply.is_empty() {
        memory.write(&mut caller, start, reply)?;
    }
    Ok(reply.len() as i32)
}

fn bind(linker: &mut Linker<TestHost>) -> Result<()> {
    linker.func_wrap("agent2api", "call", call)?;
    linker.func_wrap("agent2api", "read", read)?;
    Ok(())
}

use super::{export, section, MEMORY_BYTES, SMOKE_FUEL};
use wasmtime::{Config, Engine, Instance, Store, StoreLimitsBuilder, TypedFunc};

const REQUEST: &[u8] = br#"{"method":"fixture.constant","params":{}}"#;
const WRONG: &[u8] = br#"{"method":"fixture.other","params":{"data":"not echoed"}}"#;
const INPUT: i32 = 1024;
const OUTPUT: i32 = 4096;

fn owned_guest(namespace: &[u8], wrong_signature: bool) -> Vec<u8> {
    let mut wasm = b"\0asm\x01\0\0\0".to_vec();
    section(
        1,
        &[2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f],
        &mut wasm,
    );
    let mut imports = vec![2];
    for (name, ty) in [
        (b"call".as_slice(), 0),
        (b"read".as_slice(), u8::from(wrong_signature)),
    ] {
        super::blob(namespace, &mut imports);
        super::blob(name, &mut imports);
        imports.extend([0, ty]);
    }
    section(2, &imports, &mut wasm);
    section(3, &[2, 0, 0], &mut wasm);
    section(5, &[1, 1, 1, 1], &mut wasm);
    let mut exports = vec![3];
    export(b"memory", 2, 0, &mut exports);
    export(b"test_call", 0, 2, &mut exports);
    export(b"test_read", 0, 3, &mut exports);
    section(7, &exports, &mut wasm);
    let mut code = vec![2];
    for i in [0u8, 1] {
        let mut forward = vec![0, 0x20, 0]; // locals; get ptr
        if i == 0 || !wrong_signature {
            forward.extend([0x20, 1]); // also pass length / capacity
        }
        forward.extend([0x10, i, 0x0b]); // call exact import; end
        super::blob(&forward, &mut code);
    }
    section(10, &code, &mut wasm);
    wasm
}

struct Guest {
    store: Store<TestHost>,
    memory: Memory,
    call: TypedFunc<(i32, i32), i32>,
    read: TypedFunc<(i32, i32), i32>,
}

fn engine() -> Result<Engine> {
    let mut config = Config::new();
    config.consume_fuel(true);
    Engine::new(&config)
}

impl Guest {
    fn fresh(engine: &Engine, module: &Module) -> Result<Self> {
        verify_fixed_imports(module)?;
        let limits = StoreLimitsBuilder::new()
            .memory_size(MEMORY_BYTES)
            .memories(1)
            .tables(0)
            .instances(1)
            .build();
        let mut store = Store::new(
            engine,
            TestHost {
                limits,
                pending: None,
            },
        );
        store.limiter(|host| &mut host.limits);
        store.set_fuel(SMOKE_FUEL)?;
        let mut linker = Linker::new(engine);
        bind(&mut linker)?;
        let instance: Instance = linker.instantiate(&mut store, module)?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or_else(|| anyhow!("test memory missing"))?;
        let call = instance.get_typed_func(&mut store, "test_call")?;
        let read = instance.get_typed_func(&mut store, "test_read")?;
        Ok(Self {
            store,
            memory,
            call,
            read,
        })
    }

    fn submit(&mut self, request: &[u8]) -> Result<i32> {
        self.memory
            .write(&mut self.store, INPUT as usize, request)?;
        self.call
            .call(&mut self.store, (INPUT, request.len() as i32))
    }

    fn read(&mut self, ptr: i32, capacity: i32) -> Result<i32> {
        self.read.call(&mut self.store, (ptr, capacity))
    }

    fn received(&self, len: usize) -> &[u8] {
        &self.memory.data(&self.store)[OUTPUT as usize..OUTPUT as usize + len]
    }
}

#[test]
fn owned_import_abi_replaces_and_drains_a_fixed_reply() -> Result<()> {
    let engine = engine()?;
    let module = Module::from_binary(&engine, &owned_guest(b"agent2api", false))?;
    let mut guest = Guest::fresh(&engine, &module)?;
    let sentinel = [0x4a; 80];
    guest
        .memory
        .write(&mut guest.store, OUTPUT as usize, &sentinel)?;
    assert_eq!(guest.read(OUTPUT, 80)?, 0);
    assert_eq!(guest.received(80), sentinel);
    assert_eq!(guest.submit(REQUEST)? as usize, OK.len());
    let mut fresh = Guest::fresh(&engine, &module)?;
    assert_eq!(fresh.read(OUTPUT, 80)?, 0);
    assert_eq!(guest.submit(WRONG)? as usize, DENIED.len());
    assert_eq!(guest.read(OUTPUT, 80)? as usize, DENIED.len());
    assert_eq!(guest.received(DENIED.len()), DENIED);
    assert_eq!(
        guest.received(DENIED.len() + 1)[DENIED.len()],
        sentinel[DENIED.len()]
    );
    assert_eq!(guest.read(OUTPUT, 80)?, 0);
    assert_eq!(guest.received(DENIED.len()), DENIED);
    assert_eq!(guest.submit(REQUEST)? as usize, OK.len());
    assert_eq!(guest.read(OUTPUT, OK.len() as i32)? as usize, OK.len());
    assert_eq!(guest.received(OK.len()), OK);
    Ok(())
}

#[test]
fn owned_import_abi_rejects_bad_calls_and_destinations() -> Result<()> {
    let engine = engine()?;
    let module = Module::from_binary(&engine, &owned_guest(b"agent2api", false))?;
    for (ptr, capacity) in [
        (-1, 64),
        (OUTPUT, -1),
        (OUTPUT, 1),
        (MEMORY_BYTES as i32 - 1, 64),
    ] {
        let mut guest = Guest::fresh(&engine, &module)?;
        guest.submit(REQUEST)?;
        assert!(guest.read(ptr, capacity).is_err());
        assert_eq!(guest.received(OK.len()), [0; OK.len()]);
    }
    for request in [b"not JSON".as_slice(), br#"{"method":false}"#.as_slice()] {
        let mut guest = Guest::fresh(&engine, &module)?;
        assert!(guest.submit(request).is_err());
    }
    for (ptr, len) in [
        (-1, 1),
        (INPUT, -1),
        (INPUT, 1025),
        (MEMORY_BYTES as i32 - 1, 2),
    ] {
        let mut guest = Guest::fresh(&engine, &module)?;
        assert!(guest.call.call(&mut guest.store, (ptr, len)).is_err());
    }
    Ok(())
}

#[test]
fn owned_import_abi_rejects_unknown_namespace_or_function_type() -> Result<()> {
    let engine = engine()?;
    for bytes in [
        owned_guest(b"fixture", false),
        owned_guest(b"agent2api", true),
    ] {
        let module = Module::from_binary(&engine, &bytes)?;
        assert!(verify_fixed_imports(&module).is_err());
    }
    Ok(())
}
