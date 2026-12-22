//! Synthetic-only provider.info in the same pinned, networkless OCI worker as
//! the existing hosted worker fixture. No file/path or package input is accepted.

use anyhow::{ensure, Context, Result};
use ring::signature::{Ed25519KeyPair, KeyPair};
use std::fs::{self, File};
use std::io::Read;
use std::sync::atomic::AtomicU32;

use super::super::provider_checkin_evidence::{PendingObservation, Refusal, Scope, Trust, DOMAIN};
use super::*;

const WORKER: &str = "/fixture/aigx";
const CONTROLLER: &str = "/fixture/controller";

const NOW: i64 = 1_800_000_000_000;
const PROVIDER: &str = "synthetic-host-controlled-daily";
const ARCHIVE: &[u8] = b"aigx-hosted-synthetic-provider-info-only\0";

fn fixture_descriptor() -> Value {
    json!({
        "id": PROVIDER,
        "capabilities": {"checkin":false, "claims":true},
        "checkin": {"daily":true, "modes":["keepalive","claim","full"], "plans":false}
    })
}

fn unsigned_leb(mut n: usize, out: &mut Vec<u8>) {
    while n >= 128 {
        out.push((n as u8 & 127) | 128);
        n >>= 7;
    }
    out.push(n as u8);
}

fn signed_leb(mut n: i64, out: &mut Vec<u8>) {
    loop {
        let low = (n & 127) as u8;
        n >>= 7;
        let finished = (n == 0 && low & 64 == 0) || (n == -1 && low & 64 != 0);
        out.push(low | if finished { 0 } else { 128 });
        if finished {
            return;
        }
    }
}

fn blob(bytes: &[u8], out: &mut Vec<u8>) {
    unsigned_leb(bytes.len(), out);
    out.extend_from_slice(bytes);
}

fn section(number: u8, bytes: &[u8], out: &mut Vec<u8>) {
    out.push(number);
    blob(bytes, out);
}

fn bytes_with_optional_import(has_import: bool) -> Result<Vec<u8>> {
    let response = serde_json::to_vec(&json!({"result":fixture_descriptor()}))?;
    let mut bytes = b"\0asm\x01\0\0\0".to_vec();
    section(
        1,
        &[
            4, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 0x60, 2,
            0x7f, 0x7f, 1, 0x7f,
        ],
        &mut bytes,
    );
    let shift = u8::from(has_import);
    if has_import {
        let mut import = vec![1];
        blob(b"agent2api", &mut import);
        blob(b"call", &mut import);
        import.extend([0, 3]);
        section(2, &import, &mut bytes);
    }
    section(3, &[3, 0, 1, 2], &mut bytes);
    section(5, &[1, 1, 1, 1], &mut bytes);
    let mut exports = vec![4];
    for (name, kind, index) in [
        ("memory", 2, 0),
        ("a2a_abi_version", 0, shift),
        ("a2a_alloc", 0, shift + 1),
        ("a2a_call", 0, shift + 2),
    ] {
        blob(name.as_bytes(), &mut exports);
        exports.extend([kind, index]);
    }
    section(7, &exports, &mut bytes);
    let mut body = vec![0, 0x42];
    let packed = ((response.len() as i64) << 32) | 16_384;
    signed_leb(packed, &mut body);
    body.push(0x0b);
    // Function bodies: ABI version 1, fixed input allocation at 1024, response
    // points into the data segment beginning at 16384.
    let mut code = vec![3, 4, 0, 0x41, 1, 0x0b, 5, 0, 0x41, 0x80, 0x08, 0x0b];
    blob(&body, &mut code);
    section(10, &code, &mut bytes);
    let mut data = vec![1, 0, 0x41];
    signed_leb(16_384, &mut data);
    data.push(0x0b);
    blob(&response, &mut data);
    section(11, &data, &mut bytes);
    Ok(bytes)
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn fixture_trust(module: &[u8], signer: &Ed25519KeyPair) -> Result<Trust> {
    Ok(Trust {
        observer_key: signer
            .public_key()
            .as_ref()
            .try_into()
            .map_err(|_| anyhow::anyhow!("fixture observer key length"))?,
        observer_revision: 1,
        scope: Scope {
            source_id: "fixture-source".into(),
            source_revision: 1,
            source_catalog_sha256: digest(b"fixture-catalog"),
            install_id: "fixture-install".into(),
            install_revision: 1,
            package_id: "fixture-agent-archive".into(),
            package_version: "9.8.7".into(),
            archive_sha256: digest(ARCHIVE),
            module_sha256: digest(module),
            provider_id: PROVIDER.into(),
            tenant_id: "fixture-tenant".into(),
            account_id: "fixture-authority-only-no-credentials".into(),
            account_revision: 1,
            account_generation: 1,
            runner_generation: 1,
        },
        active: true,
    })
}

#[derive(Default)]
struct RefuseEveryHostCall(AtomicU32);

#[async_trait]
impl HostBridge for RefuseEveryHostCall {
    async fn call(&self, _request: HostCallRequest) -> Result<Value, HostFailure> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Err(HostFailure::forbidden(
            "metadata fixture denies every host call",
        ))
    }
}

