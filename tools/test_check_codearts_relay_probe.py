import json
import socket
import stat
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import check_codearts_relay_probe as probe

UID, CLIENT_UID, GID = 1001, 1002, 1003
NONCE = "a" * 32
REPLY = {
    "v": 1, "probe": probe.PROBE, "nonce": NONCE, "fixture": probe.FIXTURE,
    "worker_started": False,
}


def encoded(value):
    return json.dumps(value, separators=(",", ":")).encode()


def frame(value):
    body = encoded(value)
    return probe.FRAME.pack(len(body)) + body


class MockSocket:
    def __init__(self, response, uid=UID, pid=37):
        self.response = response
        self.credentials = probe.UCRED.pack(pid, uid, GID)
        self.sent = b""
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def settimeout(self, _seconds):
        pass

    def connect(self, path):
        self.calls.append(("connect", path))

    def getsockopt(self, *args):
        self.calls.append(("credentials", args))
        return self.credentials

    def sendall(self, data):
        self.calls.append(("send", len(data)))
        self.sent += data

    def shutdown(self, which):
        self.calls.append(("shutdown", which))

    def recv(self, maximum):
        # Force fragmentation independent of how read_exact chunks its reads.
        length = min(maximum, 3)
        data, self.response = self.response[:length], self.response[length:]
        return data


class ProbeTests(unittest.TestCase):
    def check(self, mock, snapshots=(((1, 2),),) * 3, client=CLIENT_UID):
        with (patch.object(probe.sys, "platform", "linux"),
              patch.object(probe.os, "getuid", return_value=client),
              patch.object(probe.os, "geteuid", return_value=client),
              patch.object(probe.socket, "socket", return_value=mock),
              patch.object(probe, "snapshot", side_effect=snapshots),
              patch.object(probe.secrets, "token_hex", return_value=NONCE)):
            probe.check(UID, GID)

    def test_one_fixed_frame_then_half_close_and_exact_reply(self):
        mock = MockSocket(frame(REPLY))
        self.check(mock)
        self.assertEqual(mock.sent, frame({"v": 1, "probe": probe.PROBE, "nonce": NONCE}))
        self.assertEqual([call[0] for call in mock.calls], ["connect", "credentials", "send", "shutdown"])
        self.assertEqual(mock.calls[-1][1], socket.SHUT_WR)

    def test_peer_and_changed_endpoint_are_refused_before_sending(self):
        for mock, snapshots, client in (
            (MockSocket(frame(REPLY), uid=UID + 1), (1, 1, 1), CLIENT_UID),
            (MockSocket(frame(REPLY), pid=0), (1, 1, 1), CLIENT_UID),
            (MockSocket(frame(REPLY)), (1, 2, 2), CLIENT_UID),
            (MockSocket(frame(REPLY)), (1, 1, 1), UID),
        ):
            with self.assertRaises(probe.Refused):
                self.check(mock, snapshots, client)
            self.assertEqual(mock.sent, b"")

    def test_malformed_frames_and_inexact_types_are_refused(self):
        for payload in (
            frame(dict(REPLY, v=True)), frame(dict(REPLY, worker_started=0)),
            frame(dict(REPLY, worker_started=True)), frame(dict(REPLY, nonce="b" * 32)),
            frame(dict(REPLY, extra=0)), frame(REPLY) + b"x", frame(REPLY)[:-1],
            probe.FRAME.pack(probe.MAX_REPLY + 1),
            probe.FRAME.pack(len(encoded(REPLY)) + 6) + encoded(REPLY)[:-1] + b',"v":1}',
        ):
            with self.subTest(payload=payload), self.assertRaises(probe.Refused):
                self.check(MockSocket(payload))

    def test_same_absolute_deadline_applies_before_connect_and_during_reads(self):
        with patch.object(probe.time, "monotonic", side_effect=[0, 4]):
            with self.assertRaisesRegex(probe.Refused, "deadline"):
                self.check(MockSocket(frame(REPLY)))
        with patch.object(probe.time, "monotonic", side_effect=[0, 0, 0, 0, 4]):
            with self.assertRaisesRegex(probe.Refused, "deadline"):
                self.check(MockSocket(frame(REPLY)))

    def test_endpoint_snapshot_requires_exact_owner_modes_and_types(self):
        def meta(mode, uid=0, gid=0, links=1):
            return SimpleNamespace(st_mode=mode, st_uid=uid, st_gid=gid,
                                   st_nlink=links, st_dev=1, st_ino=2)
        expected = [meta(stat.S_IFDIR | 0o755), meta(stat.S_IFDIR | 0o755),
                    meta(stat.S_IFDIR | 0o750, UID, GID),
                    meta(stat.S_IFSOCK | 0o660, UID, GID)]
        with patch.object(probe.os, "lstat", side_effect=expected):
            self.assertEqual(len(probe.snapshot(UID, GID)), 4)
        for index, invalid in (
            (0, meta(stat.S_IFDIR | 0o775)), (1, meta(stat.S_IFLNK | 0o777)),
            (2, meta(stat.S_IFDIR | 0o770, UID, GID)),
            (3, meta(stat.S_IFSOCK | 0o666, UID, GID)),
            (3, meta(stat.S_IFSOCK | 0o660, UID, GID, links=2)),
            (3, meta(stat.S_IFLNK | 0o777, UID, GID)),
        ):
            changed = expected.copy()
            changed[index] = invalid
            with patch.object(probe.os, "lstat", side_effect=changed):
                with self.assertRaises(probe.Refused):
                    probe.snapshot(UID, GID)


if __name__ == "__main__":
    unittest.main()
