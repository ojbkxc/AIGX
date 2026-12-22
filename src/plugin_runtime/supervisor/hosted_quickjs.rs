//! Hosted, no-original-code smoke test for the real worker and IPC supervisor.
//! Only these compiled-in scripts and the fixed fixture image can enter this test.
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use anyhow::{ensure, Context, Result};

use super::*;

#[cfg(feature = "sqlite-kv")]
mod status_watch_synthetic;

const WORKER: &str = "/fixture/aigx";
const CONTROLLER: &str = "/fixture/controller";
const FIXTURE_KEY: &str = "cube";
const FIXTURE_HEADER: &str = r#"/* @agent2api-task-plugin
{"id":"synthetic-worker-cubes","name":"Synthetic worker cubes","version":"1.0.0","defaultTimeout":1}
*/
"#;
const MATH_AND_STATE: &str = r#"
export async function onAction(action, ctx) {
  if (action !== "cube") throw new Error("unexpected action");
  if (typeof require !== "undefined" || typeof process !== "undefined" ||
      typeof std !== "undefined" || typeof os !== "undefined")
    throw new Error("unexpected runtime globals");
  await ctx.storage.set("cube", 3 * 3 * 3);
  const stored = await ctx.storage.get("cube");
  ctx.log("synthetic result");
  await ctx.storage.delete("cube");
  return { stored };
}
"#;
const DENIED_CALLS: &str = r#"
export async function onSchedule(ctx) {
  let denied = 0;
  for (const call of [
    () => ctx.http.get("https://synthetic.invalid/"),
    () => ctx.notify.send("synthetic", "synthetic"),
    () => ctx.captcha.solve({})
  ]) {
    try { await call(); } catch (e) { denied++; }
  }
  return { denied };
}
"#;
const HOLD_FOR_CANCEL: &str = r#"
export async function onSchedule(ctx) { await ctx.storage.get("cube"); }
"#;
const SPIN: &str = r#"
export async function onSchedule() { while (true) {} }
"#;

#[derive(Clone, Copy)]
enum Fixture {
    Math,
    Denied,
    Cancel,
    Spin,
}

impl Fixture {
    fn job(self) -> Result<RunJob> {
        let (body, action) = match self {
            Self::Math => (MATH_AND_STATE, Some(FIXTURE_KEY.to_owned())),
            Self::Denied => (DENIED_CALLS, None),
            Self::Cancel => (HOLD_FOR_CANCEL, None),
            Self::Spin => (SPIN, None),
        };
        let script = format!("{FIXTURE_HEADER}{body}");
        let spec = TaskSpec::parse(&script)?;
        let mut limits = ResourceLimits::quickjs_task(Some(1));
        limits.max_host_calls = 8;
        limits.max_host_call_bytes = 8 * 1024;
        limits.max_output_bytes = 8 * 1024;
        Ok(RunJob {
            family: PluginFamily::QuickJsTask,
            policy: spec.policy,
            limits,
            payload: RunPayload::Task {
                script,
                action,
                form: json!({}),
                task: json!({ "id": "fixture" }),
                initial_storage: BTreeMap::new(),
                capture_state: false,
                timeout_ms: None,
            },
        })
    }
}

#[derive(Default)]
struct State {
    cube: Option<String>,
    calls: Vec<String>,
}

struct FixtureHost {
    scenario: Fixture,
    state: StdMutex<State>,
    started: Notify,
}

impl FixtureHost {
    fn new(scenario: Fixture) -> Arc<Self> {
        Arc::new(Self {
            scenario,
            state: StdMutex::new(State::default()),
            started: Notify::new(),
        })
    }
}