// The ordinary Wasm runner's host bridge may not see attempts rejected by an
// internal gate. Refuse *all* imports before launching the fixed loaded bytes.
fn observation_job(module: &[u8], issued: &Trust) -> Result<RunJob> {
    ensure!(
        module.len() <= 4096
            && issued.active
            && issued.scope.archive_sha256 == digest(ARCHIVE)
            && issued.scope.module_sha256 == digest(module)
            && issued.scope.provider_id == PROVIDER,
        "fixture bytes or provider do not match the issued scope"
    );
    let engine = wasmtime::Engine::default();
    let validated = wasmtime::Module::from_binary(&engine, module)?;
    ensure!(
        validated.imports().next().is_none(),
        "metadata fixture imports are forbidden"
    );
    let family = PluginFamily::AgentWasm;
    let mut limits = ResourceLimits::provider(Some(32), false);
    limits.max_message_bytes = 16 * 1024;
    limits.max_output_bytes = 16 * 1024;
    limits.timeout = Duration::from_secs(3);
    Ok(RunJob {
        family,
        policy: PermissionPolicy::empty(family),
        limits,
        payload: RunPayload::Wasm {
            method: "provider.info".into(),
            params: json!({}),
            module_b64: base64::engine::general_purpose::STANDARD.encode(module),
        },
    })
}

fn digest_file(path: &str) -> Result<String> {
    let mut file = File::open(path)?;
    let mut sha = Sha256::new();
    let mut buf = [0; 64 * 1024];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            return Ok(hex::encode(sha.finalize()));
        }
        sha.update(&buf[..read]);
    }
}

// The workflow independently verifies the OCI image and run arguments. Do not
// attempt this ignored subprocess test from a normal developer environment.
fn check_sandbox() -> Result<()> {
    let pins = fs::read_to_string("/fixture/pins")?;
    let pins: Vec<_> = pins.lines().collect();
    ensure!(
        pins.len() == 2 && digest_file(WORKER)? == pins[0] && digest_file(CONTROLLER)? == pins[1],
        "fixture executable pins changed"
    );
    let status = fs::read_to_string("/proc/self/status")?;
    let field = |key: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .map(str::trim)
    };
    ensure!(
        field("Uid:").is_some_and(|uids| uids.split_whitespace().eq(["65534"; 4]))
            && field("NoNewPrivs:") == Some("1")
            && field("Seccomp:") == Some("2")
            && ["CapEff:", "CapPrm:", "CapBnd:"]
                .iter()
                .all(|key| field(key) == Some("0000000000000000")),
        "fixture must be non-root with no new privileges or capabilities"
    );
    let interfaces = fs::read_to_string("/proc/net/dev")?;
    ensure!(
        interfaces
            .lines()
            .skip(2)
            .filter_map(|line| line.split_once(':'))
            .map(|(name, _)| name.trim())
            .eq(["lo"]),
        "network interface beyond isolated loopback"
    );
    ensure!(
        std::env::vars_os().all(|(name, _)| name == "HOME" || name == "PATH" || name == "HOSTNAME")
            && std::env::var("HOME").ok().as_deref() == Some("/nonexistent"),
        "unexpected fixture environment"
    );
    let mounts = fs::read_to_string("/proc/self/mountinfo")?;
    ensure!(
        mounts.lines().any(|row| {
            let mut columns = row.split_whitespace();
            columns.nth(4) == Some("/")
                && columns
                    .next()
                    .is_some_and(|opts| opts.split(',').any(|opt| opt == "ro"))
        }),
        "writable fixture root"
    );
    Ok(())
}

