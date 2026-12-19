#!/usr/bin/env python3
"""Manual, disposable, real HTTP/CLI proof for one exact disabled A2A task."""
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import pwd
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

import qa_official_task_network as network

PLUGIN = "agent2api-task-ai-status-watch"
VERSION = "1.0.0"
TAG = "task-ai-status-watch-v1.0.0"
ARCHIVE = "06eb45d958cf3e5f67d464aa27e1fa91ea353d48582d191870d1a286d0149256"
SCRIPT = "a40a225d578f8d2f79c7e747ae374c0b059ad3eaee491447b2a5c3ae9690c5c8"
PUBLISHER = "7cdac378ff9bf23b72ae1b686f19859b3c802c26eed13c699f7df39f027352d6"
SOURCE = "official"
SOURCE_PATH = f"/api/plugins/sources/{SOURCE}"
TASK_PATH = f"{SOURCE_PATH}/upstream-task/"
CATALOG = "https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json"
ADMIN = "admin@gmail.com"
APPROVE_KIND = "install-disabled-status-watch-1.0.0"
INERT_MESSAGE = "plugin guest execution disabled in custody QA build"
DB_PATH = "fixture-data/data/aigx.db"
AUTHORITY = "plugin_official_task_install_authority_v1"
INSTALL = "plugin_official_task_private_install_v1"
AUDIT = "plugin_official_task_private_install_audit_v1"
REVOKE = "plugin_official_task_receipt_revocation_v1"
STAGE = "plugin_official_task_custody_v1"
APPROVAL = "plugin_official_task_approval_v1"


class QaError(Exception):
    """This exception is safe for Actions logs. Never put body data in it."""


def require(condition, reason):
    if not condition:
        raise QaError(reason)


def sha(value):
    return hashlib.sha256(value).hexdigest()


def hex_pin(value):
    require(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value), "missing exact digest")
    return value


def isolated_env(home, install=False, port=None):
    # No inherited proxy, credentials, feature gates, trial, or worker flags.
    env = {
        "HOME": str(home), "TMPDIR": str(home), "PATH": "/usr/bin:/bin",
        "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt", "RUST_LOG": "info",
    }
    if install:
        env["AIGX_EXPERIMENTAL_PRIVATE_TASK_INSTALL"] = "enabled"
    if port is not None:
        env["AIGX_SERVER__PORT"] = str(port)
    return env


class Server:
    def __init__(self, port):
        self.port = port

    def request(self, method, path, value=None, token=None, status=200):
        # Direct literal loopback, no proxies/redirects, and never log HTTP bodies.
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=45)
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        try:
            connection.request(method, path, json.dumps(value) if value is not None else None, headers)
            response = connection.getresponse()
            require(response.status == status, f"{method} {path}: expected {status}, got {response.status}")
            data = response.read(8 * 1024 * 1024 + 1)
            require(len(data) <= 8 * 1024 * 1024, "response exceeded fixture bound")
            payload = json.loads(data)
            if status != 200:
                require(payload.get("success") is False, f"{method} {path}: expected API refusal")
                return payload
            require(payload.get("success") is True, f"{method} {path}: missing success envelope")
            return payload.get("data", payload)
        finally:
            connection.close()

    def task(self, operation, body, token=None, status=200):
        return self.request("POST", TASK_PATH + operation, body, token, status)

    def login(self, password):
        result = self.request("POST", "/api/auth/login", {"email": ADMIN, "password": password})
        token = result.get("token")
        require(result.get("role") == "admin" and isinstance(token, str) and token,
                "the disposable local admin login did not return an admin session")
        return token

    def schedules(self, token):
        tasks = self.request("GET", "/api/scheduled-tasks", token=token)["tasks"]
        require(isinstance(tasks, list) and tasks, "normal schedule list unavailable")
        backend = [row for row in tasks if row["canRun"] is True]
        require(backend and all(row["enabled"] is False for row in backend), "fixture backend schedules are not disabled")
        return sorted((row["id"], row["enabled"], row["canRun"]) for row in tasks)

    def no_global_install(self, token):
        rows = self.request("GET", "/api/plugins/installs", token=token)
        require(rows["installs"] == [] and rows["runner_attached"] is False
                and rows["runtime_authorized"] is False, "global registry or runner unexpectedly active")
        # No local consumer-registry opt-in is present on either server.
        self.request("GET", "/api/plugins/route-network", token=token, status=503)


