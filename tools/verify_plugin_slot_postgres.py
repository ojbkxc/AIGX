#!/usr/bin/env python3
"""Exercise the check-in slot SQL and optional Rust adapter in isolated PostgreSQL."""
import argparse
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
SCHEMA = ROOT / "src/plugin_package/task_calendar/checkin_slot.sql"
CONTRACT = "aigx_plugin_checkin"
MINUTE_MS = 60_000
CLOCK = "SELECT floor(extract(epoch FROM clock_timestamp()))::bigint * 1000"


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def expect(actual, expected):
    if actual != expected:
        raise AssertionError(f"expected {expected!r}, got {actual!r}")


def wait_for(predicate, message, timeout=10, interval=0.05):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        time.sleep(interval)


def scenario(client, env, restart):
    def sql(query):
        return subprocess.run(
            [*client, "-c", query], env=env, text=True, check=True,
            timeout=12, stdout=subprocess.PIPE,
        ).stdout.strip()

    def slot_args(revision, pin, due, *, generation=1, account="acct"):
        return f"'t','{account}','checkin',{revision},{generation},decode(repeat('{pin}',32),'hex'),{due}"

    def schedule(args, enabled=True, *, expected_revision=None):
        expected = "NULL" if expected_revision is None else str(expected_revision)
        return f"SELECT {CONTRACT}.set_schedule({args},{str(enabled).lower()},{expected})"

    def claim(args, owner="original"):
        return f"SELECT {CONTRACT}.claim_slot({args},'{owner}')"

    def authorize(args, owner="original"):
        return f"SELECT {CONTRACT}.authorize_start({args},'{owner}')"

    def complete(args, owner="original", outcome="confirmed"):
        return f"SELECT {CONTRACT}.complete_slot({args},'{owner}','{outcome}')"

    sql(SCHEMA.read_text(encoding="utf-8"))
    wait_for(lambda: int(sql(CLOCK)) % MINUTE_MS <= 20_000,
             "did not reach the start of a UTC slot", timeout=65, interval=0.5)
    now = int(sql(CLOCK))
    due = now - now % MINUTE_MS
    next_due = due + MINUTE_MS
    old = slot_args(1, "11", due)
    current = slot_args(2, "22", due, generation=2)
    expect(sql(schedule(current, expected_revision=1)), "f")
    expect(sql(schedule(old)), "t")
    winner_ready = """SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE application_name = 'aigx-slot-winner' AND state = 'idle in transaction'
          AND query LIKE 'SELECT aigx_plugin_checkin.%')"""
    contender_blocked = """SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE application_name = 'aigx-slot-contender' AND wait_event_type = 'Lock')"""

    def race(first_query, second_query, end, expected_first, expected_second):
        with subprocess.Popen(
            client, env={**env, "PGAPPNAME": "aigx-slot-winner"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ) as first:
            try:
                first.stdin.write(f"BEGIN;\n{first_query};\n")
                first.stdin.flush()
                wait_for(lambda: sql(winner_ready) == "t", "winner did not hold the transaction")
                with subprocess.Popen(
                    [*client, "-c", second_query],
                    env={**env, "PGAPPNAME": "aigx-slot-contender"},
                    stdout=subprocess.PIPE, text=True,
                ) as second:
                    try:
                        wait_for(lambda: sql(contender_blocked) == "t", "second session did not contend")
                        out, _ = first.communicate(f"{end};\n", timeout=12)
                        expect(first.returncode, 0)
                        expect(out.strip(), expected_first)
                        out, _ = second.communicate(timeout=12)
                        expect(second.returncode, 0)
                        expect(out.strip(), expected_second)
                    finally:
                        stop(second)
            finally:
                stop(first)

    # If the reservation never committed, no dispatch was permitted.
    race(claim(old), claim(old, "contender"), "ROLLBACK", "admitted", "admitted")
    expect(sql(f"SELECT owner FROM {CONTRACT}.slots"), "contender")
    sql(f"TRUNCATE {CONTRACT}.slots")
    # If the reservation committed, losing the worker cannot permit a retry.
    race(claim(old), claim(old, "contender"), "COMMIT", "admitted", "already_claimed")
    expect(sql(claim(old)), "already_claimed")
    expect(sql(complete(old, "contender")), "f")
    expect(sql(f"SELECT outcome FROM {CONTRACT}.slots"), "indeterminate")
    expect(sql(schedule(current)), "f")
    expect(sql(schedule(current, expected_revision=1)), "t")
    expect(sql(schedule(old, expected_revision=2)), "f")
    expect(sql(schedule(slot_args(3, "22", due, generation=1), expected_revision=2)), "f")
    expect(sql(complete(old)), "f")
    expect(sql(complete(current)), "f")
    expect(sql(f"SELECT outcome FROM {CONTRACT}.slots"), "indeterminate")
    expect(sql(claim(slot_args(1, "22", due, generation=2))), "ineligible")
    expect(sql(claim(slot_args(2, "11", due, generation=2))), "ineligible")
    expect(sql(claim(slot_args(2, "22", due, generation=1))), "ineligible")
    expect(sql(claim(slot_args(2, "22", due, generation=2, account="unknown"))), "ineligible")
    expect(sql(claim(slot_args(2, "22", due + 1, generation=2))), "ineligible")
    expect(sql(claim(current)), "already_claimed")

    revoked = slot_args(3, "22", due, generation=2)
    reenabled = slot_args(4, "22", due, generation=2)
    # Both writers read revision 2. The second writer's higher proposed revision
    # must not silently reactivate the schedule after the revocation commits.
    race(schedule(revoked, False, expected_revision=2),
         schedule(reenabled, expected_revision=2), "COMMIT", "t", "f")

    # Simulate the obsolete overload in an existing database. Reinstallation
    # must remove the old write entry point while preserving the stored ledger.
    legacy_signature = f"{CONTRACT}.set_schedule(text,text,text,bigint,bigint,bytea,bigint,boolean)"
    sql(f"CREATE FUNCTION {legacy_signature} RETURNS boolean LANGUAGE sql AS $$ SELECT false $$")
    sql(SCHEMA.read_text(encoding="utf-8"))
    expect(sql(f"SELECT to_regprocedure('{legacy_signature}') IS NULL"), "t")

    restart()
    expect(sql(f"SELECT revision, enabled FROM {CONTRACT}.schedules"), "3|f")
    expect(sql(f"SELECT outcome FROM {CONTRACT}.slots"), "indeterminate")
    expect(sql(claim(revoked)), "ineligible")
    expect(sql(schedule(reenabled, expected_revision=3)), "t")
    expect(sql(claim(reenabled)), "already_claimed")

    future = slot_args(5, "22", next_due, generation=2)
    revocation = slot_args(6, "22", next_due, generation=2)
    restored = slot_args(7, "22", next_due, generation=2)
    expect(sql(schedule(future, expected_revision=4)), "t")
    expect(sql(claim(future)), "ineligible")
    wait_for(lambda: int(sql(CLOCK)) >= next_due, "next UTC slot did not start", timeout=65, interval=0.5)
    race(schedule(revocation, False, expected_revision=5), claim(future), "COMMIT", "t", "ineligible")
    expect(sql(claim(revocation)), "ineligible")
    expect(sql(schedule(restored, expected_revision=6)), "t")
    expect(sql(claim(restored)), "admitted")
    expect(sql(claim(restored)), "already_claimed")
    expect(sql(complete(restored)), "f")
    expect(sql(authorize(restored, "contender")), "f")
    expect(sql(authorize(restored)), "t")
    expect(sql(authorize(restored)), "f")
    expect(sql(complete(restored, outcome="indeterminate")), "f")
    expect(sql(complete(restored)), "t")
    expect(sql(complete(restored, outcome="rejected")), "f")
    expect(sql(f"SELECT outcome FROM {CONTRACT}.slots ORDER BY due"), "indeterminate\nconfirmed")

    before = slot_args(1, "11", next_due, account="before")
    before_revoked = slot_args(2, "11", next_due, account="before")
    before_restored = slot_args(3, "11", next_due, account="before")
    expect(sql(schedule(before)), "t")
    expect(sql(claim(before)), "admitted")
    race(schedule(before_revoked, False, expected_revision=1), authorize(before), "COMMIT", "t", "f")
    expect(sql(schedule(before_restored, expected_revision=2)), "t")
    expect(sql(claim(before_restored)), "already_claimed")
    expect(sql(authorize(before_restored)), "f")

    after = slot_args(1, "11", next_due, account="after")
    after_revoked = slot_args(2, "11", next_due, account="after")
    expect(sql(schedule(after)), "t")
    expect(sql(claim(after)), "admitted")
    race(authorize(after), schedule(after_revoked, False, expected_revision=1), "COMMIT", "t", "t")
    expect(sql(complete(after)), "f")

    past = slot_args(1, "11", due, account="past")
    expect(sql(schedule(past)), "t")
    expect(sql(claim(past)), "ineligible")


def rust_acceptance(client, env, sock, user):
    test = "plugin_package::task_calendar::checkin_slot::tests::postgres_dispatch"
    subprocess.run([*client, "-c", "CREATE DATABASE aigx_slot_rust_fixture"],
                   env=env, check=True, timeout=12)
    result = subprocess.run(
        ["cargo", "test", "--locked", "--features", "postgres", "--bin", "aigx",
         test, "--", "--exact", "--ignored", "--nocapture"],
        cwd=ROOT, env={**env, "AIGX_SLOT_TEST_SOCKET": str(sock), "AIGX_SLOT_TEST_USER": user},
        stdout=subprocess.PIPE, text=True, timeout=30 * 60,
    )
    print(result.stdout, end="")
    result.check_returncode()
    if f"test {test} ... ok" not in result.stdout.splitlines():
        raise AssertionError("the Rust check-in adapter acceptance did not run")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path)
    parser.add_argument("--run-rust", action="store_true", help="run the hosted Rust adapter acceptance")
    args = parser.parse_args()
    tools = []
    for name in ("initdb", "postgres", "psql"):
        tool = shutil.which(name, path=str(args.bin_dir) if args.bin_dir else None)
        if tool is None:
            parser.error(f"local PostgreSQL binary missing: {name}")
        tools.append(os.path.abspath(tool))
    initdb, postgres, psql = tools
    if os.geteuid() == 0:
        parser.error("run as an unprivileged user; initdb refuses root")
    env = {key: val for key, val in os.environ.items() if not key.startswith("PG")}
    env.update(PGPASSFILE=os.devnull, LC_ALL="C")
    user = pwd.getpwuid(os.geteuid()).pw_name
    with tempfile.TemporaryDirectory(prefix="aigx-pg-slot-", dir="/tmp") as tmp:
        work = Path(tmp)
        data, sock = work / "data", work / "sock"
        sock.mkdir(mode=0o700)
        subprocess.run(
            [initdb, "-D", str(data), "--auth=trust", "--no-locale",
             "--encoding=UTF8", "--username", user],
            check=True, env=env, timeout=30, stdout=subprocess.DEVNULL,
        )
        client = [psql, "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
                  "-h", str(sock), "-p", "5432", "-U", user, "-d", "postgres"]
        server_args = [postgres, "-D", str(data), "-c", "listen_addresses=",
                       "-c", f"unix_socket_directories={sock}", "-c", "unix_socket_permissions=0700",
                       "-c", "port=5432", "-c", "statement_timeout=16000",
                       "-c", "idle_in_transaction_session_timeout=20000"]
        with (work / "postgres.log").open("w+") as log:
            server = None

            def start():
                nonlocal server
                server = subprocess.Popen(server_args, env=env, stdout=log, stderr=log)

                def ready():
                    return server.poll() is None and subprocess.run(
                        [*client, "-c", "SELECT 1"], env=env, timeout=2,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    ).returncode == 0

                wait_for(ready, "isolated PostgreSQL did not start")

            def restart():
                stop(server)
                expect(server.returncode, 0)
                start()

            try:
                start()
                scenario(client, env, restart)
                if args.run_rust:
                    rust_acceptance(client, env, sock, user)
            except Exception:
                log.seek(0)
                print(log.read()[-4000:], end="")
                raise
            finally:
                if server is not None:
                    stop(server)
    print("postgres plugin slot contract: revision fencing, restart, completion, and no replay verified")


if __name__ == "__main__":
    main()
