#!/usr/bin/env python3
"""Check only three pinned Agent2API releases as data. Never an admission verifier."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import zipfile

PINS = Path(__file__).resolve().parent.parent / "docs/fixtures/a2a-v3.7.3-publisher-fixtures.json"
OFFICIAL_PUBLIC_KEY = "7cdac378ff9bf23b72ae1b686f19859b3c802c26eed13c699f7df39f027352d6"
# The only collector message below is an immutable fixture vector, not a
# message builder for other manifests. Never load an upstream canonicalizer.
COLLECTOR_VECTOR = (
    "agent2api-collector-v1\n"
    "id=agent2api-collector-claude-code\n"
    "version=0.1.0\n"
    "protocol=1\n"
    "collector=claude-code\n"
    "target=wasm32-unknown-unknown\n"
    "binary=ce7c467281e63440a79a631dfa99ca2d70dd59a74f5f2849f5052c079008ff4f\n"
    "wasm=abb62cb89b2cba9d8e6830a3aa9424103601196a901509479adba4698a01931a\n"
).encode("ascii")

NODE_VERIFY = r"""
const assert = require('node:assert/strict');
const { createPublicKey, verify } = require('node:crypto');
const { readFileSync } = require('node:fs');
const fixture = JSON.parse(readFileSync(0, 'utf8'));
// Ed25519 RFC 8410 SPKI wrapper for the fixed 32-byte public key.
const key = createPublicKey({
  key: Buffer.from('302a300506032b6570032100' + fixture.publicKey, 'hex'),
  format: 'der', type: 'spki',
});
const signature = Buffer.from(fixture.signature, 'base64');
assert.equal(signature.length, 64);
if (fixture.message !== null) {
  const message = Buffer.from(fixture.message, 'base64');
  assert.equal(verify(null, message, key, signature), true, 'embedded message must verify');
  assert.equal(verify(null, Buffer.concat([message, Buffer.from([0])]), key, signature), false);
}
const detachedMessage = Buffer.from(fixture.archiveDigest, 'hex');
assert.equal(verify(null, detachedMessage, key, signature), false,
  'embedded signature must not validate as an AIGX detached ZIP-digest signature');
"""


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def message_for(kind, pins):
    if kind == "task":
        # Public task-plugin documentation describes this wire format.
        return "\n".join([
            "task-script-v1", pins["id"], pins["version"], pins["sha_pins"]["script.js"],
        ]).encode("ascii")
    if kind == "collector":
        return COLLECTOR_VECTOR
    return None  # AtomCode's embedded payload is deliberately not reconstructed.


def verify_fixture(kind, pins, source):
    cap = pins["archive_bytes"]
    archive = source.read(cap + 1)
    require(len(archive) == cap and digest(archive) == pins["archive_sha256"], "archive pin mismatch")
    with zipfile.ZipFile(io.BytesIO(archive)) as package:
        members = package.infolist()
        require([[item.filename, item.file_size] for item in members] == pins["members"], "member set changed")
        for member in members:
            require(not member.is_dir() and not (member.flag_bits & 1), "member not a plain file")
            require(stat.S_IFMT(member.external_attr >> 16) in (0, stat.S_IFREG), "member not regular")
        for name, sha in pins["sha_pins"].items():
            require(digest(package.read(name)) == sha, "member digest mismatch")
        manifest = json.loads(package.read("pack.json"))
        require(manifest["id"] == pins["id"] and manifest["version"] == pins["version"], "identity mismatch")
        require(manifest["entry"] == pins["entry"], "entry mismatch")
        declared = manifest["signature"]
        require({k: v for k, v in declared.items() if k != "value"} == pins["signature"], "signature metadata mismatch")
        sig = base64.b64decode(declared["value"], validate=True)
    require(len(sig) == 64, "invalid Ed25519 signature length")
    node = shutil.which("node")
    require(node is not None, "Node.js required for standard Ed25519 verification")
    message = message_for(kind, pins)
    data = {
        "publicKey": OFFICIAL_PUBLIC_KEY,
        "message": None if message is None else base64.b64encode(message).decode("ascii"),
        "signature": declared["value"],
        "archiveDigest": pins["archive_sha256"],
    }
    # No guest invocation, keys from files, env-based preload or package scripts.
    subprocess.run([node, "-e", NODE_VERIFY], input=json.dumps(data).encode("ascii"),
                   check=True, timeout=10, env={})
    return {
        "scope": "publisher_fixture_cryptographic_evidence_only",
        "id": pins["id"], "version": pins["version"], "archive_sha256": pins["archive_sha256"],
        "embedded_signature": "not_checked" if message is None else "verified",
        "same_signature_as_detached_archive_digest": "rejected",
        "runtime_authorized": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", choices=["task", "collector", "atomcode"])
    args = parser.parse_args()
    pins = json.loads(PINS.read_bytes())[args.fixture]
    try:
        print(json.dumps(verify_fixture(args.fixture, pins, sys.stdin.buffer), sort_keys=True))
    except (KeyError, ValueError, OSError, subprocess.SubprocessError, zipfile.BadZipFile) as exc:
        parser.exit(1, f"fixture verification failed: {exc}\n")


if __name__ == "__main__":
    main()