def tracer(binary, trace, *args, detached=False):
    return ["/usr/bin/strace", *(["-D"] if detached else []), "-f", "-qq", "-e", "trace=execve,execveat",
            "-s", "4096", "-o", str(trace), "--", str(binary), *args]


def no_child_exec(binary, trace, name):
    attempts = [line for line in trace.read_text().splitlines() if "execve(" in line or "execveat(" in line]
    require(len(attempts) == 1 and f'execve("{binary}",' in attempts[0],
            f"{name}: unexpected subprocess exec or missing trace")


@contextlib.contextmanager
def serve(binary, home, name, install=False):
    with socket.socket() as port_socket:
        port_socket.bind(("127.0.0.1", 0))
        port = port_socket.getsockname()[1]
    trace = home / f"{name}.exec"
    log = home / f"{name}.log"
    with log.open("xb") as output:
        # strace -D leaves aigx a direct child: SIGTERM goes to its real handler.
        # Only exec calls are captured, not HTTP bodies, data or credentials.
        command = tracer(binary, trace, detached=True)
        process = subprocess.Popen(command, cwd=home, env=isolated_env(home, install, port),
                                   stdin=subprocess.DEVNULL, stdout=output,
                                   stderr=subprocess.STDOUT, start_new_session=True)
        while_deadline = time.monotonic() + 40
        finished = False
        try:
            while time.monotonic() < while_deadline:
                require(process.poll() is None, f"{name}: daemon exited before ready (logs withheld)")
                # Never talk to a different process if ephemeral port was reused.
                if owns_listener(process.pid, port):
                    break
                time.sleep(0.15)
            else:
                raise QaError(f"{name}: verified loopback listener did not start")
            yield Server(port), log
            finished = True
        finally:
            if process.poll() is None:
                process.send_signal(signal.SIGTERM)
                try:
                    process.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=5)
                    raise QaError(f"{name}: graceful shutdown did not complete") from None
            if finished:
                require(process.returncode == 0, f"{name}: daemon shutdown failed (logs withheld)")
                no_child_exec(binary, trace, name)


def owns_listener(pid, port):
    # This fixture binds IPv4 loopback only (01 00 00 7F in /proc/net/tcp).
    local = f"0100007F:{port:04X}"
    try:
        sockets = {os.readlink(entry) for entry in Path(f"/proc/{pid}/fd").iterdir()}
        return any(fields[1] == local and fields[3] == "0A" and f"socket:[{fields[9]}]" in sockets
                   for fields in (line.split() for line in Path("/proc/net/tcp").read_text().splitlines()[1:]))
    except FileNotFoundError:
        # File descriptors can be opened/closed during startup.
        return False


def boot_config(home):
    config = home / ".aigx" / "config.toml"
    config.parent.mkdir(mode=0o700)
    config.write_text(
        "[server]\nhost='127.0.0.1'\ndata_dir='fixture-data'\n"
        "[usage]\nmodels_dev_enabled=false\nhub_fallback_enabled=false\n"
        "[security]\ncaptcha_enabled=false\n"
        "[scheduled_tasks.modelRefresh]\nenabled=false\ninterval=1440\n"
        "[scheduled_tasks.updateCheck]\nenabled=false\ninterval=20\n"
    )


def binding_matches(binding, candidate):
    expected = {
        "format": "a2a_task_publisher_bound_v1",
        "source_id": SOURCE, "source_revision": candidate["expected_source_revision"],
        "snapshot_revision": candidate["expected_snapshot_revision"],
        "catalog_sha256": candidate["expected_catalog_sha256"],
        "plugin_id": PLUGIN, "version": VERSION, "release_ref": TAG,
        "archive_sha256": ARCHIVE, "archive_bytes": 10625,
        "module_sha256": SCRIPT, "module_bytes": 31048,
        "publisher_key_id": "official-2026", "publisher_key_sha256": sha(bytes.fromhex(PUBLISHER)),
    }
    require(all(binding.get(k) == v for k, v in expected.items()), "custody binding differs from pinned release")
    return hex_pin(binding["permissions_sha256"])


