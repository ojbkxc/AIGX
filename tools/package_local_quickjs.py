#!/usr/bin/env python3
"""Wrap independently pinned local QuickJS source in an unapproved AIGX task ZIP.

Reads stdin and writes stdout only. No signature, registration, runtime, source
trust, or publisher authorization is granted. Use only for locally authorized
source; this doesn't turn an upstream signature into a wrapper signature.
"""
import argparse
import hashlib
import hmac
import io
import json
import re
import stat
import sys
import zipfile

MAX_SOURCE_BYTES = 256 * 1024
ZIP_MARKERS = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")


def wrap(source, plugin_id, version, source_sha256):
    if not re.fullmatch(r"local-task-[a-z][a-z0-9-]{0,52}", plugin_id):
        raise ValueError("use a local-task-* identity already declared by your own source")
    if not re.fullmatch(r"[A-Za-z0-9.+-]{1,64}", version):
        raise ValueError("invalid task version")
    if not re.fullmatch(r"[0-9a-f]{64}", source_sha256):
        raise ValueError("source SHA-256 must be 64 lowercase hex characters")
    if not source or len(source) > MAX_SOURCE_BYTES:
        raise ValueError("source is empty or exceeds 256 KiB")
    if not hmac.compare_digest(hashlib.sha256(source).hexdigest(), source_sha256):
        raise ValueError("source SHA-256 mismatch")
    if source.startswith(ZIP_MARKERS) or b"\x00" in source:
        raise ValueError("expected a single UTF-8 JavaScript source file, not an archive")
    source.decode("utf-8")  # Validate; never re-encode or normalize source bytes.
    manifest = {
        "id": plugin_id, "version": version, "category": "scheduled_task",
        "target": "task-script", "entry": "script.js",
        "aigx_local_wrapper": {"trust_scope": "local_operator", "source_sha256": source_sha256},
    }
    # The actual AIGX verifier still checks this manifest against the JS
    # declaration, then separately verifies pins, signature and permissions.
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", allowZip64=False) as out:
        for entry, body in (
            ("pack.json", json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")),
            ("script.js", source),
        ):
            info = zipfile.ZipInfo(entry, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            out.writestr(info, body, compress_type=zipfile.ZIP_STORED)
    return archive.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--id", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--source-sha256", required=True)
    args = parser.parse_args()
    try:
        source = sys.stdin.buffer.read(MAX_SOURCE_BYTES + 1)
        archive = wrap(source, args.id, args.version, args.source_sha256)
    except (ValueError, OSError) as exc:
        parser.exit(2, f"task ZIP not produced: {exc}\n")
    sys.stdout.buffer.write(archive)
    print(json.dumps({
        "scope": "local_packaging_only", "trust_scope": "local_operator",
        "id": args.id, "version": args.version,
        "source_sha256": args.source_sha256, "source_bytes": len(source),
        "archive_sha256": hashlib.sha256(archive).hexdigest(), "archive_bytes": len(archive),
        "publisher_signature": "none", "approved": False,
    }, sort_keys=True), file=sys.stderr)


if __name__ == "__main__":
    main()
