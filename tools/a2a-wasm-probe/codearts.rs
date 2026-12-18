//! Fixed CodeArts discovery semantics shared by two offline CI entry points.
use anyhow::{anyhow, ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::{fs, io::Read};
use wasmtime::{
    Caller, Config, Engine, ExternType, Linker, Module, Store, StoreLimits, StoreLimitsBuilder,
    ValType,
};

const MODULE: &str = "/verified-codearts.wasm";
const MODULE_SIZE: usize = 606_258;
const SHA: &str = "fbc3af1c45cabebe910e405ba301262b73aac5bbc7fa0c65775d843190b08760";
pub(super) const PROVIDER_INFO: &[u8] =
    br#"{"method":"provider.info","params":{"provider":"codearts"}}"#;
const MAX_REPLY: usize = 32 * 1024;

// Independent exact result gate. Presence of metadata never grants a capability.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply<T> {
    result: T,
}

#[derive(serde::Deserialize)]
struct Metadata {
    id: String,
    label: String,
    capabilities: serde_json::Map<String, serde_json::Value>,
}

struct State {
    limits: StoreLimits,
    attempted_host_calls: u8,
}

pub(super) fn isolated() -> Result<()> {
    let interfaces = fs::read_dir("/sys/class/net")?.collect::<std::io::Result<Vec<_>>>()?;
    ensure!(
        interfaces.len() == 1 && interfaces[0].file_name() == "lo",
        "network must be isolated"
    );
    ensure!(
        std::env::var("AIGX_PINNED_DISCOVERY_OCI").as_deref() == Ok("1"),
        "explicit CI opt-in required"
    );
    Ok(())
}

pub(super) fn validate_artifact(data: &[u8]) -> Result<()> {
    ensure!(
        data.len() == MODULE_SIZE && hex::encode(Sha256::digest(data)) == SHA,
        "wrong pinned module"
    );
    Ok(())
}

fn verify_imports(module: &Module) -> Result<()> {
    let mut found = [false; 2];
    for import in module.imports() {
        let index = match (import.module(), import.name()) {
            ("agent2api", "call") => 0,
            ("agent2api", "read") => 1,
            _ => return Err(anyhow!("unexpected original module import")),
        };
        ensure!(
            !std::mem::replace(&mut found[index], true),
            "duplicate import"
        );
        let ExternType::Func(ty) = import.ty() else {
            return Err(anyhow!("wrong import kind"));
        };
        ensure!(
            ty.params().count() == 2
                && ty.params().all(|ty| matches!(ty, ValType::I32))
                && ty.results().count() == 1
                && ty.results().all(|ty| matches!(ty, ValType::I32)),
            "wrong import signature"
        );
    }
    ensure!(found == [true; 2], "missing expected imports");
    Ok(())
}

fn deny(mut caller: Caller<'_, State>, _: i32, _: i32) -> Result<i32> {
    let state = caller.data_mut();
    state.attempted_host_calls = state.attempted_host_calls.saturating_add(1);
    Err(anyhow!("host calls are disabled for this discovery check"))
}

pub(super) fn decode_result<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    ensure!(
        bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{'),
        "expected result object"
    );
    let reply: Reply<T> =
        serde_json::from_slice(bytes).map_err(|_| anyhow!("invalid metadata shape"))?;
    Ok(reply.result)
}

pub(super) fn check_metadata(bytes: &[u8]) -> Result<Summary> {
    let result: Metadata = decode_result(bytes)?;
    ensure!(result.id == "codearts", "wrong provider identity");
    ensure!(
        !result.label.trim().is_empty()
            && result.label.len() <= 256
            && !result.label.chars().any(char::is_control),
        "bad provider label"
    );
    ensure!(
        result.capabilities.len() <= 128,
        "too many advertised capabilities"
    );
    Ok(Summary {
        provider: result.id,
        label: result.label,
        advertised_capabilities: result.capabilities.len(),
    })
}

#[derive(serde::Serialize)]
pub(super) struct Summary {
    provider: String,
    label: String,
    advertised_capabilities: usize,
}

pub(super) fn invoke_discovery<T>(
    engine: &Engine,
    module: &Module,
    request: &[u8],
    check: fn(&[u8]) -> Result<T>,
) -> Result<T> {
    let (result, host_calls) = invoke_observed(engine, module, request, check)?;
    ensure!(
        host_calls == 0,
        "original plugin attempted a disabled host call"
    );
    result
}

pub(super) fn invoke_observed<T>(
    engine: &Engine,
    module: &Module,
    request: &[u8],
    check: fn(&[u8]) -> Result<T>,
) -> Result<(Result<T>, u8)> {
    let limits = StoreLimitsBuilder::new()
        .memory_size(64 * 1024 * 1024)
        .memories(1)
        .tables(1)
        .table_elements(8192)
        .instances(1)
        .build();
    let mut store = Store::new(
        engine,
        State {
            limits,
            attempted_host_calls: 0,
        },
    );
    store.limiter(|host| &mut host.limits);
    store.set_fuel(20_000_000)?;
    let mut linker = Linker::new(engine);
    linker.func_wrap("agent2api", "call", deny)?;
    linker.func_wrap("agent2api", "read", deny)?;
    let result = (|| -> Result<T> {
        let instance = linker
            .instantiate(&mut store, module)
            .map_err(|_| anyhow!("module initialization failed"))?;
        let abi = instance.get_typed_func::<(), i32>(&mut store, "a2a_abi_version")?;
        ensure!(abi.call(&mut store, ())? == 1, "wrong ABI version");
        let alloc = instance.get_typed_func::<i32, i32>(&mut store, "a2a_alloc")?;
        let call = instance.get_typed_func::<(i32, i32), i64>(&mut store, "a2a_call")?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .context("missing memory export")?;
        let len = request.len() as i32;
        let ptr = alloc.call(&mut store, len)?;
        memory.write(&mut store, usize::try_from(ptr)?, request)?;
        let packed = call.call(&mut store, (ptr, len))? as u64;
        let begin = packed as u32 as usize;
        let len = (packed >> 32) as usize;
        ensure!(
            (1..=MAX_REPLY).contains(&len),
            "unexpected metadata response size"
        );
        let end = begin.checked_add(len).context("metadata range overflow")?;
        let result = memory
            .data(&store)
            .get(begin..end)
            .context("metadata range outside memory")?;
        check(result)
    })();
    Ok((
        result.map_err(|_| anyhow!("pinned offline plugin call failed")),
        store.data().attempted_host_calls,
    ))
}

pub(super) fn load_module() -> Result<(Engine, Module)> {
    // The isolated supervisor must supply this exact read-only bind mount.
    let metadata = fs::symlink_metadata(MODULE)?;
    ensure!(
        metadata.is_file()
            && metadata.permissions().readonly()
            && metadata.len() == MODULE_SIZE as u64,
        "expected a read-only regular pinned module"
    );
    let mut bytes = Vec::with_capacity(MODULE_SIZE);
    fs::File::open(MODULE)?
        .take((MODULE_SIZE + 1) as u64)
        .read_to_end(&mut bytes)?;
    validate_artifact(&bytes)?;
    compile_pinned_bytes(&bytes)
}

pub(super) fn compile_pinned_bytes(bytes: &[u8]) -> Result<(Engine, Module)> {
    let mut config = Config::new();
    config.consume_fuel(true);
    let engine = Engine::new(&config)?;
    let module =
        Module::from_binary(&engine, bytes).map_err(|_| anyhow!("module compilation failed"))?;
    verify_imports(&module)?;
    Ok((engine, module))
}
