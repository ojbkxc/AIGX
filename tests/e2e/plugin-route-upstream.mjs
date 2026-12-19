#!/usr/bin/env node
// Isolated loopback plugin route upstream for the browser E2E runner.
//
// Protocol (NDJSON for streams, JSON for non-stream) is intentionally small and
// mirrors AIGX's injectable PluginTransport contract:
//   POST /validate  PluginValidationCall -> 200 {"ok":true}
//   POST /chat      PluginChatCall -> PluginChatResult or NDJSON PluginStreamEvent
// Test-only:
//   GET  /test/state  -> {calls:[...], validations:[...]}
//   POST /test/reset  -> {ok:true}
import http from 'node:http';

const calls = [];
const validations = [];
let sequence = 0;

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function userContent(call) {
  const messages = call?.request?.messages;
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content;
    if (typeof content === 'string') return content;
  }
  return '';
}

const USAGE = { prompt_tokens: 5, completion_tokens: 7 };

const server = http.createServer((req, res) => {
  if (req.url === '/test/state' && req.method === 'GET') {
    return sendJson(res, 200, { calls, validations });
  }
  if (req.url === '/test/reset' && req.method === 'POST') {
    calls.length = 0;
    validations.length = 0;
    return sendJson(res, 200, { ok: true });
  }
  if (req.method !== 'POST' || (req.url !== '/validate' && req.url !== '/chat')) {
    return sendJson(res, 404, { error: { message: 'not found', retryable: false } });
  }
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return sendJson(res, 400, { error: { message: 'invalid json', retryable: false } });
    }
    if (req.url === '/validate') {
      if (!body.account_id || !body.plugin_id || !body.plugin_version || !body.target ||
          !Array.isArray(body.model_ids) || body.model_ids.length === 0) {
        return sendJson(res, 400, { error: { message: 'invalid validation binding', retryable: false } });
      }
      validations.push(body);
      return sendJson(res, 200, { ok: true });
    }
    const call = body;
    if (!call.binding || !call.binding.account_id || !call.binding.model_id ||
        !call.binding.plugin_id || !call.binding.plugin_version ||
        !Number.isSafeInteger(call.binding.route_version) || !call.request) {
      return sendJson(res, 400, { error: { message: 'invalid chat binding', retryable: false } });
    }
    const content = userContent(call);
    const recorded = {
      binding: call.binding,
      stream: !!call.stream,
      content,
      request_model: call.request.model,
      request_id: call.request_id,
    };
    calls.push(recorded);
    sequence += 1;

    if (content.includes('always-fail') ||
        (content.includes('retry-primary-fail') && call.binding.role === 'primary')) {
      return sendJson(res, 503, {
        error: { message: 'isolated plugin upstream busy', code: 'busy', retryable: true },
      });
    }
    if (!call.stream) {
      return sendJson(res, 200, {
        id: `plugin-resp-${sequence}`,
        model: call.binding.public_model,
        content: `plugin reply ${call.binding.account_id}`,
        finish_reason: 'stop',
        usage: USAGE,
      });
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const write = (event) => res.write(`${JSON.stringify(event)}\n`);
    write({ type: 'head', id: `plugin-stream-${sequence}`, model: call.binding.public_model });
    if (content.includes('heartbeat')) write({ type: 'heartbeat' });
    if (content.includes('error-after-content')) {
      write({ type: 'delta', content: 'partial plugin output' });
      write({ type: 'heartbeat' });
      write({ type: 'error', code: 'stream_failed', message: 'isolated stream interrupted', status: 502 });
      return res.end();
    }
    if (content.includes('truncated-stream')) {
      // No finish/terminated marker: the bridge must report a truncation
      // instead of treating the partial stream as a successful completion.
      write({ type: 'delta', content: 'partial truncated output' });
      return res.end();
    }
    write({ type: 'delta', content: `plugin stream reply ${call.binding.account_id}` });
    write({ type: 'finish', finish_reason: 'stop' });
    write({ type: 'usage', usage: USAGE });
    write({ type: 'terminated' });
    res.end();
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});
