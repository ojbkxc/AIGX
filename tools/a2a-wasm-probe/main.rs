//! Explicit experimental companion. Not a sandbox or a gateway command.
//! The parent must provide an isolated OCI process and a bounded deadline.

#[cfg(target_os = "linux")]
mod probe {
    use sha2::{Digest, Sha256};
    use std::io::{self, Read, Write};
    use wasmtime::{Config, Engine, Instance, Module, Store, StoreLimitsBuilder, Trap};

    const V1: u16 = 1;
    const REQUEST_KIND: u8 = 1;
    const PING: u8 = 1;
    const HEAD: usize = 20;
    // Deliberately smaller than the upload/metadata inspection caps.
    const MAX_MODULE: usize = 64 * 1024;
    const MAX_REPLY: usize = 1024;
    const MAX_MEMORY: usize = 1024 * 1024;
    const FUEL: u64 = 100_000;
    const PING_REQUEST: &[u8] = br#"{"method":"ping","params":{}}"#;

    #[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
    #[serde(rename_all = "snake_case")]
    enum Outcome {
        Pong,
        PolicyRejected,
        FrameTruncated,
        FrameTooLarge,
        FrameTrailingData,
        UnsupportedMethod,
        DigestMismatch,
        ModuleRejected,
        ImportsDenied,
        InstantiateFailed,
        ExportMismatch,
        AbiMismatch,
        AllocRange,
        ResultRange,
        FuelExhausted,
        GuestTrap,
        UnexpectedReply,
        IoFailed,
    }

    struct Pin {
        policy: u16,
        digest: [u8; 32],
    }

    struct Request {
        nonce: [u8; 16],
        module: Vec<u8>,
    }

    #[derive(serde::Serialize)]
    struct Reply {
        outcome: Outcome,
        nonce: Option<String>,
    }

    fn operator_pin() -> Result<Pin, Outcome> {
        let mut args = std::env::args_os();
        args.next();
        if args.next().as_deref() != Some(std::ffi::OsStr::new("--policy-v1")) {
            return Err(Outcome::PolicyRejected);
        }
        let text = args
            .next()
            .and_then(|arg| arg.into_string().ok())
            .filter(|text| text.len() == 64)
            .ok_or(Outcome::PolicyRejected)?;
        if args.next().is_some() {
            return Err(Outcome::PolicyRejected);
        }
        let mut digest = [0; 32];
        hex::decode_to_slice(text, &mut digest).map_err(|_| Outcome::PolicyRejected)?;
        Ok(Pin { policy: V1, digest })
    }

    fn read_request(mut input: impl Read, pin: &Pin) -> Result<Request, Outcome> {
        let mut prefix = [0; 4];
        input.read_exact(&mut prefix).map_err(read_error)?;
        let body_len = u32::from_be_bytes(prefix) as usize;
        if body_len > HEAD + MAX_MODULE {
            return Err(Outcome::FrameTooLarge);
        }
        if body_len <= HEAD {
            return Err(Outcome::FrameTruncated);
        }
        let mut head = [0; HEAD];
        input.read_exact(&mut head).map_err(read_error)?;
        if head[0] != REQUEST_KIND || u16::from_be_bytes([head[1], head[2]]) != pin.policy {
            return Err(Outcome::PolicyRejected);
        }
        if head[3] != PING {
            return Err(Outcome::UnsupportedMethod);
        }
        let mut module = vec![0; body_len - HEAD];
        input.read_exact(&mut module).map_err(read_error)?;
        if input.read(&mut [0; 1]).map_err(read_error)? != 0 {
            return Err(Outcome::FrameTrailingData);
        }
        let digest: [u8; 32] = Sha256::digest(&module).into();
        if digest != pin.digest {
            return Err(Outcome::DigestMismatch);
        }
        let mut nonce = [0; 16];
        nonce.copy_from_slice(&head[4..]);
        Ok(Request { nonce, module })
    }

