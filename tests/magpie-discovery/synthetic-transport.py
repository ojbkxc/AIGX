#!/usr/bin/env python3
"""Run the repository's inert two-provider transport fixture, not a plugin."""
import hashlib
from pathlib import Path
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


def emit_fixture(staging, context, report):
    # The launcher signs only after its OCI boundaries and exact returned
    # fixture descriptors are checked. The ephemeral key stays outside the
    # image and guest; Rust will receive only the public key and proof.
    key = staging / "fixture-launcher.pem"
    message = staging / "proof-input"
    payload = json.dumps({"context": context, "report": report}, separators=(",", ":")).encode()
    message.write_bytes(b"aigx-magpie-oci-metadata-v1\0" + payload)
    subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519", "-out", str(key)], check=True, timeout=5)
    public = subprocess.run(
        ["openssl", "pkey", "-in", str(key), "-pubout", "-outform", "DER"],
        check=True, capture_output=True, timeout=5,
    ).stdout
    assert public[:12] == bytes.fromhex("302a300506032b6570032100") and len(public) == 44
    signature = subprocess.run(
        ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-in", str(message)],
        check=True, capture_output=True, timeout=5,
    ).stdout
    assert len(signature) == 64
    key.unlink()
    message.unlink()
    (staging / "magpie-signed-report.json").write_text(json.dumps({
        "context": context, "public_key": public[12:].hex(),
        "evidence_hex": payload.hex(), "signature": signature.hex(),
    }), encoding="utf-8")


def main(image, bun_sha256, staging):
    archive = b"aigx synthetic magpie package descriptor v1"
    context = {
        "launcher_id": "synthetic-oci-ci", "launcher_revision": 1,
        "source_id": "fixture-source", "source_revision": 2,
        "source_catalog_sha256": hashlib.sha256(b"synthetic metadata-only catalog fixture v1").hexdigest(),
        "install_id": "fixture-install", "install_revision": 3, "run_generation": 4,
        "nonce": secrets.token_hex(16), "package_name": "@fixture/two-providers",
        "package_version": "1.0.0", "package_sha256": hashlib.sha256(archive).hexdigest(),
        "dependencies_sha256": hashlib.sha256(b"[]").hexdigest(),
        "runtime_sha256": bun_sha256, "image_sha256": image.removeprefix("sha256:"),
        "isolation_profile": "declared_mountless_network_none_metadata_v1",
    }
    request = {
        "protocol": 1, "nonce": context["nonce"], "packageName": context["package_name"],
        "archiveHex": archive.hex(), "archiveSha256": context["package_sha256"],
        "installId": context["install_id"], "installRevision": context["install_revision"],
        "runGeneration": context["run_generation"],
    }
    success = exchange(image, frame(request))
    assert success.returncode == 0
    size, = struct.unpack(">I", success.stdout[:4])
    assert 0 < size <= 64 * 1024 and len(success.stdout) == 4 + size
    report = json.loads(success.stdout[4:])
    assert report == {
        "protocol": 1, "nonce": request["nonce"], "packageName": request["packageName"],
        "archiveSha256": request["archiveSha256"], "runtimeAuthorized": False,
        "installId": context["install_id"], "installRevision": context["install_revision"],
        "runGeneration": context["run_generation"], "initProviders": ["fixture-west", "fixture-east"],
        "packages": [{
            "id": context["install_id"], "providers": ["fixture-west", "fixture-east"],
            "aliases": [["west", "fixture-west"], ["east", "fixture-east"]],
            "executionIds": ["fixture-west", "fixture-east"],
        }],
    }
    for bad in (frame(dict(request, archiveSha256="0" * 64)), struct.pack(">I", 65537), frame(request) + b"x"):
        refused = exchange(image, bad)
        assert refused.returncode == 1 and not refused.stdout
    emit_fixture(staging, context, report)
    print("synthetic-magpie-transport-fixture-verified declared_mounts=0 network=none runtime_authorized=false")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], Path(sys.argv[3]))
