mod cancel_fixture {
    use super::load_atomcode_module;
    use anyhow::{anyhow, ensure, Result};
    use serde_json::{json, Value};
    use wasmtime::{
        Caller, Engine, Extern, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    };

    const MAX: usize = 1024;
    const CANCEL: &[u8] = br#"{"method":"login.cancel","params":{}}"#;
    const POLL: &[u8] = br#"{"method":"login.poll","params":{}}"#;
    const UNSUPPORTED: &[u8] =
        br#"{"method":"login.start","params":{"payload":{"methodIndex":1}}}"#;

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct Record {
        revision: u64,
        value: Option<&'static str>,
    }

    #[derive(Clone, Copy)]
    enum Op {
        Get,
        Cas,
    }

    struct Fixture {
        limits: StoreLimits,
        record: Record,
        stale_replacement: Option<Record>,
        permitted: &'static [Op],
        used: usize,
        pending: Option<Vec<u8>>,
    }

    fn memory(caller: &mut Caller<'_, Fixture>) -> Result<Memory> {
        caller
            .get_export("memory")
            .and_then(Extern::into_memory)
            .ok_or_else(|| anyhow!("guest memory unavailable"))
    }

    fn host_call(mut caller: Caller<'_, Fixture>, ptr: i32, len: i32) -> Result<i32> {
        let len = usize::try_from(len)?;
        ensure!((1..=MAX).contains(&len), "unexpected host-call size");
        let mut bytes = [0; MAX];
        memory(&mut caller)?.read(&caller, usize::try_from(ptr)?, &mut bytes[..len])?;
        let request: Value =
            serde_json::from_slice(&bytes[..len]).map_err(|_| anyhow!("invalid host call"))?;
        let host = caller.data_mut();
        ensure!(host.pending.is_none(), "reply already pending");
        let op = host
            .permitted
            .get(host.used)
            .copied()
            .ok_or_else(|| anyhow!("extra host call"))?;
        let reply = match op {
            Op::Get => {
                ensure!(
                    request
                        == json!({"method":"state.get","params":{
                            "scope":"login","key":"authorization","schema":1
                        }}),
                    "unexpected state.get request"
                );
                json!({"result":{"revision":host.record.revision,"schema":1,"compatible":true,
                    "value":host.record.value.map(|s| json!({"upstream_state":s}))}})
            }
            Op::Cas => {
                let expected = host.record.revision;
                ensure!(
                    request
                        == json!({"method":"state.compare_exchange","params":{
                            "scope":"login","key":"authorization","schema":1,
                            "revision":expected,"value":null,"ttl_ms":1000
                        }}),
                    "unexpected state.compare_exchange request"
                );
                if let Some(record) = host.stale_replacement.take() {
                    ensure!(record.revision > expected, "replacement must be newer");
                    host.record = record;
                }
                let updated = expected == host.record.revision;
                if updated {
                    host.record = Record {
                        revision: expected
                            .checked_add(1)
                            .ok_or_else(|| anyhow!("revision overflow"))?,
                        value: None,
                    };
                }
                json!({"result":{"updated":updated}})
            }
        };
        let bytes = serde_json::to_vec(&reply)?;
        ensure!(
            (1..=MAX).contains(&bytes.len()),
            "host reply exceeded limit"
        );
        let len = i32::try_from(bytes.len())?;
        host.pending = Some(bytes);
        host.used += 1;
        Ok(len)
    }

    fn host_read(mut caller: Caller<'_, Fixture>, ptr: i32, capacity: i32) -> Result<i32> {
        let bytes = caller
            .data_mut()
            .pending
            .take()
            .ok_or_else(|| anyhow!("no pending reply"))?;
        ensure!(
            usize::try_from(capacity)? == bytes.len(),
            "unexpected reply capacity"
        );
        memory(&mut caller)?.write(&mut caller, usize::try_from(ptr)?, &bytes)?;
        Ok(capacity)
    }