def prepare(binary, home):
    boot_config(home)
    with serve(binary, home, "prepare") as (server, log):
        matches = re.findall(r"email=admin@gmail\.com \| username=admin \| password=(Aigx-[A-Za-z0-9_-]{24})",
                             log.read_text())
        require(len(matches) == 1, "fresh fixture administrator bootstrap missing")
        bootstrap_password = matches[0]
        password = "Fixture-1!" + secrets.token_urlsafe(32)
        init_token = server.login(bootstrap_password)
        server.request("POST", "/api/auth/change-password",
                       {"old_password": bootstrap_password, "new_password": password}, init_token)
        admin = server.login(password)
        server.no_global_install(admin)
        server.schedules(admin)
        source = server.request("PUT", SOURCE_PATH, {
            "url": CATALOG, "trusted_keys": [{"key_id": "official-2026", "public_key": PUBLISHER}],
            "signature_format": "a2a_task_v1", "expected_revision": 0,
        }, admin)["source"]
        snapshot = server.request("POST", SOURCE_PATH + "/refresh",
                                  {"expected_revision": source["revision"]}, admin)["source"]["snapshot"]
        require(snapshot["official_task_transport"] is True, "official transport not used")
        candidate = {
            "plugin_id": PLUGIN, "version": VERSION, "release_ref": TAG, "archive_sha256": ARCHIVE,
            "expected_source_revision": source["revision"], "expected_snapshot_revision": snapshot["revision"],
            "expected_catalog_sha256": hex_pin(snapshot["catalog_sha256"]),
        }
        server.task("verify", candidate, status=401)
        server.task("install-review", candidate, admin, 503)
        verified = server.task("verify", candidate, admin)
        require(verified["mode"] == "official_a2a_task_verification_read_only"
                and verified["preview_saved"] is False and verified["runtime_authorized"] is False,
                "verify crossed read-only boundary")
        evidence = verified["evidence"]
        require(evidence["verification_state"] == evidence["signature_state"] == "verified"
                and evidence["declared_archive_sha256"] == evidence["archive_sha256"] == ARCHIVE
                and evidence["declared_archive_bytes"] == evidence["archive_bytes"] == 10625
                and evidence["module_sha256"] == SCRIPT and evidence["module_bytes"] == 31048
                and evidence["module_binding"] == "matched_publisher_signature",
                "exact publisher artifact was not verified on the current feed")
        staged = server.task("stage", candidate, admin)
        require(staged["artifact_staged"] is True and staged["install_approved"] is False
                and staged["runtime_authorized"] is False, "stage crossed custody boundary")
        review = server.task("approval-review", candidate, admin)["review"]
        binding = staged["staged"]["binding"]
        permissions = binding_matches(binding, candidate)
        require(permissions == evidence["permissions_digest"] and review["staged"] == staged["staged"]
                and review["stage_sha256"] == staged["stage_sha256"] and review["approval_revision"] == 0,
                "approval must use exact staged permissions and CAS zero")
        approval = server.task("approve", {
            "candidate": candidate, "expected_stage_sha256": hex_pin(review["stage_sha256"]),
            "expected_permissions_sha256": permissions,
            "expected_approval_revision": 0, "confirm_permissions": True,
        }, admin)
        require(approval["custody_approved"] is True and approval["install_approved"] is False
                and approval["runtime_authorized"] is False and approval["approval"]["approval_revision"] == 1
                and approval["approval"]["binding"] == binding, "approval crossed custody boundary")
        receipt = server.task("revocation-review", {"plugin_id": PLUGIN, "version": VERSION}, admin)["review"]
        require(receipt["approval_revision"] == 1 and receipt["revocation_revision"] == 0
                and receipt["archive_sha256"] == ARCHIVE and receipt["stage_sha256"] == review["stage_sha256"],
                "approved receipt is not the exact staged original")
        server.no_global_install(admin)
    return {"password": password, "binding": binding, "authority": {
        "source_id": SOURCE, "candidate": candidate, "expected_receipt_sha256": hex_pin(receipt["receipt_sha256"]),
        "expected_stage_sha256": review["stage_sha256"], "expected_permissions_sha256": permissions,
        "expected_approval_revision": 1, "confirm_authority_bootstrap": True,
    }}


