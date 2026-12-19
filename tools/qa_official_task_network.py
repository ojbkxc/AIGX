#!/usr/bin/env python3
"""Destination-restricted public transport for the disposable custody QA only."""
import ipaddress
import json
import os
from pathlib import Path
import pwd
import secrets
import select
import shutil
import socket
import subprocess
import sys

HOSTS = ("agent2api.dev", "cdn.agent2api.dev")
PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
MAX_PUBLIC_ADDRESSES = 16


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def vetted_pins(value):
    check(isinstance(value, dict) and set(value) == set(HOSTS), "expected only the official hosts")
    out = {}
    for host, entries in value.items():
        check(isinstance(entries, list) and 0 < len(entries) <= MAX_PUBLIC_ADDRESSES, "invalid DNS address count")
        ips = [ipaddress.IPv4Address(entry) for entry in entries]
        check(all(ip.is_global and not (ip.is_multicast or ip.is_reserved or ip.is_loopback)
                  for ip in ips), "non-public IPv4 result")
        out[host] = sorted({str(ip) for ip in ips})
    return out


def official_pins():
    # Only the outer orchestrator resolves; no DNS traffic leaves the namespace.
    return vetted_pins({host: sorted({node[4][0] for node in
                       socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)})
                       for host in HOSTS})


def network_rules(pins):
    allowed = ", ".join(sorted(set().union(*vetted_pins(pins).values())))
    return f"""table inet custody_qa {{
    counter allowed_https {{}}
    counter denied_egress {{}}
    chain output {{
        type filter hook output priority filter; policy drop;
        oifname "lo" accept
        oifname "tap0" ip daddr {{ {allowed} }} tcp dport 443 counter name allowed_https accept
        counter name denied_egress drop
    }}
    chain input {{
        type filter hook input priority filter; policy drop;
        iifname "lo" accept
        iifname "tap0" ct state established,related accept
    }}
}}"""


def cmd(*args, **kwargs):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=25,
                          env={"PATH": PATH}, **kwargs)


def require_child_namespace(pins):
    check({name for _, name in socket.if_nameindex()} == {"lo", "tap0"}, "expected restricted QA interfaces")
    status = Path("/proc/self/status").read_text().splitlines()
    effective = next(line.split()[1] for line in status if line.startswith("CapEff:"))
    check(os.getuid() != 0 and int(effective, 16) == 0, "online fixture must not alter network policy")
    check(official_pins() == vetted_pins(pins), "namespace resolver does not match fixed official pins")


def run_online(binary, home, payload):
    command = ["/usr/bin/sudo", "-n", "/usr/bin/python3", str(Path(__file__).resolve()),
               str(binary), str(home)]
    result = subprocess.run(command, text=True, input=json.dumps(payload), capture_output=True,
                            timeout=160, check=False, env={"PATH": PATH})
    if result.returncode:
        for line in result.stderr.splitlines():
            if line.startswith(("official-disabled-net: ", "official-disabled-qa: ")):
                print(line, file=sys.stderr)
        raise ValueError("destination-restricted online QA did not complete")
    return json.loads(result.stdout)


def privileged(binary, home, payload):
    uid = int(os.environ["SUDO_UID"])
    check(os.getuid() == os.geteuid() == 0 and uid > 0, "expected explicitly elevated disposable wrapper")
    runner = pwd.getpwuid(uid).pw_name
    check(home.resolve(strict=True) == home and home.name.startswith("aigx-official-disabled-")
          and home.stat().st_uid == uid and home.stat().st_mode & 0o077 == 0
          and secrets.compare_digest((home / "fixture-marker").read_text(), payload["nonce"]),
          "disposable online workspace not proven")
    pins = vetted_pins(payload["pins"])
    ns = "aigxqa-" + secrets.token_hex(10)
    etc = Path("/etc/netns") / ns
    ip, nft, slirp = "/usr/sbin/ip", "/usr/sbin/nft", "/usr/bin/slirp4netns"
    cmd(ip, "netns", "add", ns)
    transport = None
    try:
        etc.mkdir(mode=0o755, parents=True, exist_ok=False)
        (etc / "hosts").write_text("127.0.0.1 localhost\n" + "".join(
            f"{address} {host}\n" for host in HOSTS for address in pins[host]
        ))
        (etc / "nsswitch.conf").write_text("hosts: files\npasswd: files\ngroup: files\n")
        for name in ("hosts", "nsswitch.conf"):
            (etc / name).chmod(0o644)
        # No default-allow interval: install inside the empty namespace before
        # even creating its slirp interface. No host firewall/routes changed.
        cmd(ip, "netns", "exec", ns, nft, "-f", "-", input=network_rules(pins))
        policy = cmd(ip, "netns", "exec", ns, nft, "list", "table", "inet", "custody_qa").stdout
        check(policy.count("policy drop;") == 2 and "tcp dport 443" in policy, "kernel egress policy not proven")
        read_fd, write_fd = os.pipe()
        try:
            transport = subprocess.Popen(
                [slirp, "--configure", "--disable-host-loopback", "--disable-dns", "--enable-sandbox",
                 "--enable-seccomp", "--ready-fd", str(write_fd), "--netns-type=path",
                 f"/run/netns/{ns}", "tap0"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(write_fd,), env={"PATH": PATH},
            )
            os.close(write_fd)
            write_fd = None
            check(select.select([read_fd], [], [], 12)[0] and os.read(read_fd, 1) == b"1"
                  and transport.poll() is None, "no prepared restricted TAP transport")
        finally:
            os.close(read_fd)
            if write_fd is not None:
                os.close(write_fd)
        child = [ip, "netns", "exec", ns, "/usr/bin/unshare", "--pid", "--fork", "--kill-child", "--mount-proc",
                 "/usr/sbin/runuser", "-u", runner, "--", "/usr/bin/env", "-i", f"PATH={PATH}",
                 "/usr/bin/python3", str(Path(__file__).with_name("qa_official_task_disabled_install.py")),
                 "prepare-child", str(binary), str(home)]
        result = subprocess.run(child, text=True, input=json.dumps(payload), capture_output=True,
                                timeout=130, check=False, env={"PATH": PATH})
        if result.returncode:
            for line in result.stderr.splitlines():
                if line.startswith("official-disabled-qa: "):
                    print(line, file=sys.stderr)
            raise ValueError("restricted phase failed")
        return json.loads(result.stdout)
    finally:
        if transport is not None:
            transport.terminate()
            try:
                transport.wait(timeout=5)
            except subprocess.TimeoutExpired:
                transport.kill()
                transport.wait(timeout=5)
        # Namespace/PID isolation is disposable; do not leave host policy or
        # a resolver overlay behind after either result.
        try:
            cmd(ip, "netns", "del", ns)
        finally:
            if etc.is_dir():
                shutil.rmtree(etc)


if __name__ == "__main__":
    try:
        check(len(sys.argv) == 3, "expected fixed binary/workspace arguments")
        bundle = privileged(Path(sys.argv[1]), Path(sys.argv[2]), json.loads(sys.stdin.buffer.read(8193)))
        print(json.dumps(bundle))
    except Exception:
        # Raw subprocess output, exception details and fixture credentials stay private.
        print("official-disabled-net: restricted network setup or closure failed", file=sys.stderr)
        sys.exit(1)
