"""Offline Linux acceptance only; no plugin execution or service."""
import array
import fcntl
import hashlib
import os
import socket
import stat
import struct
import sys

INERT = b'\0asm\x01\0\0\0'
PIN = hashlib.sha256(INERT).digest()
FRAME = b'\x01' + PIN
UCRED = struct.Struct('=iII')
INT = array.array('i').itemsize
REQUIRED = 0x0f
ADD_SEALS = getattr(fcntl, "F_ADD_SEALS", 1033)
GET_SEALS = getattr(fcntl, "F_GET_SEALS", 1034)
SENDER, RECEIVER, WRONG, GROUP = 61020, 61021, 61022, 61023
PATH = '/run/aigx-module-fixture/channel.sock'
REASONS = {
    'extra': 'wrong packet / descriptor count',
    'ancillary-truncation': 'truncated ancillary data',
    'packet-truncation': 'truncated packet',
    'writable': 'unsafe module descriptor',
    'unsealed': 'unsafe module descriptor',
    'wrong-digest': 'wrong pinned module bytes',
    'wrong-sender': 'unauthorized fixture peer',
}
CASES = ('valid', 'wrong-listener', *REASONS)


def require_peer(stream, expected):
    pid, uid, gid = UCRED.unpack(stream.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, UCRED.size))
    if pid <= 0 or (uid, gid) != (expected, GROUP):
        raise RuntimeError('unauthorized fixture peer')


def receive(stream):
    require_peer(stream, SENDER)
    packet, messages, flags, _ = stream.recvmsg(len(FRAME), socket.CMSG_SPACE(INT * 4), socket.MSG_CMSG_CLOEXEC)
    descriptors = []
    shape = True
    try:
        for level, kind, data in messages:
            if (level, kind) != (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                shape = False
                continue
            values = array.array('i')
            usable = len(data) - len(data) % INT
            values.frombytes(data[:usable])
            descriptors.extend(values)
            shape &= bool(usable and usable == len(data))
        if flags & socket.MSG_CTRUNC:
            raise RuntimeError('truncated ancillary data')
        if flags & socket.MSG_TRUNC:
            raise RuntimeError('truncated packet')
        if not shape or len(messages) != 1 or len(descriptors) != 1 or packet != FRAME:
            raise RuntimeError('wrong packet / descriptor count')
        fd = descriptors[0]
        details = os.fstat(fd)
        if (not stat.S_ISREG(details.st_mode) or not 8 <= details.st_size <= 16 * 1024 * 1024
                or fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY
                or not fcntl.fcntl(fd, fcntl.F_GETFD) & fcntl.FD_CLOEXEC
                or fcntl.fcntl(fd, GET_SEALS) & REQUIRED != REQUIRED):
            raise RuntimeError('unsafe module descriptor')
        digest = hashlib.sha256()
        offset = 0
        while offset < details.st_size:
            chunk = os.pread(fd, min(65536, details.st_size - offset), offset)
            if not chunk:
                raise RuntimeError('short descriptor')
            offset += len(chunk)
            digest.update(chunk)
        if digest.digest() != PIN or os.pread(fd, 1, offset):
            raise RuntimeError('wrong pinned module bytes')
        if stream.recv(1) != b'':
            raise RuntimeError('extra packet')
    finally:
        for fd in descriptors:
            os.close(fd)


def send_fixture(stream, case):
    require_peer(stream, RECEIVER)
    rw = os.memfd_create('aigx-inert-fixture', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    ro = None
    try:
        os.write(rw, INERT if case != 'wrong-digest' else INERT + b'x')
        if case != 'unsealed':
            fcntl.fcntl(rw, ADD_SEALS, REQUIRED)
        if case != 'writable':
            ro = os.open(f'/proc/self/fd/{rw}', os.O_RDONLY | os.O_CLOEXEC)
        count = {'extra': 2, 'ancillary-truncation': 8}.get(case, 1)
        fd = rw if ro is None else ro
        value = FRAME + (b'x' if case == 'packet-truncation' else b'')
        sent = stream.sendmsg([value], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [fd] * count))])
        if sent != len(value):
            raise RuntimeError('short send')
        stream.shutdown(socket.SHUT_WR)
    finally:
        if ro is not None:
            os.close(ro)
        os.close(rw)


def identity(uid):
    if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (uid, uid, GROUP, GROUP):
        raise RuntimeError('incorrect fixture identity')


def refused(action, expected):
    try:
        action()
    except RuntimeError as error:
        if str(error) == expected:
            return
        raise
    raise AssertionError('unexpected success')


def server(case):
    identity(WRONG if case == 'wrong-listener' else RECEIVER)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        listener.settimeout(8)
        listener.bind(PATH)
        os.chmod(PATH, 0o660)
        listener.listen(1)
        print('fixture-bound', flush=True)
        stream, _ = listener.accept()
        with stream:
            stream.settimeout(4)
            before = len(os.listdir('/proc/self/fd'))
            if case == 'wrong-listener':
                require_peer(stream, SENDER)
                data, control, flags, _ = stream.recvmsg(1, 0, socket.MSG_CMSG_CLOEXEC)
                if data or control or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
                    raise AssertionError('wrong listener received bytes or ancillary data')
            elif case == 'valid':
                receive(stream)
            else:
                refused(lambda: receive(stream), REASONS[case])
            if len(os.listdir('/proc/self/fd')) != before:
                raise AssertionError('receiver leaked a descriptor')
    print('server-ok:' + case, flush=True)


def client(case):
    identity(WRONG if case == 'wrong-sender' else SENDER)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as stream:
        stream.settimeout(4)
        stream.connect(PATH)
        if case == 'wrong-listener':
            refused(lambda: send_fixture(stream, case), 'unauthorized fixture peer')
        elif case == 'wrong-sender':
            require_peer(stream, RECEIVER)
            stream.shutdown(socket.SHUT_WR)
            if stream.recv(1) != b'':
                raise AssertionError('unauthorized sender received data')
        else:
            send_fixture(stream, case)
    print('client-ok:' + case, flush=True)


if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in ('server', 'client') or sys.argv[2] not in CASES:
        raise SystemExit('fixture arguments refused')
    (server if sys.argv[1] == 'server' else client)(sys.argv[2])