    fn read_error(error: io::Error) -> Outcome {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            Outcome::FrameTruncated
        } else {
            Outcome::IoFailed
        }
    }

    fn range(ptr: u32, length: usize, size: usize) -> Option<std::ops::Range<usize>> {
        if length == 0 || length > MAX_REPLY {
            return None;
        }
        let start = ptr as usize;
        let end = start.checked_add(length)?;
        (end <= size).then_some(start..end)
    }

    fn trap(error: wasmtime::Error) -> Outcome {
        if error.downcast_ref::<Trap>() == Some(&Trap::OutOfFuel) {
            Outcome::FuelExhausted
        } else {
            Outcome::GuestTrap
        }
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct PingEnvelope {
        result: bool,
    }

    fn check_ping_reply(bytes: &[u8]) -> Result<(), Outcome> {
        // Serde structs can also deserialize from sequences. ABI replies
        // must be an object, with exactly one key (duplicate keys reject).
        let first = bytes
            .iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace());
        if first != Some(b'{') {
            return Err(Outcome::UnexpectedReply);
        }
        match serde_json::from_slice::<PingEnvelope>(bytes) {
            Ok(PingEnvelope { result: true }) => Ok(()),
            _ => Err(Outcome::UnexpectedReply),
        }
    }

    fn ping(module: &[u8]) -> Result<(), Outcome> {
        let mut config = Config::new();
        config.consume_fuel(true);
        let engine = Engine::new(&config).map_err(|_| Outcome::ModuleRejected)?;
        let module = Module::from_binary(&engine, module).map_err(|_| Outcome::ModuleRejected)?;
        if module.imports().next().is_some() {
            return Err(Outcome::ImportsDenied);
        }
        let mut store = Store::new(
            &engine,
            StoreLimitsBuilder::new()
                .memory_size(MAX_MEMORY)
                .memories(1)
                .tables(0)
                .instances(1)
                .build(),
        );
        store.limiter(|limits| limits);
        store
            .set_fuel(FUEL)
            .map_err(|_| Outcome::InstantiateFailed)?;
        let instance = Instance::new(&mut store, &module, &[]).map_err(|error| {
            let failure = trap(error);
            if failure == Outcome::FuelExhausted {
                failure
            } else {
                Outcome::InstantiateFailed
            }
        })?;
        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or(Outcome::ExportMismatch)?;
        let abi = instance
            .get_typed_func::<(), i32>(&mut store, "a2a_abi_version")
            .map_err(|_| Outcome::ExportMismatch)?;
        let alloc = instance
            .get_typed_func::<i32, i32>(&mut store, "a2a_alloc")
            .map_err(|_| Outcome::ExportMismatch)?;
        let call = instance
            .get_typed_func::<(i32, i32), i64>(&mut store, "a2a_call")
            .map_err(|_| Outcome::ExportMismatch)?;
        if abi.call(&mut store, ()).map_err(trap)? != 1 {
            return Err(Outcome::AbiMismatch);
        }
        let len = PING_REQUEST.len() as i32;
        let ptr = alloc.call(&mut store, len).map_err(trap)?;
        let dst = range(ptr as u32, PING_REQUEST.len(), memory.data_size(&store))
            .ok_or(Outcome::AllocRange)?;
        memory
            .write(&mut store, dst.start, PING_REQUEST)
            .map_err(|_| Outcome::AllocRange)?;
        let packed = call.call(&mut store, (ptr, len)).map_err(trap)? as u64;
        let src = range(
            packed as u32,
            (packed >> 32) as usize,
            memory.data_size(&store),
        )
        .ok_or(Outcome::ResultRange)?;
        check_ping_reply(&memory.data(&store)[src])
    }

    pub(super) fn run() -> std::process::ExitCode {
        let reply = match operator_pin().and_then(|pin| read_request(io::stdin().lock(), &pin)) {
            Ok(request) => Reply {
                outcome: ping(&request.module).err().unwrap_or(Outcome::Pong),
                nonce: Some(hex::encode(request.nonce)),
            },
            Err(outcome) => Reply {
                outcome,
                nonce: None,
            },
        };
        let mut stdout = io::stdout().lock();
        if serde_json::to_writer(&mut stdout, &reply).is_err()
            || stdout.write_all(b"\n").is_err()
            || stdout.flush().is_err()
        {
            return std::process::ExitCode::FAILURE;
        }
        if reply.outcome == Outcome::Pong {
            std::process::ExitCode::SUCCESS
        } else {
            std::process::ExitCode::FAILURE
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn ping_reply_must_be_the_sdk_object_with_boolean_true() {
            assert_eq!(check_ping_reply(br#"{"result":true}"#), Ok(()));
            assert_eq!(check_ping_reply(b" \t{ \"result\" : true }\n"), Ok(()));
            for invalid in [
                br#"{"result":false}"#.as_slice(),
                br#"{"result":"true"}"#,
                br#"{"result":{"pong":true}}"#,
                br#"{"ok":true,"result":true}"#,
                br#"{"error":null,"result":true}"#,
                br#"{"result":true,"result":true}"#,
                br#"{"result":true,"res\u0075lt":true}"#,
                br#"{"result":true"#,
                br#"{"result":true} false"#,
                b"[true]",
                b"true",
                b"{}",
            ] {
                assert_eq!(check_ping_reply(invalid), Err(Outcome::UnexpectedReply));
            }
        }

        #[test]
        fn malformed_frames_fail_before_loading_a_module() {
            use std::io::Cursor;

            let pin = Pin {
                policy: V1,
                digest: [0; 32],
            };
            let too_large = ((HEAD + MAX_MODULE + 1) as u32).to_be_bytes();
            assert_eq!(
                read_request(Cursor::new(too_large), &pin).err(),
                Some(Outcome::FrameTooLarge)
            );
            let mut request = ((HEAD + 1) as u32).to_be_bytes().to_vec();
            request.extend([REQUEST_KIND, 0, 1, PING]);
            request.extend([0; 17]);
            assert_eq!(
                read_request(Cursor::new(request), &pin).err(),
                Some(Outcome::DigestMismatch)
            );
        }
    }
}

#[cfg(target_os = "linux")]
fn main() -> std::process::ExitCode {
    probe::run()
}

#[cfg(not(target_os = "linux"))]
fn main() -> std::process::ExitCode {
    eprintln!("This isolated probe is Linux-only.");
    std::process::ExitCode::FAILURE
}
