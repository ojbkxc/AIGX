"""Hosted synthetic transport fixture. This is not a production launcher."""
import fcntl
import json
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import time
import uuid

bundle = Path(sys.argv[1]).resolve(strict=True)
uid, gid = os.getuid(), os.getgid()
assert uid != 0 and gid != 0
runtime = shutil.which("runc")
if not runtime:
    raise SystemExit("rootless OCI transport requires runc; no fallback")
state_dir = bundle / "state"
test_binary = bundle / "rootfs" / "test"
if not test_binary.is_file():
    raise SystemExit("rootless OCI fixture binary is missing")
command = [runtime, "--root", str(state_dir), "--rootless", "true"]
magic = b"\x00asm\x01\x00\x00\x00"
required = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
mapping = lambda value: [{"containerID": 0, "hostID": value, "size": 1}]
config = {
    "ociVersion": "1.0.2",
    "root": {"path": "rootfs", "readonly": True},
    "hostname": "aigx-fd-fixture",
    # runc needs procfs after pivoting the root. Mount a new instance scoped to
    # the guest PID namespace; never bind the host's /proc.
    "mounts": [{
        "destination": "/proc", "type": "proc", "source": "proc",
        "options": ["nosuid", "noexec", "nodev", "ro"],
    }],
    "process": {
        "terminal": False, "cwd": "/", "args": ["/test"], "env": [],
        "user": {"uid": 0, "gid": 0}, "noNewPrivileges": True,
        "capabilities": dict.fromkeys(
            ("bounding", "effective", "permitted", "inheritable", "ambient"), []
        ),
    },
    "linux": {
        "namespaces": [{"type": name} for name in ("user", "pid", "mount", "ipc", "uts", "network")],
        "uidMappings": mapping(uid), "gidMappings": mapping(gid),
        "seccomp": {
            "defaultAction": "SCMP_ACT_ERRNO",
            "syscalls": [{"action": "SCMP_ACT_ALLOW", "names": (
                "read write close fstat newfstatat fcntl pread64 execve brk mmap mprotect munmap "
                "fstatfs openat openat2 statx getdents64 "
                "arch_prctl set_tid_address set_robust_list rseq prlimit64 getrandom readlink "
                "readlinkat exit exit_group"
            ).split()}],
        },
    },
}
# Deliberately omit LISTEN_FDS/PID, credential variables, and loader settings.
runtime_env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": str(bundle)}


def running_pid(proc, label):
    expires = time.monotonic() + 8
    while time.monotonic() < expires:
        if proc.poll() is not None:
            _, err = proc.communicate(timeout=2)
            raise RuntimeError(f"rootless OCI launch failed: {err[-2048:]!r}")
        result = subprocess.run(command + ["state", label], env=runtime_env,
                                capture_output=True, timeout=2, check=False)
        if result.returncode == 0:
            state = json.loads(result.stdout)
            pid = state.get("pid")
            if state.get("status") == "running" and isinstance(pid, int) and pid > 0:
                return pid
        time.sleep(.05)
    raise TimeoutError("OCI process never reached the synchronization point")


def wait_guest_ready(proc):
    expected = b"READY\n"
    actual = bytearray()
    deadline = time.monotonic() + 8
    while len(actual) < len(expected):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([proc.stdout], [], [], remaining)[0]:
            raise TimeoutError("OCI guest did not announce readiness")
        chunk = os.read(proc.stdout.fileno(), len(expected) - len(actual))
        if not chunk:
            _, err = proc.communicate(timeout=2)
            raise RuntimeError(f"OCI guest did not start: {err[-2048:]!r}")
        actual.extend(chunk)
        if not expected.startswith(actual):
            raise RuntimeError("unexpected OCI guest readiness frame")


def attest(pid):
    procfs = Path("/proc") / str(pid)
    for namespace in ("net", "user", "mnt", "pid"):
        assert (procfs / "ns" / namespace).stat().st_ino != (Path("/proc/self/ns") / namespace).stat().st_ino
    for name, host_id in (("uid_map", uid), ("gid_map", gid)):
        assert list(map(int, (procfs / name).read_text().split())) == [0, host_id, 1]
    status = dict(line.split(":", 1) for line in (procfs / "status").read_text().splitlines() if ":" in line)
    assert list(map(int, status["Uid"].split())) == [uid] * 4
    assert list(map(int, status["Gid"].split())) == [gid] * 4
    for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"):
        assert int(status[name], 16) == 0
    assert int(status["NoNewPrivs"]) == 1 and int(status["Seccomp"]) == 2


def exercise(case, expected, marker):
    label = "aigx-fd-" + uuid.uuid4().hex
    # Each case gets a fresh bundle/rootfs. Reusing one rootfs across cases makes
    # runc 1.5.3 resolve the /dev/stdin symlink left by the previous case through
    # pathrs: /proc/self/fd/0 in the new PID namespace expands to a pipe target,
    # so symlinkat fails on <rootfs>/proc/1/fd/pipe:[...]. A fresh rootfs only
    # creates those device symlinks once and never resolves a stale one.
    case_bundle = bundle / ("case-" + label)
    case_rootfs = case_bundle / "rootfs"
    case_bundle.mkdir(mode=0o700)
    try:
        case_rootfs.mkdir(mode=0o700)
        shutil.copyfile(test_binary, case_rootfs / "test")
        os.chmod(case_rootfs / "test", 0o555)
        (case_bundle / "config.json").write_text(json.dumps(config), encoding="utf-8")
    except BaseException:
        shutil.rmtree(case_bundle, ignore_errors=True)
        raise
    writable = os.memfd_create("aigx-inert", os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
    try:
        assert os.write(writable, b"XXXXXXXX" if case == "wrong" else magic) == len(magic)
        if case != "unsealed":
            fcntl.fcntl(writable, fcntl.F_ADD_SEALS, required)
        fd = os.open(f"/proc/self/fd/{writable}", os.O_RDWR if case == "rw" else os.O_RDONLY)
    finally:
        os.close(writable)
    if fd != 3:
        os.dup2(fd, 3, inheritable=False)
        os.close(fd)
    proc = None
    try:
        proc = subprocess.Popen(
            command + ["run", "--bundle", str(case_bundle), "--preserve-fds", "1", label],
            pass_fds=(3,), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=runtime_env, start_new_session=True,
        )
        wait_guest_ready(proc)
        attest(running_pid(proc, label))
        out, err = proc.communicate(input=b"G", timeout=15)
        if (proc.returncode, out) != (expected, marker) or err:
            raise RuntimeError((case, proc.returncode, out[:256], err[-2048:]))
    finally:
        os.close(3)
        if proc is not None:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                proc.wait(timeout=5)
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                pipe.close()
        container = state_dir / label
        if container.exists():
            subprocess.run(command + ["delete", "--force", label], env=runtime_env,
                           timeout=8, check=True)
        assert not container.exists(), "OCI state was not reaped"
        shutil.rmtree(case_bundle, ignore_errors=True)
    print(f"verified synthetic OCI FD case: {case}", flush=True)


for entry in (("ro", 0, b"FD_OK\n"), ("rw", 42, b"REJECT\n"),
              ("unsealed", 42, b"REJECT\n"), ("wrong", 42, b"REJECT\n")):
    exercise(*entry)
print("rootless-oci-synthetic-fd-handoff-verified")
