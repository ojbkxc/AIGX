#!/usr/bin/env python3
"""Hosted-only offline custody CLI acceptance; requires an existing Linux aigx binary."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import shutil
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import zipfile

UID = 61001  # Intentionally unmapped on the hosted image.
ID, VERSION, TARGET = "fixture", "1.0.0", "wasm32-unknown-unknown"
FLAG = "--offline-import-plugin-original"
APP_ID = 0x414F4353
MOUNT = Path("/var/lib")
LEAF = MOUNT / "aigx-plugin-custody"
DB = LEAF / "originals.sqlite3"
NS_KEYS = ("mnt", "net", "pid")


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def namespace_ids():
    return tuple(os.readlink(f"/proc/self/ns/{kind}") for kind in NS_KEYS)


def sha(data):
    return hashlib.sha256(data).digest()


def fixture(comment=b""):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
        # Same archive layout as source_match::tests::package. The WASM header
        # has no sections, imports, exports, or behavior; never execute it.
        archive.writestr(zipfile.ZipInfo("pack.json"), json.dumps({
            "id": ID, "version": VERSION, "protocol": 1,
            "providers": [{"id": "fixture"}], "entry": {TARGET: "fixture.wasm"},
        }))
        archive.writestr(zipfile.ZipInfo("wasm.json"), '{"abi":1,"requires":[],"origins":[]}')
        archive.writestr(zipfile.ZipInfo("fixture.wasm"), b"\0asm\x01\0\0\0")
        archive.comment = comment
    original = output.getvalue()
    catalog = json.dumps({"schemaVersion": 2, "plugins": [{
        "id": ID, "version": VERSION, "category": "agent", "asset": {
            "size": len(original), "target": TARGET, "sha256": sha(original).hex(),
            "url": "https://plugins.example.test/a.zip",
        },
    }]}, separators=(",", ":")).encode()
    framed = struct.pack("!II", len(catalog), len(original)) + catalog + original
    return catalog, original, framed


def require_private_mounts(mounts):
    observed = set()
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        fields = line.split(" - ", 1)[0].split()
        if fields[4] in mounts:
            observed.add(fields[4])
            require(not any(field.startswith(("shared:", "master:", "propagate_from:"))
                            for field in fields[6:]), "test mount ancestor still has propagation")
    return observed


def verify_no_gateway(home):
    interfaces = {line.split(":", 1)[0].strip()
                  for line in Path("/proc/net/dev").read_text().splitlines()[2:]}
    require(interfaces == {"lo"}, "namespace has a network link other than loopback")
    for family in ("tcp", "tcp6"):
        table = Path("/proc/net") / family
        if table.exists():
            require(all(line.split()[3] != "0A" for line in table.read_text().splitlines()[1:]),
                    "unexpected listener in offline network namespace")
    require(not any(home.iterdir()), "offline command wrote default gateway HOME/data")


def acceptance(binary, home):
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "LC_ALL": "C"}

    def invoke(arguments, input_bytes):
        run = subprocess.run(
            [str(binary), *arguments], input=input_bytes,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=home,
            user=UID, group=UID, extra_groups=(), umask=0o077, timeout=8,
        )
        verify_no_gateway(home)
        return run

    def cli(input_bytes, pin, more=()):
        return invoke([FLAG, ID, VERSION, pin, *more], input_bytes)

    def refuses(run, marker):
        require(run.returncode != 0 and run.stdout == b"" and marker in run.stderr,
                f"wrong refusal for {marker!r}: exit={run.returncode}, stderr={run.stderr[:200]!r}")

    def succeeds(run, marker):
        require(run.returncode == 0 and run.stdout == marker + b"\n" and run.stderr == b"",
                f"wrong success for {marker!r}: exit={run.returncode}, stderr={run.stderr[:200]!r}")

    verify_no_gateway(home)
    catalog, original, framed = fixture()
    pin = sha(catalog).hex()
    archive_pin = sha(original).hex()
    module_pin = sha(b"\0asm\x01\0\0\0").hex()
    check_args = ["--offline-check-plugin-original", ID, VERSION, pin, archive_pin, module_pin]
    check_refusal = b"retained original, package or module pin unavailable or mismatched"
    require(not list(LEAF.iterdir()), "custody test leaf not initially empty")
    refuses(invoke(check_args, catalog), check_refusal)
    require(not list(LEAF.iterdir()), "read-only check created custody storage")
    refuses(cli(framed, pin, ("unexpected",)), b"usage: aigx --offline-import-plugin-original")
    require(not list(LEAF.iterdir()), "malformed CLI args touched custody storage")
    refuses(cli(framed[:-1], pin), b"invalid input framing")
    require(not list(LEAF.iterdir()), "malformed frame touched custody storage")
    refuses(cli(framed, "0" * 64), b"catalog and original did not match")
    require(not list(LEAF.iterdir()), "mismatched pin touched custody storage")
    succeeds(cli(framed, pin), b"offline original retained")
    succeeds(cli(framed, pin), b"offline original already retained")
    before = DB.read_bytes()
    checked = invoke(check_args, catalog)
    require(checked.returncode == 0 and checked.stderr == b"", "exact read-only check failed")
    require(json.loads(checked.stdout) == {
        "id": ID, "version": VERSION, "target": TARGET,
        "catalog_sha256": pin, "archive_sha256": archive_pin, "archive_bytes": len(original),
        "module_sha256": module_pin, "module_bytes": 8, "publisher_signature": "not_checked",
        "wasm_engine_validation": "not_checked", "runtime_authorized": False,
    }, "offline check returned unexpected metadata or runtime authority")
    refuses(invoke([*check_args[:-1], "0" * 64], catalog), check_refusal)
    require(DB.read_bytes() == before, "read-only checks rewrote custody bytes")
    changed_catalog, changed_original, changed = fixture(b"changed but inert ZIP comment")
    require(changed_original != original, "changed archive fixture was unchanged")
    refuses(cli(changed, sha(changed_catalog).hex()), b"different evidence already retained for release")
    require({p.name for p in LEAF.iterdir()} == {DB.name}, "unexpected custody sidecar or artifact")
    metadata = DB.lstat()
    require(stat.S_ISREG(metadata.st_mode) and stat.S_IMODE(metadata.st_mode) == 0o600
            and metadata.st_nlink == 1 and metadata.st_uid == UID, "custody DB ownership/mode mismatch")
    conn = sqlite3.connect(DB.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        require(conn.execute("PRAGMA application_id").fetchone() == (APP_ID,), "wrong custody DB")
        rows = conn.execute(
            "SELECT id,version,target,catalog_sha,archive_sha,archive_size,original FROM originals_v1"
        ).fetchall()
        require(rows == [(ID, VERSION, TARGET, sha(catalog), sha(original), len(original), original)],
                "retained ZIP bytes or pin changed after replay/conflict")
    finally:
        conn.close()
    verify_no_gateway(home)


def inside(stage, host_namespaces):
    observed = namespace_ids()
    # Deliberately fail before mount if invoked outside the verified namespaces.
    require(os.geteuid() == 0 and os.getpid() == 1 and len(host_namespaces) == len(NS_KEYS)
            and all(inner != outer for inner, outer in zip(observed, host_namespaces)),
            "disposable PID, net, and mount namespaces required")
    require(stage.parent == Path("/tmp") and stage.name.startswith("aigx-cli-") and stage.is_dir(),
            "private staged workspace required")
    try:
        pwd.getpwuid(UID)
    except KeyError:
        pass
    else:
        raise AssertionError("synthetic UID is already assigned")
    backing, home = stage / "var-lib", stage / "home"
    mounted = False
    try:
        require("/" in require_private_mounts({"/", "/var", str(MOUNT)}),
                "could not verify private mount ancestry")
        backing.mkdir(mode=0o755)
        backing.chmod(0o755)
        home.mkdir(mode=0o700)
        home.chmod(0o700)
        os.chown(home, UID, UID)
        subprocess.run(["/usr/bin/mount", "--bind", str(backing), str(MOUNT)], check=True, timeout=5)
        mounted = True
        require(os.path.samestat(backing.stat(), MOUNT.stat()), "private /var/lib bind not active")
        require(str(MOUNT) in require_private_mounts({str(MOUNT)}), "/var/lib bind missing")
        require(not LEAF.exists(), "existing custody path present inside private namespace")
        LEAF.mkdir(mode=0o700)
        LEAF.chmod(0o700)
        os.chown(LEAF, UID, UID)
        acceptance(stage / "aigx", home)
    finally:
        if mounted:
            subprocess.run(["/usr/bin/umount", str(MOUNT)], check=True, timeout=5)
        # Only paths created in the fresh staged workspace.
        for local in (backing, home):
            if local.exists():
                shutil.rmtree(local)
    print("offline-original-cli: isolated real CLI retention, exact replay and byte preservation verified")


def main():
    if sys.argv[1:2] == ["--inside"]:
        require(len(sys.argv) == 6, "invalid isolated entrypoint")
        inside(Path(sys.argv[2]), tuple(sys.argv[3:]))
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    require(sys.platform == "linux" and os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and os.geteuid() != 0,
            "requires an unprivileged GitHub-hosted Linux job")
    with tempfile.TemporaryDirectory(prefix="aigx-cli-", dir="/tmp") as temp:
        stage = Path(temp)
        # The staged binary and script contain no credentials; child UID must traverse.
        stage.chmod(0o755)
        shutil.copyfile(args.binary.resolve(strict=True), stage / "aigx")
        shutil.copyfile(Path(__file__).resolve(strict=True), stage / "verify.py")
        (stage / "aigx").chmod(0o755)
        subprocess.run([
            "/usr/bin/sudo", "-n", "--", "/usr/bin/unshare", "--mount", "--propagation", "private",
            "--net", "--pid", "--fork", "--mount-proc", "--kill-child", "--", "/usr/bin/python3",
            str(stage / "verify.py"), "--inside", str(stage), *namespace_ids(),
        ], check=True, timeout=75)


if __name__ == "__main__":
    main()
