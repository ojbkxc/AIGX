#!/usr/bin/env python3
"""Run the repository's inert two-provider transport fixture, not a plugin."""
import hashlib
import json
import secrets
import struct
import subprocess
import sys


def docker(*args, **kwargs):
    return subprocess.run(("docker", *args), timeout=25, **kwargs)


def inspect(container):
    (doc,) = json.loads(docker("inspect", container, capture_output=True, check=True).stdout)
    return doc


def validate(doc, image):
    host, config = doc["HostConfig"], doc["Config"]
    # Docker-managed system mounts are not represented in this field.
    assert doc["Image"] == image and not doc["Mounts"]
    assert config["User"] == "65534:65534" and config["OpenStdin"] and not config["Tty"]
    assert config["Entrypoint"] == ["/fixture/bun"]
    assert config["Cmd"] == ["--no-env-file", "--no-install", "/fixture/probe.mjs"]
    env = dict(row.split("=", 1) for row in config["Env"])
    assert set(env) == {"HOME", "PATH"} and env["HOME"] == "/nonexistent"
    assert host["NetworkMode"] == host["IpcMode"] == "none"
    assert host["CgroupnsMode"] == "private" and host["PidMode"] != "host"
    assert host["ReadonlyRootfs"] and not host["Privileged"] and not host["Binds"]
    assert host["CapDrop"] == ["ALL"] and not host["CapAdd"] and not host["Devices"]
    assert set(host["SecurityOpt"]) == {"no-new-privileges=true"}
    assert host["PidsLimit"] == 32 and host["NanoCpus"] == 10**9
    assert host["Memory"] == host["MemorySwap"] == 384 * 1024**2


def exchange(image, wire):
    container = docker(
        "create", "-i", "--platform", "linux/amd64", "--pull", "never",
        "--network", "none", "--ipc", "none", "--cgroupns", "private",
        "--read-only", "--user", "65534:65534", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges=true", "--pids-limit", "32",
        "--cpus", "1", "--memory", "384m", "--memory-swap", "384m",
        "--no-healthcheck", "--env", "HOME=/nonexistent", "--entrypoint", "/fixture/bun",
        image, "--no-env-file", "--no-install", "/fixture/probe.mjs",
        stdout=subprocess.PIPE, check=True, text=True,
    ).stdout.strip()
    try:
        validate(inspect(container), image)
        result = docker("start", "--attach", "--interactive", container, input=wire, capture_output=True)
        state = inspect(container)["State"]
        assert state["Status"] == "exited" and not state["OOMKilled"]
        assert result.returncode == state["ExitCode"]
        return result
    finally:
        docker("rm", "--force", container, stdout=subprocess.DEVNULL, check=True)


def frame(value):
    body = json.dumps(value, separators=(",", ":")).encode()
    return struct.pack(">I", len(body)) + body


def main(image):
    archive = b"aigx synthetic magpie package descriptor v1"
    request = {
        "protocol": 1, "nonce": secrets.token_hex(16), "packageName": "@fixture/two-providers",
        "archiveHex": archive.hex(), "archiveSha256": hashlib.sha256(archive).hexdigest(),
    }
    success = exchange(image, frame(request))
    assert success.returncode == 0
    size, = struct.unpack(">I", success.stdout[:4])
    assert 0 < size <= 64 * 1024 and len(success.stdout) == 4 + size
    assert json.loads(success.stdout[4:]) == {
        "protocol": 1, "nonce": request["nonce"], "packageName": request["packageName"],
        "archiveSha256": request["archiveSha256"], "runtimeAuthorized": False,
        "providers": ["fixture-west", "fixture-east"],
    }
    for bad in (frame(dict(request, archiveSha256="0" * 64)), struct.pack(">I", 65537), frame(request) + b"x"):
        refused = exchange(image, bad)
        assert refused.returncode == 1 and not refused.stdout
    print("synthetic-magpie-transport-fixture-verified declared_mounts=0 network=none runtime_authorized=false")


if __name__ == "__main__":
    main(sys.argv[1])
