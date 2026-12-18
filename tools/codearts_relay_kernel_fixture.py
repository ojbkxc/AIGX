"""Disposable hosted-test peer; never starts a worker or handles credentials."""
import argparse
import json
import os
import re
import socket

from check_codearts_relay_probe import FIXTURE, FRAME, PROBE, SOCKET, UCRED, unique_object

CLIENT, RELAY, WRONG, GROUP = 61010, 61011, 61012, 61013
MAX_REQUEST = 192


def credentials(stream):
    raw = stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, UCRED.size)
    return UCRED.unpack(raw)


def require_identity(uid):
    if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (uid, uid, GROUP, GROUP):
        raise RuntimeError("incorrect fixture identity")


def require_peer(stream, expected):
    pid, uid, gid = credentials(stream)
    if pid <= 0 or uid != expected or gid != GROUP:
        raise RuntimeError("incorrect kernel peer credentials")


def receive_probe(stream):
    data = bytearray()
    while len(data) <= FRAME.size + MAX_REQUEST:
        chunk = stream.recv(FRAME.size + MAX_REQUEST + 1 - len(data))
        if not chunk:
            break
        data.extend(chunk)
    if not FRAME.size < len(data) <= FRAME.size + MAX_REQUEST:
        raise RuntimeError("invalid probe length")
    if FRAME.unpack(data[:FRAME.size])[0] != len(data) - FRAME.size:
        raise RuntimeError("incorrect probe framing")
    request = json.loads(data[FRAME.size:], object_pairs_hook=unique_object)
    nonce = request.get("nonce") if isinstance(request, dict) else None
    if not isinstance(nonce, str) or not re.fullmatch("[a-f0-9]{32}", nonce):
        raise RuntimeError("incorrect nonce")
    canonical = f'{{"v":1,"probe":"{PROBE}","nonce":"{nonce}"}}'.encode()
    if data[FRAME.size:] != canonical:
        raise RuntimeError("wrong probe payload")
    return nonce


def listener(wrong):
    require_identity(WRONG if wrong else RELAY)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.settimeout(8)
        server.bind(SOCKET)
        os.chmod(SOCKET, 0o660)
        server.listen(1)
        print("fixture-bound", flush=True)
        if wrong:
            stream, _ = server.accept()
            with stream:
                require_peer(stream, CLIENT)
                stream.settimeout(3)
                if stream.recv(1) != b"":
                    raise RuntimeError("client sent bytes to the wrong relay UID")
            print("wrong-relay-no-request", flush=True)
            return

        stream, _ = server.accept()
        with stream:
            require_peer(stream, WRONG)
            # Close the unauthorized session without reading or replying.
        stream, _ = server.accept()
        with stream:
            require_peer(stream, CLIENT)
            stream.settimeout(3)
            nonce = receive_probe(stream)
            body = json.dumps({"v": 1, "probe": PROBE, "nonce": nonce, "fixture": FIXTURE,
                               "worker_started": False}, separators=(",", ":")).encode()
            stream.sendall(FRAME.pack(len(body)) + body)
            stream.shutdown(socket.SHUT_WR)
        print("correct-relay-one-inert-request", flush=True)


def unauthorized_client():
    require_identity(WRONG)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stream:
        stream.settimeout(3)
        stream.connect(SOCKET)
        require_peer(stream, RELAY)
        if stream.recv(1) != b"":
            raise RuntimeError("unauthorized client received data")
    print("unauthorized-client-closed-first", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=("wrong-listener", "right-listener", "wrong-client"))
    args = parser.parse_args()
    if args.case == "wrong-client":
        unauthorized_client()
    else:
        listener(args.case == "wrong-listener")


if __name__ == "__main__":
    main()
