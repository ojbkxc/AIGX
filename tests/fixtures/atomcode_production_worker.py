"""Drive the production IPC worker in a pre-created, mountless OCI fixture."""
import base64
import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

PIN = "69079d0b482cf43c3e5ec875edcfbd708d6397cd9e455c1276e3919335a26df1"
PROTOCOL = {"protocol": 1, "nonce": 0xA702}
MIB = 1024 * 1024


def send(pipe, kind, **fields):
    raw = json.dumps({"type": kind, **PROTOCOL, **fields}, separators=(",", ":")).encode()
    pipe.write(struct.pack(">I", len(raw)))
    pipe.write(raw)
    pipe.flush()


def receive(pipe):
    prefix = pipe.read(4)
    assert len(prefix) == 4, "worker closed before a complete frame"
    size = struct.unpack(">I", prefix)[0]
    assert 0 < size <= 64 * 1024, "unexpected metadata frame size"
    data = pipe.read(size)
    assert len(data) == size, "worker closed within frame"
    frame = json.loads(data)
    assert all(frame.get(key) == value for key, value in PROTOCOL.items())
    return frame


def run(container, module):
    family = "agent_wasm"
    job = {
        "family": family,
        "policy": {
            "family": family, "capabilities": [], "origins": [], "task_domains": [],
            "allowed_roots": [], "notify": False, "captcha": False,
            "memory_mib": 64, "concurrency": 1,
        },
        "limits": {
            "memory_bytes": 128 * MIB, "tables": 2, "table_elements": 100_000,
            "stack_bytes": 512 * 1024, "fuel": 2_000_000_000,
            "timeout": {"secs": 30, "nanos": 0}, "max_message_bytes": 16 * MIB,
            "max_host_call_bytes": 16 * MIB, "max_host_calls": 1,
            "max_output_bytes": 64 * 1024, "max_concurrency": 1,
        },
        "payload": {
            "kind": "wasm", "method": "provider.info", "params": {"provider": "atomcode"},
            "module_b64": base64.b64encode(module).decode("ascii"),
        },
    }
    with subprocess.Popen(
        ["docker", "start", "--attach", "--interactive", container],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as worker:
        try:
            send(worker.stdin, "hello")
            assert receive(worker.stdout)["type"] == "hello_ack"
            send(worker.stdin, "run", job=job)
            info = None
            while True:
                frame = receive(worker.stdout)
                kind = frame["type"]
                if kind == "heartbeat":
                    continue
                if kind == "output":
                    assert info is None, "duplicate metadata output"
                    info = frame["result"]
                    continue
                if kind == "terminated":
                    break
                if kind == "failed":
                    code = frame.get("failure", {}).get("code")
                    allowed = {"protocol", "invalid_module", "timeout", "cancelled", "host_call"}
                    raise AssertionError(f"worker rejected metadata: {code if code in allowed else 'other'}")
                # No host response is available, not even for nominally safe calls.
                raise AssertionError("unexpected worker frame; no host call is permitted")
            assert isinstance(info, dict)
            assert info.get("id") == "atomcode" and info.get("label") == "AtomCode"
            assert info.get("order") == 14 and isinstance(info.get("capabilities"), dict)
            worker.stdin.close()
            assert worker.wait(timeout=10) == 0, "worker process did not exit cleanly"
            assert worker.stdout.read(1) == b"", "unexpected output after terminal frame"
        finally:
            if worker.poll() is None:
                worker.kill()
    print("pinned-atomcode-production-worker-metadata-verified host_calls=0 runtime_authorized=false")


if __name__ == "__main__":
    with Path(sys.argv[2]).open("rb") as stream:
        module = stream.read(528978)
    assert len(module) == 528977 and hashlib.sha256(module).hexdigest() == PIN
    run(sys.argv[1], module)
