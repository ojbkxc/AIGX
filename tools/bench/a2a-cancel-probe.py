"""Probe HTTP cancellation on a disposable, loopback-only Agent2API instance."""
import argparse
import contextlib
import http.client
import http.cookiejar
import http.server
import json
import os
import pathlib
import re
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
        if name == 'committed-sse' and state['route'] == 'primary':
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            base = dict(id='fixture-id', object='chat.completion.chunk',
                        created=int(time.time()), model='fixture-upstream')
            first = dict(base, choices=[dict(index=0, delta={'content': 'fixture reply'}, finish_reason=None)])
            self.wfile.write(('data: ' + json.dumps(first) + '\n\n').encode())
            self.wfile.flush()
            time.sleep(1.3)
            last = dict(base, choices=[dict(index=0, delta={}, finish_reason='stop')])
            usage = dict(base, choices=[], usage=dict(prompt_tokens=10, completion_tokens=20, total_tokens=30))
            try:
                self.wfile.write(('data: ' + json.dumps(last) + '\n\ndata: ' + json.dumps(usage) + '\n\ndata: [DONE]\n\n').encode())
                state['completed'] = True
            except (BrokenPipeError, ConnectionResetError):
                state['completed'] = False
            return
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
            rows.append(dict(base, choices=[], usage=dict(prompt_tokens=10, completion_tokens=20, total_tokens=30)))
            b = (''.join(('data: ' + json.dumps(x) + '\n\n' for x in rows)) + 'data: [DONE]\n\n').encode()
            self.emit(200, 'text/event-stream', b)
        else:
            self.send_json(200, dict(base, object='chat.completion', choices=[dict(index=0, message=dict(role='assistant', content='fixture reply'), finish_reason='stop')], usage=dict(prompt_tokens=10, completion_tokens=20, total_tokens=30)))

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

