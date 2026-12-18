#!/usr/bin/env python3
"""Check the existing inert CodeArts probe contract on a locally provisioned relay.

Linux only. Run as the dedicated, non-root client with the socket access group.
The peer must be a distinct, dedicated service UID that bound the listener itself.
This proves the kernel peer identity and one inert wire exchange only; it does not
verify the relay binary, listener policy, sandbox, plugin, or account login.
"""
import argparse
import json
import os
import secrets
import socket
import stat
import struct
import sys
import time

ROOT = "/"
RUN = "/run"
DIRECTORY = "/run/aigx-codearts-preview"
SOCKET = "/run/aigx-codearts-preview/relay.sock"
PROBE = "codearts.provider.info"
FIXTURE = "separate-uid-no-worker-v1"
MAX_REPLY = 1024
DEADLINE_SECONDS = 3.0
FRAME = struct.Struct("!I")
UCRED = struct.Struct("=iII")


class Refused(Exception):
    """The local path, peer, or wire exchange failed closed."""


def positive_id(value):
    try:
        result = int(value)
    except ValueError:
        result = 0
    if not 0 < result < (1 << 32) - 1:
        raise argparse.ArgumentTypeError("expected a non-root numeric Linux ID")
    return result


def snapshot(uid, gid):
    entries = []
    for index, path in enumerate((ROOT, RUN, DIRECTORY, SOCKET)):
        meta = os.lstat(path)
        mode = stat.S_IMODE(meta.st_mode)
        if index < 2:
            valid = stat.S_ISDIR(meta.st_mode) and meta.st_uid == 0 and not mode & 0o022
        elif index == 2:
            valid = (stat.S_ISDIR(meta.st_mode) and (meta.st_uid, meta.st_gid) == (uid, gid)
                     and mode in (0o750, 0o2750))
        else:
            valid = (stat.S_ISSOCK(meta.st_mode) and (meta.st_uid, meta.st_gid) == (uid, gid)
                     and mode == 0o660 and meta.st_nlink == 1)
        if not valid:
            raise Refused("unsafe endpoint")
        entries.append((meta.st_dev, meta.st_ino, meta.st_uid, meta.st_gid, meta.st_mode))
    return tuple(entries)


def remaining(connection, limit):
    seconds = limit - time.monotonic()
    if seconds <= 0:
        raise Refused("probe deadline")
    connection.settimeout(seconds)


def read_exact(connection, size, limit):
    chunks = bytearray()
    while len(chunks) < size:
        remaining(connection, limit)
        chunk = connection.recv(size - len(chunks))
        if not chunk:
            raise Refused("incomplete response")
        chunks.extend(chunk)
    return bytes(chunks)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Refused("duplicate response field")
        result[key] = value
    return result


def decode_reply(data, nonce):
    try:
        reply = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        raise Refused("invalid response") from None
    required = {"v", "probe", "nonce", "fixture", "worker_started"}
    if (not isinstance(reply, dict) or reply.keys() != required or type(reply["v"]) is not int
            or reply["v"] != 1 or reply["probe"] != PROBE or reply["nonce"] != nonce
            or reply["fixture"] != FIXTURE or reply["worker_started"] is not False):
        raise Refused("unexpected response")


def check(uid, gid):
    if sys.platform != "linux" or not hasattr(socket, "SO_PEERCRED"):
        raise Refused("Linux peer credentials are required")
    if os.getuid() != os.geteuid() or os.getuid() in (0, uid):
        raise Refused("require a distinct, unprivileged client UID")
    limit = time.monotonic() + DEADLINE_SECONDS
    before = snapshot(uid, gid)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        remaining(connection, limit)
        connection.connect(SOCKET)
        credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, UCRED.size)
        pid, peer_uid, _ = UCRED.unpack(credentials)
        # Filesystem access GID is not necessarily the service's effective GID.
        if pid <= 0 or peer_uid != uid or snapshot(uid, gid) != before:
            raise Refused("unexpected peer or endpoint")
        nonce = secrets.token_hex(16)
        body = json.dumps({"v": 1, "probe": PROBE, "nonce": nonce}, separators=(",", ":")).encode()
        remaining(connection, limit)
        connection.sendall(FRAME.pack(len(body)) + body)
        connection.shutdown(socket.SHUT_WR)
        (length,) = FRAME.unpack(read_exact(connection, FRAME.size, limit))
        if not 1 <= length <= MAX_REPLY:
            raise Refused("invalid response length")
        decode_reply(read_exact(connection, length, limit), nonce)
        remaining(connection, limit)
        if connection.recv(1) != b"" or snapshot(uid, gid) != before:
            raise Refused("trailing response or endpoint change")
        remaining(connection, limit)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--relay-uid", type=positive_id, required=True)
    parser.add_argument("--socket-gid", type=positive_id, required=True)
    args = parser.parse_args()
    try:
        check(args.relay_uid, args.socket_gid)
    except (OSError, Refused):
        print("CodeArts inert local relay probe refused or unavailable", file=sys.stderr)
        return 1
    print("codearts-local-inert-probe-protocol-match")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
