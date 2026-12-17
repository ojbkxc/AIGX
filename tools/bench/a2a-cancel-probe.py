"""Probe HTTP cancellation on a disposable, loopback-only Agent2API instance."""
import argparse
import contextlib
import http.client
import http.cookiejar
import http.server
import json
import os
import pathlib
import secrets
import select
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
case_data = {}

class Mock(http.server.BaseHTTPRequestHandler):

    def log_message(self, *a):
        pass

    def do_POST(self):
        q = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        name = q['messages'][-1]['content']
        path = self.path
        assert path in ('/primary/v1/chat/completions', '/backup/v1/chat/completions'), path
        states = case_data.setdefault(name, [])
        state = {'route': path.split('/')[1], 'stream': q.get('stream'), 'seen': time.monotonic()}
        states.append(state)
        if state['route'] == 'primary':
            for _ in range(80):
                if select.select([self.connection], [], [], 0.02)[0]:
                    try:
                        data = self.connection.recv(1, socket.MSG_PEEK)
                    except (ConnectionResetError, OSError):
                        data = b''
                    if not data:
                        state['closed_ms'] = round(1000 * (time.monotonic() - state['seen']))
                        return
            state['rejected'] = True
            self.send_json(503, {'error': {'message': 'fixture overload', 'type': 'server_error', 'code': 'overloaded'}})
            return
        base = dict(id='fixture-id', object='chat.completion.chunk', created=int(time.time()), model='fixture-upstream')
        if q.get('stream'):
            rows = [dict(base, choices=[dict(index=0, delta=dict(role='assistant', content='fixture reply'), finish_reason=None)]), dict(base, choices=[dict(index=0, delta={}, finish_reason='stop')])]
            b = (''.join(('data: ' + json.dumps(x) + '\n\n' for x in rows)) + 'data: [DONE]\n\n').encode()
            self.emit(200, 'text/event-stream', b)
        else:
            self.send_json(200, dict(base, object='chat.completion', choices=[dict(index=0, message=dict(role='assistant', content='fixture reply'), finish_reason='stop')]))

    def emit(self, status, content_type, body):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except BrokenPipeError:
            pass

    def send_json(self, status, value):
        self.emit(status, 'application/json', json.dumps(value).encode())

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]

def wait_event(predicate, sec):
    absolute = time.monotonic() + sec
    while time.monotonic() < absolute:
        if predicate():
            return True
        time.sleep(0.025)
    return predicate()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=pathlib.Path, help='Path to a checksum-verified Agent2API server binary')
    binary = parser.parse_args().binary.resolve(strict=True)
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error('binary must be an executable file')
    with tempfile.TemporaryDirectory(prefix='a2a-cancel-probe-') as temp, contextlib.ExitStack() as stack:
        root = pathlib.Path(temp)
        m = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Mock)
        threading.Thread(target=m.serve_forever, daemon=True).start()
        stack.callback(m.server_close)
        mp = m.server_port
        ap = free_port()
        base = f'http://127.0.0.1:{ap}'
        raw = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        pw = 'Fixture-' + secrets.token_hex(12)
        key = 'sk-fixture-' + secrets.token_hex(12)
        e = {k: v for k, v in os.environ.items() if k in ('PATH', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH')}
        e.update({p: 'http://127.0.0.1:1' for p in ('http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY')})
        e.update(dict(no_proxy='127.0.0.1,localhost,::1', NO_PROXY='127.0.0.1,localhost,::1', AGENT2API_HOST='127.0.0.1', AGENT2API_PROXY_PORT=str(ap), AGENT2API_PROXY_HOME=str(root / ('data-' + secrets.token_hex(4))), AGENT2API_ADMIN_USER='fixtureadmin', AGENT2API_ADMIN_PASSWORD=pw, AGENT2API_CAPTCHA_ENABLED='0', AGENT2API_SELF_UPDATE='0', HOME=str(root)))
        f = stack.enter_context(open(root / 'agent2api.log', 'a'))
        a = subprocess.Popen([str(binary)], stdout=f, stderr=f, env=e)

        def stop():
            if a.poll() is None:
                a.terminate()
                try:
                    a.wait(3)
                except subprocess.TimeoutExpired:
                    a.kill()
                    a.wait()
        stack.callback(stop)

        def aa(path, method='GET', j=None):
            q = urllib.request.Request(base + path, json.dumps(j).encode() if j is not None else None, {'Content-Type': 'application/json'}, method=method)
            with raw.open(q, timeout=8) as r:
                return json.load(r)['data']
        for _ in range(100):
            try:
                aa('/api/panel/status')
                break
            except (OSError, urllib.error.URLError):
                time.sleep(0.05)
        aa('/api/panel/login', 'POST', dict(username='fixtureadmin', password=pw))
        aa('/api/config', 'POST', dict(apiKey=key))
        aa('/api/retry', 'PUT', dict(retryCount=0, retryCrossProviderCount=1, retryIntervalSeconds=1, noRetryStatusCodes=[503]))
        # Each case gets fresh upstream accounts, so cooldown from a control cannot change another case.
        for label in ('cancel-json', 'cancel-sse', 'control-json', 'control-sse'):
            providers = {}
            for route in ('primary', 'backup'):
                d = aa('/api/custom-providers', 'POST', dict(name='Fixture ' + label + ' ' + route, protocol='chat_completions', baseUrl=f'http://127.0.0.1:{mp}/{route}/v1', apiKey='fixture-' + route))
                p = d['provider']['id']
                k = d['account']['id']
                providers[route] = (p, k)
                aa('/api/custom-providers/models', 'POST', dict(providerId=p, models=[dict(id='fixture-upstream', name='fixture-upstream')], mappings=[]))
            group = dict(id=label, name=label, model=label, strategy='order', sticky='off', members=[dict(id=t, provider=p, model='fixture-upstream', included=True, accounts=[k]) for t, (p, k) in providers.items()])
            aa('/api/routing/groups', 'PUT', dict(id=label, group=group, revision=aa('/api/routing/groups')['newRevision']))

        def call(label):
            c = http.client.HTTPConnection('127.0.0.1', ap, timeout=8)
            c.request('POST', '/v1/chat/completions', json.dumps(dict(model=label, stream=label.endswith('sse'), messages=[dict(role='user', content=label)])), {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key})
            return c
        for case in ('cancel-json', 'cancel-sse', 'control-json', 'control-sse'):
            c = call(case)
            assert wait_event(lambda: case in case_data, 2), case + ' did not hit fixture'
            # Close the socket before the mock sends a normal reply, then observe late dispatches.
            if case.startswith('cancel'):
                time.sleep(0.55)
                if c.sock is not None:
                    try:
                        c.sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                c.close()
                time.sleep(2.2)
                status = 'cancelled by client'
            else:
                r = c.getresponse()
                txt = r.read().decode()
                status = r.status
                c.close()
                assert status == 200 and 'fixture reply' in txt, (case, status, txt[:200])
            result = [{k: v for k, v in item.items() if k != 'seen'} for item in case_data[case]]
            print(json.dumps(dict(case=case, status=status, upstream=result)), flush=True)
            if case.startswith('control'):
                assert [x['route'] for x in result] == ['primary', 'backup'], (case, result)
            else:
                assert len(result) == 1 and result[0]['route'] == 'primary' and (500 <= result[0].get('closed_ms', 0) < 1100), (case, result)
if __name__ == '__main__':
    main()