def book_and_stage(db):
    (value,) = db.execute("SELECT value FROM kv WHERE key='plugin_center:v1'").fetchone()
    book = json.loads(value)
    require(book["installs"] == {} and book["previews"] == {}, "legacy records or previews present")
    (staged, archive, script) = db.execute(f"SELECT evidence,archive,module FROM {STAGE} WHERE plugin_id=? AND version=?",
                                           (PLUGIN, VERSION)).fetchone()
    (receipt,) = db.execute(f"SELECT receipt FROM {APPROVAL} WHERE plugin_id=? AND version=? AND revision=1",
                            (PLUGIN, VERSION)).fetchone()
    require(len(archive) == 10625 and sha(archive) == ARCHIVE and len(script) == 31048 and sha(script) == SCRIPT,
            "SQLite retained different original bytes")
    require(db.execute(f"SELECT COUNT(*) FROM {STAGE}").fetchone() == (1,)
            and db.execute(f"SELECT COUNT(*) FROM {APPROVAL}").fetchone() == (1,),
            "unexpected stage or approval rows")
    require(db.execute("""SELECT COUNT(*) FROM kv
        WHERE key IN ('plugin_account_pre_enrollments:v1', 'plugin_provider_accounts:v1')
           OR key LIKE 'plugin_checkin:v1:ledger:%'""").fetchone() == (0,),
            "account, routing or check-in state was unexpectedly created")
    return str(uuid.UUID(book["instance_id"])), sha(staged.encode()), sha(receipt.encode())


def row_count(db, table):
    found = db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
    if found is None:
        return 0
    # Table name is an internal constant, never HTTP/workflow input.
    return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]


def persistent_proof(path, authority, binding, install_id=None, revoked=False, original=None):
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        recorded = book_and_stage(db)
        instance = recorded[0]
        if original is not None:
            require(recorded == original, "original custody evidence or approval receipt changed on disk")
        require(row_count(db, "manual_quickjs_grant_v1") == 0, "runtime grant unexpectedly exists")
        if "expected_instance_id" in authority:
            require(instance == authority["expected_instance_id"], "database instance changed")
            require(db.execute(f"SELECT registry_instance_id FROM {AUTHORITY}").fetchall() == [(instance,)],
                    "offline authority did not persist exactly once")
        else:
            require(row_count(db, AUTHORITY) == 0, "online preparation unexpectedly initialized authority")
        if install_id is None:
            require(row_count(db, INSTALL) == row_count(db, AUDIT) == row_count(db, REVOKE) == 0,
                    "stage/approval/init unexpectedly wrote an install or revocation")
            return recorded
        rows = db.execute(f"SELECT plugin_id,installation_id,revision,scope,enabled,runtime_authorized,"
                          f"receipt_sha256,stage_sha256,binding FROM {INSTALL}").fetchall()
        require(len(rows) == 1 and rows[0][0:8] == (
            PLUGIN, install_id, 1, "private_custody", 0, 0,
            authority["expected_receipt_sha256"], authority["expected_stage_sha256"],
        ) and json.loads(rows[0][8]) == binding, "SQLite installation is not the exact private disabled row")
        audit = db.execute(f"SELECT installation_id,event,revision,receipt_sha256,stage_sha256,binding FROM {AUDIT}").fetchall()
        require(len(audit) == 1 and audit[0][0:5] == (
            install_id, "official_task_private_install_committed", 1,
            authority["expected_receipt_sha256"], authority["expected_stage_sha256"],
        ) and json.loads(audit[0][5]) == binding, "SQLite audit row does not match installation")
        require(row_count(db, REVOKE) == int(revoked), "unexpected persistent revocation count")
        if revoked:
            require(db.execute(f"SELECT plugin_id,version,receipt_sha256,revision FROM {REVOKE}").fetchone() ==
                    (PLUGIN, VERSION, authority["expected_receipt_sha256"], 1), "wrong receipt revoked")


def fixture_is_ours(home, nonce):
    require(home == home.resolve() and home.name.startswith("aigx-official-disabled-")
            and home.stat().st_uid == os.getuid() and home.stat().st_mode & 0o077 == 0
            and secrets.compare_digest((home / "fixture-marker").read_text(), nonce),
            "not the newly created disposable fixture")


