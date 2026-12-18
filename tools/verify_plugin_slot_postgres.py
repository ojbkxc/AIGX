#!/usr/bin/env python3
"""Verify the plugin slot contract in a disposable PostgreSQL, not the runtime."""
import argparse
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tempfile
import time

DUE = 1_800_000_000_000
NEXT = DUE + 60_000
SCHEMA = """
CREATE TABLE schedules (
    tenant text NOT NULL, account text NOT NULL, task text NOT NULL,
    revision bigint NOT NULL, pin text NOT NULL, due bigint NOT NULL,
    enabled boolean NOT NULL, PRIMARY KEY (tenant, account, task)
);
CREATE TABLE claims (
    tenant text NOT NULL, account text NOT NULL, task text NOT NULL,
    due bigint NOT NULL, revision bigint NOT NULL, pin text NOT NULL,
    PRIMARY KEY (tenant, account, task, due)
);
CREATE FUNCTION claim_slot(t text, a text, k text, r bigint, p text, d bigint)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
    s schedules%ROWTYPE;
BEGIN
    SELECT * INTO s FROM schedules
        WHERE tenant = t AND account = a AND task = k FOR UPDATE;
    IF NOT FOUND OR NOT s.enabled OR s.revision <> r OR s.pin <> p OR s.due <> d
    THEN RETURN 'ineligible'; END IF;
    INSERT INTO claims (tenant, account, task, due, revision, pin)
        VALUES (t, a, k, d, r, p)
        ON CONFLICT (tenant, account, task, due) DO NOTHING;
    IF FOUND THEN RETURN 'admitted'; END IF;
    RETURN 'already_claimed';
END;
$$;
"""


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


def wait_for(predicate, message):
    deadline = time.monotonic() + 10
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError(message)
        time.sleep(0.05)


def scenario(client, env):
    def sql(query):
        return subprocess.run(
            [*client, "-c", query], env=env, text=True, check=True,
            timeout=12, stdout=subprocess.PIPE,
        ).stdout.strip()

    sql(SCHEMA)
    sql(f"INSERT INTO schedules VALUES ('t', 'acct', 'checkin', 1, 'pin-a', {DUE}, true)")
    old = f"SELECT claim_slot('t', 'acct', 'checkin', 1, 'pin-a', {DUE})"
    current = "SELECT claim_slot('t', 'acct', 'checkin', 2, 'pin-b', {})"
    winner_ready = """SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE application_name = 'aigx-slot-winner' AND state = 'idle in transaction'
          AND (query LIKE 'SELECT claim_slot%' OR query LIKE 'WITH revoke AS%'))"""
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
    race(old, old, "ROLLBACK", "admitted", "admitted")
    sql("TRUNCATE claims")
    # If the reservation committed, losing the worker cannot permit a retry.
    race(old, old, "COMMIT", "admitted", "already_claimed")
    expect(sql(old), "already_claimed")
    expect(sql("SELECT count(*) FROM claims"), "1")
    sql("UPDATE schedules SET revision = 2, pin = 'pin-b'")
    expect(sql(old.replace("'pin-a'", "'pin-b'")), "ineligible")
    expect(sql(current.format(DUE).replace("'pin-b'", "'pin-a'")), "ineligible")
    expect(sql(current.format(DUE).replace("'acct'", "'unknown'")), "ineligible")
    expect(sql(current.format(DUE + 1)), "ineligible")
    expect(sql(current.format(DUE)), "already_claimed")
    sql(f"UPDATE schedules SET due = {NEXT}")
    revoke = """WITH revoke AS (
        UPDATE schedules SET enabled = false
        WHERE tenant = 't' AND account = 'acct' AND task = 'checkin' RETURNING 1
    ) SELECT 'revoked' FROM revoke"""
    race(revoke, current.format(NEXT), "COMMIT", "revoked", "ineligible")
    expect(sql(current.format(NEXT)), "ineligible")
    sql("UPDATE schedules SET enabled = true")
    expect(sql(current.format(NEXT)), "admitted")
    expect(sql(current.format(NEXT)), "already_claimed")
    expect(sql("SELECT count(*) FROM claims"), "2")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path)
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
        with (work / "postgres.log").open("w+") as log, subprocess.Popen(
            [postgres, "-D", str(data), "-c", "listen_addresses=",
             "-c", f"unix_socket_directories={sock}", "-c", "unix_socket_permissions=0700",
             "-c", "port=5432", "-c", "statement_timeout=16000",
             "-c", "idle_in_transaction_session_timeout=20000"],
            env=env, stdout=log, stderr=log,
        ) as server:
            try:
                def ready():
                    return server.poll() is None and subprocess.run(
                        [*client, "-c", "SELECT 1"], env=env, timeout=2,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    ).returncode == 0

                wait_for(ready, "isolated PostgreSQL did not start")
                scenario(client, env)
            except Exception:
                log.seek(0)
                print(log.read()[-4000:], end="")
                raise
            finally:
                stop(server)
    print("postgres plugin slot fixture: contention, fencing, and no replay verified")


if __name__ == "__main__":
    main()