def run_aigx_chain(binary, root, upstream, upstream_key, base_env, stack):
    home = root / 'outer'
    config_dir = home / '.aigx'
    config_dir.mkdir(parents=True)
    port = free_port()
    data_dir = home / 'data'
    (config_dir / 'config.toml').write_text(
        f'[server]\nhost="127.0.0.1"\nport={port}\ndata_dir="{data_dir}"\n'
        '[usage]\nallow_internal_upstream=true\n[security]\ncaptcha_enabled=false\n'
    )
    local = f'http://127.0.0.1:{port}'
    raw = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(path, method='GET', body=None, token=None):
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        req = urllib.request.Request(
            local + path, json.dumps(body).encode() if body is not None else None,
            headers, method=method,
        )
        with raw.open(req, timeout=10) as res:
            j = json.load(res)
            assert j.get('success', True), (method, path)
            return j.get('data', j)

    def launch(windows):
        log_file = home / ('boot-window.log' if windows else 'boot.log')
        log = stack.enter_context(open(log_file, 'w'))
        env = dict(
            base_env, HOME=str(home), AIGX_SERVER__PORT=str(port),
            AIGX_SERVER__HOST='127.0.0.1', AIGX_SERVER__DATA_DIR=str(data_dir),
            AIGX_MANAGED_GATEWAY_WINDOW_MS=json.dumps(windows),
        )
        proc = subprocess.Popen([str(binary)], stdout=log, stderr=log, env=env)
        stack.callback(stop_process, proc)
        for _ in range(300):
            try:
                api('/api/monitor/healthz')
                return proc, log_file
            except (OSError, urllib.error.URLError):
                if proc.poll() is not None:
                    raise RuntimeError('AIGX quit before it became healthy')
                time.sleep(0.05)
        raise RuntimeError('AIGX startup timed out')

    def login(password):
        return api('/api/auth/login', 'POST', {
            'email': 'admin@gmail.com', 'password': password,
        })['token']

    proc, log = launch({})
    first_password = re.search(r'Aigx-[A-Za-z0-9_-]{24}', log.read_text())
    assert first_password, 'missing disposable AIGX initial password'
    password = 'Fixture-' + secrets.token_hex(12)
    api('/api/auth/change-password', 'POST', {
        'old_password': first_password.group(), 'new_password': password,
    }, login(first_password.group()))
    admin = login(password)
    cases = ('cancel-json', 'cancel-sse', 'control-json', 'control-sse', 'committed-sse')
    credentials = {}
    windows = {}
    for label in cases:
        api('/api/pricing', 'POST', {
            'model_name': label, 'input_price': 5000,
            'output_price': 10000, 'price_type': 'token',
        }, admin)
        channel = api('/api/channels', 'POST', {
            'name': label, 'channel_type': 'openai_compatible',
            'base_url': upstream + '/v1', 'api_key': upstream_key, 'models': [label],
            'status': 'enabled', 'priority': 200, 'weight': 100,
            'failure_policy': 'upstream_managed',
        }, admin)
        assert channel['failure_policy'] == 'upstream_managed'
        key = api('/api/tokens', 'POST', {'name': label, 'allowed_models': [label]}, admin)
        credentials[label] = key
        if label.startswith('cancel') or label == 'committed-sse':
            windows[channel['id']] = {'stream': 650, 'nonstream': 650}

    # Load exact database-backed channel IDs into the process-local configuration.
    stop_process(proc)
    launch(windows)
    admin = login(password)
    for label in cases:
        key = credentials[label]
        start = time.monotonic()
        with contextlib.closing(http.client.HTTPConnection('127.0.0.1', port, timeout=10)) as c:
            c.request('POST', '/v1/chat/completions', json.dumps({
                'model': label, 'stream': label.endswith('sse'),
                'messages': [{'role': 'user', 'content': label}],
            }), {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key['plain_key']})
            response = c.getresponse()
            body = response.read().decode()
            status = response.status
        elapsed = round(1000 * (time.monotonic() - start))
        capped = label.startswith('cancel')
        if capped:
            assert 500 <= elapsed < 1450, (label, elapsed)
            assert status in (502, 503, 504) and 'fixture reply' not in body, (label, status)
            assert 'data: [DONE]' not in body, label
            # Outlive the point at which an uncancelled primary would send 503.
            time.sleep(2.2)
        else:
            assert status == 200 and body.count('fixture reply') == 1, (label, status)
            if label.endswith('sse'):
                assert body.count('data: [DONE]') == 1, label
        attempts = [{k: v for k, v in data.items() if k != 'seen'}
                    for data in case_data.get(label, [])]
        if capped:
            assert len(attempts) == 1 and attempts[0]['route'] == 'primary', (label, attempts)
            assert 0 <= attempts[0].get('closed_ms', -1) < 1200, (label, attempts)
        elif label == 'committed-sse':
            assert elapsed >= 1200 and attempts and len(attempts) == 1, (label, elapsed, attempts)
            assert attempts[0]['route'] == 'primary' and attempts[0].get('completed'), (label, attempts)
        else:
            assert [entry['route'] for entry in attempts] == ['primary', 'backup'], (label, attempts)

        rows = []
        quota = None
        for _ in range(30):
            rows = [row for row in api('/api/logs/requests?model=' + label + '&size=10', token=admin)
                    if row['key_id'] == key['id']]
            quota = next((row['used_quota'] for row in api('/api/tokens?all=1', token=admin)
                          if row['id'] == key['id']), None)
            if len(rows) == 1 and rows[0]['cost'] == quota:
                break
            time.sleep(0.2)
        assert len(rows) == 1 and rows[0]['cost'] == quota, (label, len(rows), quota)
        if capped:
            assert rows[0]['status_code'] != 200 and quota == 0, (label, quota)
        else:
            assert rows[0]['status_code'] == 200 and quota > 0, (label, quota)
        print(json.dumps(dict(case=label, status=status, elapsed_ms=elapsed, upstream=attempts,
                              charged_fixture_units=quota)), flush=True)


def stop_process(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', type=pathlib.Path, help='Path to a checksum-verified Agent2API server binary')
    parser.add_argument('--aigx-bin', type=pathlib.Path, help='Also put this AIGX build in front of Agent2API')
    args = parser.parse_args()
    binary = args.binary.resolve(strict=True)
    outer = args.aigx_bin.resolve(strict=True) if args.aigx_bin else None
    for candidate in (binary, outer):
        if candidate is not None and (not candidate.is_file() or not os.access(candidate, os.X_OK)):
            parser.error('each binary must be an executable file')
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

        stack.callback(stop_process, a)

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
        labels = ('cancel-json', 'cancel-sse', 'control-json', 'control-sse')
        if outer:
            labels += ('committed-sse',)
        for label in labels:
            providers = {}
            for route in ('primary', 'backup'):
                d = aa('/api/custom-providers', 'POST', dict(name='Fixture ' + label + ' ' + route, protocol='chat_completions', baseUrl=f'http://127.0.0.1:{mp}/{route}/v1', apiKey='fixture-' + route))
                p = d['provider']['id']
                k = d['account']['id']
                providers[route] = (p, k)
                aa('/api/custom-providers/models', 'POST', dict(providerId=p, models=[dict(id='fixture-upstream', name='fixture-upstream')], mappings=[]))
            group = dict(id=label, name=label, model=label, strategy='order', sticky='off', members=[dict(id=t, provider=p, model='fixture-upstream', included=True, accounts=[k]) for t, (p, k) in providers.items()])
            aa('/api/routing/groups', 'PUT', dict(id=label, group=group, revision=aa('/api/routing/groups')['newRevision']))

        if outer:
            run_aigx_chain(outer, root, base, key, e, stack)
            return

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