def prepare_child(binary, home):
    payload = json.loads(sys.stdin.buffer.read(8193))
    fixture_is_ours(home, payload["nonce"])
    network.require_child_namespace(payload["pins"])
    print(json.dumps(prepare(binary, home)))


def offline(binary, home):
    require(os.getuid() != 0 and os.getuid() == os.geteuid(), "expected same non-root fixture owner")
    require({name for _, name in socket.if_nameindex()} == {"lo"}, "offline namespace is not loopback-only")
    bundle = json.loads(sys.stdin.buffer.read(8193))
    fixture_is_ours(home, bundle.pop("nonce"))
    path = home / DB_PATH
    require(path.is_file() and path.resolve() == path and path.stat().st_uid == os.getuid(), "unexpected fixture database")
    authority, binding = bundle["authority"], bundle["binding"]
    original = persistent_proof(path, authority, binding)
    # The online process was reaped before this child started. Never remove
    # SQLite sidecars or repair another database to get past the maintenance gate.
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as db:
        require(db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0), "SQLite checkpoint was busy")
    require(not any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")),
            "SQLite sidecars persist after the disposable daemon stopped")
    authority["expected_instance_id"] = original[0]
    trace = home / "offline-init.exec"
    init = subprocess.run(tracer(binary, trace, "--offline-init-private-official-task-authority", str(path)),
                          input=json.dumps(authority), capture_output=True, text=True,
                          env=isolated_env(home), cwd=home, timeout=30, check=False)
    require(init.returncode == 0 and init.stdout.strip() ==
            "private custody authority initialized; install_enabled=false runtime_authorized=false",
            "real offline CLI did not initialize exact custody authority (logs withheld)")
    no_child_exec(binary, trace, "offline initializer")
    persistent_proof(path, authority, binding, original=original)
    candidate = authority["candidate"]
    with serve(binary, home, "install", install=True) as (server, _):
        admin = server.login(bundle["password"])
        server.no_global_install(admin)
        before = server.schedules(admin)
        server.task("install-review", candidate, status=401)
        view = server.task("install-review", candidate, admin)
        review = view["review"]
        require(view["install_enabled"] is False and view["runtime_authorized"] is False
                and review["approval_revision"] == 1 and review["install_revision"] == 0
                and review["receipt_sha256"] == authority["expected_receipt_sha256"]
                and review["stage_sha256"] == authority["expected_stage_sha256"] and review["binding"] == binding,
                "install review did not prove exact approved custody at revision zero")
        install = {key: value for key, value in authority.items()
                   if key not in {"source_id", "expected_instance_id", "confirm_authority_bootstrap"}}
        install.update(expected_install_revision=0, confirm_install=True)
        server.task("install", dict(install, confirm_install=False), admin, 409)
        result = server.task("install", install, admin)
        record = result["installation"]
        require(result["mode"] == "official_a2a_task_private_install_disabled" and result["install_recorded"] is True
                and result["install_enabled"] is False and result["runtime_authorized"] is False
                and record["scope"] == "private_custody" and record["revision"] == 1 and record["enabled"] is False
                and record["runtime_authorized"] is False and record["binding"] == binding,
                "install did not commit a disabled private row")
        install_id = str(uuid.UUID(record["installation_id"]))
        require(server.task("install-review", candidate, admin)["review"]["install_revision"] == 1,
                "install revision did not advance to one")
        server.task("install", install, admin, 409)
        # Cover one tick of the normal 15-second plugin check-in loop while the
        # exact disabled record exists. No test invokes a run or lease endpoint.
        time.sleep(16)
        server.no_global_install(admin)
        require(server.schedules(admin) == before, "scheduler catalogue or activation changed after tick")
        # Cleanup is an explicit one-way denial on this disposable receipt only.
        identity = {"plugin_id": PLUGIN, "version": VERSION}
        dead = server.task("revoke", {
            "receipt": identity, "expected_receipt_sha256": authority["expected_receipt_sha256"],
            "expected_approval_revision": 1, "expected_revocation_revision": 0,
            "reason": "operator_request", "confirm_revocation": True,
        }, admin)
        require(dead["custody_revoked"] is True and dead["runtime_authorized"] is False, "exact revocation missing")
        refusal = server.task("install-review", candidate, admin, 409)
        require("revoked" in (refusal.get("error") or refusal.get("message") or "").lower(),
                "revoked receipt was not the reason for denial")
        server.task("install", install, admin, 409)
        require(server.schedules(admin) == before, "scheduler catalogue or activation changed")
        server.no_global_install(admin)
    persistent_proof(path, authority, binding, install_id, revoked=True, original=original)
    print("official-status-watch-disabled-install-verified registry_rows=0 grants=0 extra_execs=0 guest_gate=compiled_deny "
          "schedule_unchanged=true runtime_authorized=false receipt_revoked=true", flush=True)