#[async_trait]
impl HostBridge for FixtureHost {
    async fn call(&self, request: HostCallRequest) -> Result<Value, HostFailure> {
        let is_cube = request.params.get("key").and_then(Value::as_str) == Some(FIXTURE_KEY);
        let method = request.method.as_str();
        {
            let mut state = self
                .state
                .lock()
                .map_err(|_| HostFailure::failed("fixture state unavailable"))?;
            if state.calls.len() >= 8 {
                return Err(HostFailure::too_large("fixture host call limit"));
            }
            state.calls.push(request.method.clone());
            match (self.scenario, method) {
                (Fixture::Math, "task.storage_set")
                    if is_cube
                        && request.params.get("value").and_then(Value::as_str) == Some("27") =>
                {
                    state.cube = Some("27".to_owned());
                    return Ok(json!(true));
                }
                (Fixture::Math, "task.storage_get") if is_cube => return Ok(json!(state.cube)),
                (Fixture::Math, "task.storage_delete") if is_cube => {
                    state.cube = None;
                    return Ok(json!(true));
                }
                (Fixture::Math, "task.log")
                    if request.params.get("message").and_then(Value::as_str)
                        == Some("synthetic result") =>
                {
                    return Ok(json!(true));
                }
                (Fixture::Cancel, "task.storage_get") if is_cube => {}
                _ => return Err(HostFailure::forbidden("fixture host call denied")),
            }
        }
        self.started.notify_one();
        // Intentionally do not return a host reply, so parent cancellation
        // must stop and reap the real worker while this call is pending.
        std::future::pending().await
    }
}

fn file_sha256(path: &Path) -> Result<String> {
    let mut f = File::open(path)?;
    let mut sha = Sha256::new();
    let mut buf = [0_u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(hex::encode(sha.finalize()));
        }
        sha.update(&buf[..n]);
    }
}

fn check_pins() -> Result<()> {
    let pins = fs::read_to_string("/fixture/pins")?;
    ensure!(pins.len() < 256, "unexpected image proof size");
    let values: Vec<_> = pins.lines().collect();
    ensure!(
        values.len() == 2,
        "expected only the two baked executable pins"
    );
    ensure!(
        file_sha256(Path::new(WORKER))? == values[0],
        "worker pin changed"
    );
    ensure!(
        file_sha256(Path::new(CONTROLLER))? == values[1],
        "controller pin changed"
    );
    Ok(())
}

fn check_sandbox() -> Result<()> {
    let status = fs::read_to_string("/proc/self/status")?;
    let field = |key: &str| -> Option<&str> {
        status
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .map(str::trim)
    };
    ensure!(
        field("Uid:").is_some_and(|row| {
            let ids: Vec<_> = row.split_whitespace().collect();
            ids == ["65534"; 4]
        }) && field("NoNewPrivs:") == Some("1")
            && field("Seccomp:") == Some("2")
            && ["CapEff:", "CapPrm:", "CapBnd:"]
                .iter()
                .all(|key| field(key) == Some("0000000000000000")),
        "fixture requires a non-root OCI process, default seccomp and no capabilities"
    );
    ensure!(
        std::env::vars_os()
            .all(|(name, _)| { name == "HOME" || name == "PATH" || name == "HOSTNAME" })
            && std::env::var("HOME").ok().as_deref() == Some("/nonexistent"),
        "unexpected fixture environment"
    );
    let interfaces = fs::read_to_string("/proc/net/dev")?;
    let names: Vec<_> = interfaces
        .lines()
        .skip(2)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, _)| name.trim())
        .collect();
    ensure!(
        names == ["lo"],
        "fixture must have only the private loopback interface"
    );

    let read_limit = |name: &str| -> Result<String> {
        Ok(fs::read_to_string(format!("/sys/fs/cgroup/{name}"))?
            .trim()
            .to_owned())
    };
    ensure!(
        read_limit("pids.max")? == "32"
            && read_limit("memory.max")? == (384 * 1024 * 1024).to_string()
            && read_limit("memory.swap.max")? == "0",
        "unexpected fixture cgroup limits"
    );
    let cpu_max = read_limit("cpu.max")?;
    let cpu: Vec<u64> = cpu_max
        .split_whitespace()
        .map(str::parse)
        .collect::<Result<_, _>>()?;
    ensure!(
        cpu.len() == 2 && cpu[0] > 0 && cpu[0] <= cpu[1],
        "fixture CPU limit is missing or too large"
    );

    for path in [
        "/var/run/docker.sock",
        "/run/containerd/containerd.sock",
        "/run/secrets",
    ] {
        ensure!(
            !Path::new(path).exists(),
            "unexpected host control or secret path"
        );
    }

    let mounts = fs::read_to_string("/proc/self/mountinfo")?;
    let mut root_readonly = false;
    for row in mounts.lines() {
        let mount: Vec<_> = row.split_whitespace().take(6).collect();
        ensure!(mount.len() == 6, "mount evidence is incomplete");
        let path = mount[4];
        if path == "/" {
            root_readonly = mount[5].split(',').any(|flag| flag == "ro");
        }
        // This is not a claim that Docker has no pseudo/system mounts.
        // Docker inspect independently requires no declared binds or volumes.
        ensure!(
            matches!(
                path,
                "/" | "/proc"
                    | "/dev"
                    | "/dev/pts"
                    | "/dev/mqueue"
                    | "/dev/shm"
                    | "/sys"
                    | "/sys/fs/cgroup"
                    | "/etc/hostname"
                    | "/etc/hosts"
                    | "/etc/resolv.conf"
                    | "/proc/bus"
                    | "/proc/fs"
                    | "/proc/irq"
                    | "/proc/sys"
                    | "/proc/sysrq-trigger"
                    | "/proc/acpi"
                    | "/proc/interrupts"
                    | "/proc/kcore"
                    | "/proc/keys"
                    | "/proc/latency_stats"
                    | "/proc/timer_list"
                    | "/proc/scsi"
                    | "/proc/sched_debug"
                    | "/sys/firmware"
                    | "/sys/devices/virtual/powercap"
            ) || (path.starts_with("/sys/devices/system/cpu/")
                && path.ends_with("/thermal_throttle")),
            "unexpected guest mount target {path}"
        );
    }
    ensure!(root_readonly, "fixture root filesystem is not read-only");
    check_pins()
}