    fn run(
        engine: &Engine,
        module: &Module,
        req: &[u8],
        permitted: &'static [Op],
        record: Record,
        stale_replacement: Option<Record>,
    ) -> Result<(Value, Record)> {
        let limits = StoreLimitsBuilder::new()
            .memory_size(64 * 1024 * 1024)
            .memories(1)
            .tables(1)
            .table_elements(8192)
            .instances(1)
            .build();
        let mut store = Store::new(
            engine,
            Fixture {
                limits,
                record,
                stale_replacement,
                permitted,
                used: 0,
                pending: None,
            },
        );
        store.limiter(|fixture| &mut fixture.limits);
        store.set_fuel(20_000_000)?;
        let mut linker = Linker::new(engine);
        linker.func_wrap("agent2api", "call", host_call)?;
        linker.func_wrap("agent2api", "read", host_read)?;
        let instance = linker.instantiate(&mut store, module)?;
        let abi = instance.get_typed_func::<(), i32>(&mut store, "a2a_abi_version")?;
        ensure!(abi.call(&mut store, ())? == 1, "unexpected guest ABI");
        let alloc = instance.get_typed_func::<i32, i32>(&mut store, "a2a_alloc")?;
        let call = instance.get_typed_func::<(i32, i32), i64>(&mut store, "a2a_call")?;
        let mem = instance
            .get_memory(&mut store, "memory")
            .ok_or_else(|| anyhow!("missing memory"))?;
        ensure!((1..=MAX).contains(&req.len()), "unexpected request size");
        let len = i32::try_from(req.len())?;
        let ptr = alloc.call(&mut store, len)?;
        ensure!(ptr > 0, "invalid guest allocation");
        mem.write(&mut store, usize::try_from(ptr)?, req)?;
        let packed = call.call(&mut store, (ptr, len))? as u64;
        let len = (packed >> 32) as usize;
        ensure!((1..=MAX).contains(&len), "unexpected guest reply size");
        let mut bytes = [0; MAX];
        mem.read(&store, packed as u32 as usize, &mut bytes[..len])?;
        let reply: Value =
            serde_json::from_slice(&bytes[..len]).map_err(|_| anyhow!("invalid guest reply"))?;
        ensure!(
            store.data().used == permitted.len()
                && store.data().pending.is_none()
                && store.data().stale_replacement.is_none(),
            "incomplete fixture state protocol"
        );
        ensure!(
            reply.as_object().is_some_and(|fields| fields.len() == 1),
            "unexpected reply envelope"
        );
        Ok((reply, store.data().record.clone()))
    }

    #[test]
    #[ignore = "exact pinned package, network-none synthetic fixture only"]
    fn original_atomcode_login_cancel() -> Result<()> {
        let (engine, module) = load_atomcode_module()?;
        let mut slots = [
            Record {
                revision: 10,
                value: Some("offline-flow-A"),
            },
            Record {
                revision: 20,
                value: Some("offline-flow-B"),
            },
        ];
        let untouched_b = slots[1].clone();
        // Scope binds on the host before dispatch. The guest cannot name another flow.
        let (reply, a) = run(
            &engine,
            &module,
            CANCEL,
            &[Op::Get, Op::Cas],
            slots[0].clone(),
            None,
        )?;
        slots[0] = a;
        ensure!(
            reply == json!({"result":null})
                && slots[0]
                    == (Record {
                        revision: 11,
                        value: None
                    })
                && slots[1] == untouched_b,
            "cancel must mutate A only"
        );
        let (reply, a) = run(&engine, &module, POLL, &[Op::Get], slots[0].clone(), None)?;
        ensure!(
            reply["result"]["state"] == "failed" && a == slots[0] && slots[1] == untouched_b,
            "cancelled flow must fail poll without other calls"
        );
        let newer_b = Record {
            revision: 21,
            value: Some("offline-newer-B"),
        };
        let (reply, b) = run(
            &engine,
            &module,
            CANCEL,
            &[Op::Get, Op::Cas],
            slots[1].clone(),
            Some(newer_b.clone()),
        )?;
        ensure!(
            reply["error"]["message"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
                && b == newer_b,
            "stale cancel must reject and preserve the newer flow"
        );
        let (reply, a) = run(&engine, &module, UNSUPPORTED, &[], slots[0].clone(), None)?;
        ensure!(
            reply["error"]["status"] == 400 && a == slots[0],
            "unsupported login method must reject before any host call"
        );
        println!("pinned-atomcode-offline-login-cancel-verified cases=4 flows=2");
        Ok(())
    }
}