async fn run_pinned_job(job: RunJob, host: Arc<dyn HostBridge>) -> Result<Value> {
    let mut child = tokio::process::Command::new(WORKER)
        .arg(WORKER_ARG)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        finish_child(&mut child, false).await?;
        anyhow::bail!("fixture worker stdio unavailable");
    };
    let result = supervise_streams(
        stdout,
        stdin,
        job,
        Duration::from_secs(4),
        None,
        host,
        None,
        HEARTBEAT_WINDOW,
        None,
    )
    .await;
    finish_child(&mut child, result.is_ok()).await?;
    let exit = child.try_wait()?.context("fixture worker was not reaped")?;
    ensure!(
        result.is_err() || exit.success(),
        "successful metadata response had an unclean worker exit"
    );
    result.map_err(Into::into)
}

#[tokio::test]
#[ignore = "requires the dedicated pinned synthetic-only OCI fixture"]
async fn synthetic_provider_info_real_worker_in_pinned_oci() -> Result<()> {
    check_sandbox()?;

    let module = bytes_with_optional_import(false)?;
    let with_import = bytes_with_optional_import(true)?;
    let observer = Ed25519KeyPair::from_seed_unchecked(&[23; 32])
        .map_err(|_| anyhow::anyhow!("synthetic observer key rejected"))?;
    let issued = fixture_trust(&module, &observer)?;
    let imported_scope = fixture_trust(&with_import, &observer)?;
    ensure!(
        matches!(observation_job(&with_import, &imported_scope), Err(e) if e.to_string().contains("imports are forbidden")),
        "a known fixture import must be refused even when its bytes match"
    );
    ensure!(
        observation_job(&with_import, &issued).is_err(),
        "substituted bytes must fail"
    );

    let nonce = [17; 16];
    // These two synthetic challenges are both fixed before starting the
    // worker. The second simulates an independent observation becoming stale.
    let ticket = PendingObservation::new(issued.clone(), nonce, NOW)
        .map_err(|e| anyhow::anyhow!("could not issue fixture observer ticket: {e:?}"))?;
    let stale_nonce = [18; 16];
    let stale_ticket = PendingObservation::new(issued.clone(), stale_nonce, NOW)
        .map_err(|e| anyhow::anyhow!("could not issue stale observer ticket: {e:?}"))?;
    let host = Arc::new(RefuseEveryHostCall::default());
    let result = run_pinned_job(observation_job(&module, &issued)?, host.clone()).await?;
    let attempts = host.0.load(Ordering::SeqCst);
    ensure!(
        attempts == 0,
        "host-call attempt crossed the worker IPC boundary"
    );
    ensure!(
        result == fixture_descriptor(),
        "unexpected synthetic provider declaration"
    );
    let descriptor = serde_json::to_string(&result)?;

    let signed = |scope: &Scope, nonce| -> Result<_> {
        let payload = serde_json::to_vec(&json!({
            "schema": 1, "provider_protocol": "a2a-provider-info-v3.4.0",
            "observer_revision": issued.observer_revision,
            "nonce": nonce, "scope": scope,
            "accountless": true, "host_calls_attempted": attempts,
            "provider_info_json": descriptor,
        }))?;
        let signature = observer.sign(&[DOMAIN, payload.as_slice()].concat());
        Ok((payload, signature))
    };
    let (payload, signature) = signed(&issued.scope, nonce)?;
    let declaration = ticket
        .verify(&issued, NOW + 1, &payload, signature.as_ref())
        .map_err(|e| anyhow::anyhow!("synthetic provider evidence was refused: {e:?}"))?;
    let view = serde_json::to_value(declaration)?;
    ensure!(
        view["provider_daily_participation"] == true
            && view["direct_daily_rpc_declared"] == false
            && view["modes"] == json!(["keepalive", "claim", "full"])
            && view.get("runtime_authorized").is_none(),
        "host activity must not be promoted into ordinary direct check-in"
    );
    let mut superseding = issued.clone();
    superseding.scope.runner_generation += 1;
    let (late_payload, late_signature) = signed(&issued.scope, stale_nonce)?;
    ensure!(
        stale_ticket.verify(
            &superseding,
            NOW + 2,
            &late_payload,
            late_signature.as_ref()
        ) == Err(Refusal::StaleAuthority),
        "a late declaration must not survive runner replacement"
    );
    println!("\nsynthetic-provider-info-worker-oci-verified host_attempts=0 original_executed=false runtime_authorized=false");
    Ok(())
}
