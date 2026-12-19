#!/usr/bin/env python3
"""Read one pinned Agent2API original ZIP from stdin. Never install/extract/execute it."""
import argparse
import hashlib
import io
import json
import stat
import sys
import zipfile


PACKAGES = {
    "task": {
        "id": "agent2api-task-ai-status-watch", "version": "1.0.0", "category": "scheduled_task",
        "size": 10625, "digest": "06eb45d958cf3e5f67d464aa27e1fa91ea353d48582d191870d1a286d0149256",
        "entries": {"pack.json": 648, "script.js": 31048, "icon.svg": 1159},
        "module": "script.js", "module_digest": "a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8",
    },
    "collector": {
        "id": "agent2api-collector-claude-code", "version": "0.1.0", "category": "local_collector",
        "size": 80614, "digest": "ae5985249832a56878688ca6a3bb644c935905465fcb7ceaca1faf94ea705bf1",
        "entries": {"pack.json": 957, "wasm.json": 506, "claude_code.wasm": 194293, "assets/icon.svg": 424},
        "module": "claude_code.wasm", "module_digest": "ce7c467281e63440a79a631dfa99ca2d70dd59a74f5f2849f5052c079008ff4f",
    },
}


def require(check, reason):
    if not check:
        raise ValueError(reason)


def verify(kind, stream):
    spec = PACKAGES[kind]
    raw = stream.read(spec["size"] + 1)
    require(len(raw) == spec["size"], "archive length mismatch")
    require(hashlib.sha256(raw).hexdigest() == spec["digest"], "archive digest mismatch")
    # No archive parser sees bytes before the complete package pin matches.
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        require(len(entries) == len(spec["entries"]), "unexpected number of members")
        require({e.filename: e.file_size for e in entries} == spec["entries"], "unexpected members")
        for entry in entries:
            require(not entry.is_dir() and not (entry.flag_bits & 1), "not a plain file")
            require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG), "not a regular file")
        pack = json.loads(archive.read("pack.json"))
        require(all(pack.get(k) == spec[k] for k in ("id", "version", "category")), "identity mismatch")
        require(isinstance(pack.get("signature"), dict), "missing signature declaration")
        module = archive.read(spec["module"])
        require(hashlib.sha256(module).hexdigest() == spec["module_digest"], "module digest mismatch")
        if kind == "task":
            require(pack.get("entry") == "script.js" and pack.get("target") == "task-script", "unexpected task entry")
        else:
            require(pack.get("protocol") == 1 and pack["collector"]["id"] == "claude-code", "unexpected collector")
            require(pack.get("entry") == {"wasm32-unknown-unknown": spec["module"]}, "unexpected WASM entry")
            require(module.startswith(b"\0asm\x01\0\0\0"), "unexpected WASM header")
            permissions = json.loads(archive.read("wasm.json"))
            require(permissions.get("abi") == 1 and not permissions.get("origins"), "unexpected ABI or network origins")
            require(permissions.get("requires") == ["collector.fs.v1", "clock.v1", "runtime.platform.v1"],
                    "unexpected declared capabilities")
    return {
        "scope": "original_archive_static_only", "package": spec["id"], "version": spec["version"],
        "archive_bytes": len(raw), "archive_sha256": spec["digest"], "module_bytes": len(module),
        "module_sha256": spec["module_digest"], "publisher_signature": "not_verified",
        "installed": False, "executed": False,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", choices=PACKAGES)
    try:
        print(json.dumps(verify(parser.parse_args().package, sys.stdin.buffer), sort_keys=True))
    except (ValueError, KeyError, OSError, zipfile.BadZipFile) as exc:
        sys.exit(f"verification failed: {exc}")