async fn run_fixture(
    scenario: Fixture,
    host: Arc<FixtureHost>,
    cancel: Option<CancelHandle>,
    timeout: Duration,
) -> Result<Result<Value, RuntimeFailure>> {
    let job = scenario.job()?;
    let child = spawn_pinned_worker()?;
    complete_worker(child, job, host, cancel, timeout).await
}

fn spawn_pinned_worker() -> Result<tokio::process::Child> {
    let mut command = tokio::process::Command::new(WORKER);
    command
        .arg(WORKER_ARG)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command.spawn().context("spawn pinned fixture worker")
}

async fn complete_worker(
    mut child: tokio::process::Child,
    job: RunJob,
    host: Arc<dyn HostBridge>,
    cancel: Option<CancelHandle>,
    timeout: Duration,
) -> Result<Result<Value, RuntimeFailure>> {
    let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
        finish_child(&mut child, false).await?;
        anyhow::bail!("fixture worker stdio unavailable");
    };
    let result = supervise_streams(
        stdout,
        stdin,
        job,
        timeout,
        cancel,
        host,
        None,
        HEARTBEAT_WINDOW,
        None,
    )
    .await;
    finish_child(&mut child, result.is_ok()).await?;
    let exit = child.try_wait()?.context("fixture worker was not reaped")?;
    if result.is_ok() {
        ensure!(
            exit.success(),
            "successful fixture worker exit was not clean"
        );
    }
    Ok(result)
}

