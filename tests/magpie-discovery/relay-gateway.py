"""Relay one fixed framed request to the already inspected, offline Bun container."""

import json
import os
import re
import selectors
import stat
import subprocess
import sys
import time
from pathlib import Path

LIMIT = 196  # four-byte big-endian prefix and at most 192 payload bytes


def read_frame(frame):
    assert 4 < len(frame) <= LIMIT
    assert int.from_bytes(frame[:4], "big") == len(frame) - 4
    return frame[4:]


def wait_request(path):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            time.sleep(0.02)
            continue
        with os.fdopen(fd, "rb") as request:
            assert stat.S_ISREG(os.fstat(request.fileno()).st_mode)
            frame = request.read(LIMIT + 1)
        assert re.fullmatch(rb'\{"v":1,"nonce":"[a-f0-9]{16}","input":"ping"\}', read_frame(frame))
        return frame
    raise TimeoutError("gateway did not publish a test request")


def call_bun(container, request):
    assert re.fullmatch(r"[0-9a-f]{64}", container)
    deadline = time.monotonic() + 14
    child = subprocess.Popen(
        ["docker", "start", "--attach", "--interactive", container],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    try:
        child.stdin.write(request)
        child.stdin.close()
        reply = bytearray()
        with selectors.DefaultSelector() as ready:
            ready.register(child.stdout, selectors.EVENT_READ)
            while True:
                left = deadline - time.monotonic()
                if left <= 0 or not ready.select(left):
                    raise TimeoutError("pinned Magpie stdout deadline")
                chunk = os.read(child.stdout.fileno(), LIMIT + 1 - len(reply))
                if not chunk:
                    break
                reply.extend(chunk)
                assert len(reply) <= LIMIT, "unexpected extra response data"
        assert child.wait(timeout=max(0.1, deadline - time.monotonic())) == 0
        exited = subprocess.check_output(
            ["docker", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", container],
            timeout=2,
        )
        assert exited.strip() == b"exited 0"
        read_frame(reply)
        return reply
    finally:
        if child.poll() is None:
            child.kill()  # The caller also force-removes/reaps both fixture containers.
            child.wait(timeout=2)
        child.stdout.close()


def main():
    directory, container = Path(sys.argv[1]), sys.argv[2]
    assert 3 <= len(sys.argv) <= 4
    mode = sys.argv[3] if len(sys.argv) == 4 else 'positive'
    assert mode in ('positive', 'truncated')
    assert directory.is_dir() and not directory.is_symlink()
    reply = call_bun(container, wait_request(directory / "request.bin"))
    assert json.loads(read_frame(reply))["mock_fetches"] == 1
    if mode == 'truncated':
        # Inject damage only after the original offline hook finished successfully.
        reply = reply[:-1]
    pending = directory / "reply.pending"
    with pending.open("xb") as f:
        f.write(reply)
    pending.chmod(0o644)
    # Atomic no-clobber publication, after EOF and successful container exit.
    os.link(pending, directory / "reply.bin", follow_symlinks=False)
    pending.unlink()


if __name__ == "__main__":
    main()