def main():
    require(os.getuid() == os.geteuid() and os.getuid() != 0, "expected non-root GitHub-hosted execution")
    os.umask(0o077)
    if len(sys.argv) == 4 and sys.argv[1] in {"offline", "prepare-child"}:
        action = offline if sys.argv[1] == "offline" else prepare_child
        return action(Path(sys.argv[2]), Path(sys.argv[3]))
    require(len(sys.argv) == 2 and os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and os.environ.get("GITHUB_REF") == "refs/heads/main"
            and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("QA_CONFIRM") == APPROVE_KIND
            and os.environ.get("QA_EXPECTED_SHA") == os.environ.get("GITHUB_SHA")
            and bool(os.environ.get("GITHUB_SHA")), "expected reviewed manual-only exact-main disposable QA")
    binary = Path(sys.argv[1]).resolve(strict=True)
    require(binary.is_file() and os.access(binary, os.X_OK), "missing compiled AIGX fixture binary")
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="aigx-official-disabled-", dir=runner_temp) as tmp:
        home = Path(tmp)
        nonce = secrets.token_hex(32)
        (home / "fixture-marker").write_text(nonce)
        # Before any publisher lookup, require the actual executable to refuse
        # worker entry for the compile-time QA reason, without a job or IPC data.
        inert = subprocess.run([str(binary), "--internal-aigx-plugin-worker-v1"],
                               stdin=subprocess.DEVNULL, text=True, capture_output=True,
                               env=isolated_env(home), cwd=home, timeout=10, check=False)
        require(inert.returncode != 0 and INERT_MESSAGE in inert.stderr and not inert.stdout,
                "binary lacks unconditional custody QA guest denial")
        data = network.run_online(binary, home, {"nonce": nonce, "pins": network.official_pins()})
        print("official-status-watch-prepared network=official_tls_only signed=true custody_approved=true",
              flush=True)
        data["nonce"] = nonce
        # The only infrastructure action as root: create a fresh net namespace
        # and enable lo. Drop privileges before calling either real AIGX entry point.
        command = ["/usr/bin/sudo", "-n", "/usr/bin/unshare", "--net", "--pid", "--fork", "--kill-child", "--mount-proc",
                   "/bin/bash", "-c", 'set -e; ip link set lo up; exec /usr/sbin/runuser -u "$1" -- '
                   '/usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/python3 "$2" offline "$3" "$4"',
                   "offline-private-task", pwd.getpwuid(os.getuid()).pw_name, str(Path(__file__).resolve()), str(binary), tmp]
        result = subprocess.run(command, input=json.dumps(data), text=True, capture_output=True,
                                env=isolated_env(home), cwd=home, timeout=180, check=False)
        marker = ("official-status-watch-disabled-install-verified registry_rows=0 grants=0 extra_execs=0 guest_gate=compiled_deny "
                  "schedule_unchanged=true runtime_authorized=false receipt_revoked=true")
        if result.returncode != 0:
            # Only our fixed, deliberately sanitized diagnostics leave the fixture.
            for line in result.stderr.splitlines():
                if line.startswith("official-disabled-qa: "):
                    print(line, file=sys.stderr)
            raise QaError("offline private install fixture failed (raw logs withheld)")
        require(result.stdout.strip() == marker, "missing exact offline disabled-install proof")
        print(marker)


if __name__ == "__main__":
    try:
        main()
    except QaError as error:
        print(f"official-disabled-qa: {error}", file=sys.stderr)
        sys.exit(1)
    except Exception as error:
        # Do not print a data-bearing exception, traceback, subprocess output or environment.
        print(f"official-disabled-qa: fixture stopped ({type(error).__name__}; raw details withheld)", file=sys.stderr)
        sys.exit(1)