#[tokio::test]
#[ignore = "must run in the pinned hosted synthetic-only OCI image"]
async fn synthetic_quickjs_real_worker_in_pinned_oci() -> Result<()> {
    check_sandbox()?;
    #[cfg(feature = "sqlite-kv")]
    status_watch_synthetic::run().await?;
    let host = FixtureHost::new(Fixture::Math);
    #[cfg(feature = "sqlite-kv")]
    let result = {
        use super::manual_quickjs::{dispatch, fixture, Isolated};
        // Only this test can manufacture the adapter, after check_sandbox has
        // verified both baked pins, immutable mount state and OS constraints.
        struct Pinned([u8; 32]);
        impl Isolated for Pinned {
            type Started = (tokio::process::Child, RunJob);
            fn checked_pin(&self) -> Result<[u8; 32]> {
                Ok(self.0)
            }
            fn launch(&self, job: RunJob) -> Result<Self::Started> {
                Ok((spawn_pinned_worker()?, job))
            }
        }
        let mut pin = [0u8; 32];
        hex::decode_to_slice(
            fs::read_to_string("/fixture/pins")?
                .lines()
                .next()
                .context("missing worker pin")?,
            &mut pin,
        )?;
        let sandbox = Pinned(pin);
        let source = fixture::IntentAuthority(fixture::Example::new(
            &format!("{FIXTURE_HEADER}{MATH_AND_STATE}"),
            pin,
        )?);
        let mut db = rusqlite::Connection::open_in_memory()?;
        source.prepare(&db)?;
        let q = source.0.request();
        ensure!(
            dispatch(&mut db, Some(&source), Some(&sandbox), &q).is_err(),
            "disabled custody row was incorrectly used as an execution grant"
        );
        source.confirm_cube(&mut db)?;
        let (child, job) = dispatch(&mut db, Some(&source), Some(&sandbox), &q)?;
        ensure!(
            dispatch(&mut db, Some(&source), Some(&sandbox), &q).is_err(),
            "replayed fixture grant"
        );
        complete_worker(child, job, host.clone(), None, Duration::from_secs(2)).await??
    };
    #[cfg(not(feature = "sqlite-kv"))]
    let result = run_fixture(Fixture::Math, host.clone(), None, Duration::from_secs(2)).await??;
    ensure!(
        result == json!({ "stored": "27" }),
        "synthetic IPC result mismatch"
    );
    {
        let state = host
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("fixture state unavailable"))?;
        ensure!(state.cube.is_none(), "fixture state remained");
        ensure!(
            state.calls
                == [
                    "task.storage_set",
                    "task.storage_get",
                    "task.storage_delete",
                    "task.log"
                ],
            "synthetic worker host calls differed"
        );
    }

    #[cfg(feature = "sqlite-kv")]
    println!("\nsynthetic-manual-one-shot-verified duplicate_refused=true original_executed=false");
    let denied = FixtureHost::new(Fixture::Denied);
    let result = run_fixture(
        Fixture::Denied,
        denied.clone(),
        None,
        Duration::from_secs(2),
    )
    .await??;
    ensure!(
        result == json!({ "denied": 3 }),
        "fixture unexpectedly obtained a host capability"
    );
    ensure!(
        denied
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("fixture state unavailable"))?
            .calls
            == ["task.http", "task.notify", "task.captcha"],
        "fixture denied call accounting differed"
    );

    let pending = FixtureHost::new(Fixture::Cancel);
    let cancel = CancelHandle::new();
    let invocation = run_fixture(
        Fixture::Cancel,
        pending.clone(),
        Some(cancel.clone()),
        Duration::from_secs(2),
    );
    let signal = async {
        tokio::time::timeout(Duration::from_secs(1), pending.started.notified()).await?;
        cancel.cancel();
        Ok::<(), anyhow::Error>(())
    };
    let (result, _) = tokio::try_join!(invocation, signal)?;
    let stopped = result
        .err()
        .context("fixture cancel unexpectedly returned output")?;
    ensure!(
        stopped.code == failure_code::CANCELLED,
        "fixture cancellation was not preserved"
    );

    let spin = FixtureHost::new(Fixture::Spin);
    let result = run_fixture(Fixture::Spin, spin, None, Duration::from_millis(500)).await?;
    let timed_out = result
        .err()
        .context("fixture spin unexpectedly returned output")?;
    ensure!(
        timed_out.code == failure_code::TIMEOUT,
        "fixture timeout was not preserved"
    );
    println!("\nsynthetic-quickjs-worker-oci-verified network=none original_executed=false runtime_authorized=false");
    Ok(())
}
