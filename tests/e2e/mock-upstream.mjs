// 浏览器 E2E 用的 loopback mock 上游（openai_compatible 协议）。
//
// 对齐 499_disconnect_billing.rs 内嵌 mock 的行为口径：
// - /v1/chat/completions 同时支持流式（SSE chunk + usage + [DONE]）与非流式 JSON
// - 每条响应带 usage，供网关计费链路真实执行
// 模型名固定 deepseek-chat —— run-e2e.mjs 的模型搜索断言搜 'deepseek' 片段。
//
// 协议：stdout 打印一行 JSON {"port": N} 供父进程（run-browser-e2e.mjs）取端口。
import http from 'node:http';

const CONTENT = '你好，我是 AIGX 测试回复。';
const USAGE = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };

let supportCalls = 0;
let pluginDraftRouteCalls = 0;
let modelTest429Calls = 0;
let aliasRevokedTargetCalls = 0;
let releaseAliasThrottle = null;
const requestOnlyCalls = new Map();
const rejectedFixtures = new Map();
const protectedRetryCalls = new Map();
// P15 usage-pack acceptance fixtures: hold a chat response until explicitly
// released, or fail upstream once, without touching any other model.
const usagePackFixtureCounts = { hold: 0, fail: 0 };
const usagePackHolds = [];
function usagePackCompletion(res, model) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl-mock', object: 'chat.completion', created: 1700000000, model,
    choices: [{ index: 0, message: { role: 'assistant', content: CONTENT }, finish_reason: 'stop' }],
    usage: USAGE,
  }));
}
function releaseUsagePackHolds() {
  let released = 0;
  while (usagePackHolds.length) {
    const pending = usagePackHolds.shift();
    if (!pending.res.writableEnded) {
      usagePackCompletion(pending.res, pending.model);
      released++;
    }
  }
  return released;
}
const server = http.createServer((req, res) => {
  if (req.url === '/test/usage-pack-fixture-counts') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...usagePackFixtureCounts, pending: usagePackHolds.length }));
  }
  if (req.url === '/test/release-usage-pack-holds' && req.method === 'POST') {
    const released = releaseUsagePackHolds();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ released, pending: usagePackHolds.length }));
  }
  if (req.url === '/test/plugin-draft-route-count') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: pluginDraftRouteCalls }));
  }
  if (req.url === '/test/ai-support-count') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: supportCalls }));
  }
  if (req.url === '/test/model-test-429-count') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: modelTest429Calls }));
  }
  if (req.url === '/test/release-alias-throttle' && req.method === 'POST' && releaseAliasThrottle) {
    releaseAliasThrottle();
    res.writeHead(204);
    return res.end();
  }
  if (req.url === '/test/alias-revoked-target-count') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: aliasRevokedTargetCalls }));
  }
  if (req.url === '/test/protected-retry-counts') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(Object.fromEntries(protectedRetryCalls)));
  }
  if (req.url === '/test/request-only-counts') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(Object.fromEntries(requestOnlyCalls)));
  }
  if (req.method === 'GET' && req.url === '/v1/models' &&
      req.headers.authorization === 'Bearer sk-model-scope-fixture') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      object: 'list',
      data: Array.from({ length: 53 }, (_, i) => ({ id: `e2e-scope-${i}`, object: 'model' })),
    }));
  }
  if (!req.url || !req.url.startsWith('/v1/')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not found' }));
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let model = 'deepseek-chat';
    let stream = false;
    let content = CONTENT;
    let holdAliasThrottle = false;
    let usagePackFixture = '';
    try {
      const j = JSON.parse(body || '{}');
      if (Array.isArray(j.messages)) {
        const texts = j.messages.map((message) => typeof message?.content === 'string' ? message.content : '').join('\n');
        if (texts.includes('fixture: usage-pack hold')) usagePackFixture = 'hold';
        else if (texts.includes('fixture: usage-pack fail')) usagePackFixture = 'fail';
      }
      if (req.url === '/v1/chat/completions' && Array.isArray(j.messages) &&
          j.messages.some((message) => message?.content === 'fixture: unpublished plugin route')) {
        pluginDraftRouteCalls++;
      }
      if (j.model) model = j.model;
      stream = !!j.stream;
      holdAliasThrottle = Array.isArray(j.messages) && j.messages.some(
        (message) => message?.content === 'alias-catalog replay: e2e-alias-pricing-sale / original tariff',
      );
      if (j.messages?.[0]?.content?.startsWith('AIGX_TICKET_GUIDANCE_V1')) {
        supportCalls++;
        const input = JSON.parse(j.messages[1].content);
        if (j.messages.length !== 2 || j.messages[1].role !== 'user' ||
            Object.keys(input).sort().join(',') !== 'customer_message,subject' ||
            j.tools?.length || j.tool_choice || stream || j.model !== 'deepseek-chat') {
          res.writeHead(422, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'invalid support contract' }));
        }
        if (input.customer_message.includes('额度页')) {
          content = JSON.stringify({ articles: ['wallet_location'] });
        } else if (input.customer_message.includes('桌面客户端')) {
          content = JSON.stringify({ articles: ['model_setup', 'api_docs'] });
        } else {
          content = JSON.stringify({ articles: ['grant_quota'], reply: 'credited' });
        }
      }
    } catch {
      // 保持默认
    }
    if (usagePackFixture === 'fail' && req.url === '/v1/chat/completions') {
      usagePackFixtureCounts.fail++;
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'fixture upstream failure', type: 'server_error' } }));
    }
    if (usagePackFixture === 'hold' && req.url === '/v1/chat/completions') {
      usagePackFixtureCounts.hold++;
      res.on('error', () => {});
      usagePackHolds.push({ res, model });
      return;
    }
    if (model === 'e2e-alias-revoked-target' && req.url === '/v1/chat/completions') aliasRevokedTargetCalls++;
    if (model === 'e2e-request-only-array') {
      const name = `${model}:${stream}`;
      const calls = (requestOnlyCalls.get(name) || 0) + 1;
      requestOnlyCalls.set(name, calls);
      if (calls === 1) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'invalid_api_key', message: 'fixture' } }));
      }
    }
    if (model === 'e2e-request-only-single' || model === 'e2e-request-only-multi') {
      const name = `${model}:${stream}`;
      const calls = (requestOnlyCalls.get(name) || 0) + 1;
      requestOnlyCalls.set(name, calls);
      if (calls === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        return res.end(JSON.stringify({ error: {
          message: 'Shared upstream throttle for this attempt.',
          code: 'routing_cooldown',
        } }));
      }
    }
    if (model.startsWith('e2e-stream-eof-') && req.url === '/v1/chat/completions') {
      const primary = req.headers.authorization === 'Bearer sk-fixture-eof-primary';
      const name = `${model}:${primary ? 'primary' : 'backup'}`;
      requestOnlyCalls.set(name, (requestOnlyCalls.get(name) ?? 0) + 1);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"unique EOF fixture reply"}}]}\n\n');
      if (model.endsWith('-finish')) {
        return res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}');
      }
      if (model.endsWith('-done')) return res.end('data: [DONE]\n\n');
      return res.end();
    }
    if (model.startsWith('e2e-backup-takeover-') && req.url === '/v1/chat/completions') {
      const primary = req.headers.authorization === 'Bearer sk-fixture-takeover-primary';
      const name = `${model}:${primary ? 'primary' : 'backup'}`;
      requestOnlyCalls.set(name, (requestOnlyCalls.get(name) ?? 0) + 1);
      if (primary && model.endsWith('-empty')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: [DONE]\n\n');
      }
      if (primary) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '3' });
        return res.end(JSON.stringify({ error: { message: 'fixture upstream overloaded', type: 'server_error' } }));
      }
    }
    if (model.startsWith('e2e-protected-retry-') && req.url === '/v1/chat/completions') {
      const primary = req.headers.authorization === 'Bearer sk-fixture-protected-primary';
      const route = primary ? 'primary' : 'backup';
      const name = `${model}:${route}`;
      const attempts = protectedRetryCalls.get(name) ?? [];
      attempts.push(Date.now());
      protectedRetryCalls.set(name, attempts);
      if (primary && (attempts.length === 1 || model.endsWith('-exhausted'))) {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' });
        return res.end(JSON.stringify({ error: { code: 'overloaded', message: 'internal-fixture-overload' } }));
      }
    }
    if (model.startsWith('e2e-recovery-')) {
      const calls = (requestOnlyCalls.get(model) || 0) + 1;
      requestOnlyCalls.set(model, calls);
      const auth = req.headers.authorization;
      const fail = (status, code) => {
        res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '37' });
        return res.end(JSON.stringify({ error: { code, message: 'fixture rejection' } }));
      };
      if (calls === 1) return fail(429, 'rate_limit_exceeded');
      if (calls === 2) {
        rejectedFixtures.set(model, auth);
        return fail(stream ? 400 : 401, 'invalid_api_key');
      }
      if (!auth || auth === rejectedFixtures.get(model)) return fail(403, 'reused_credential');
      if (req.url.endsWith('/responses')) {
        const response = {
          id: 'resp_mock', object: 'response', model, status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: CONTENT }] }],
          usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
        };
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(response));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [{ type: 'response.output_text.delta', delta: CONTENT },
          { type: 'response.completed', response }]) {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        return res.end();
      }
    }
    if (model === 'e2e-routing-cooldown' || model === 'e2e-rate-limit') {
      modelTest429Calls++;
      const cooldown = model === 'e2e-routing-cooldown';
      const reject = () => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        res.end(JSON.stringify({ error: {
          message: cooldown ? 'Routing is cooling down.' : 'Too Many Requests',
          code: cooldown ? 'routing_cooldown' : 'rate_limit_exceeded',
        } }));
      };
      if (holdAliasThrottle) {
        const deadline = setTimeout(() => {
          releaseAliasThrottle = null;
          reject();
        }, 10_000);
        releaseAliasThrottle = () => {
          releaseAliasThrottle = null;
          clearTimeout(deadline);
          reject();
        };
        res.once('close', () => {
          if (releaseAliasThrottle) {
            releaseAliasThrottle = null;
            clearTimeout(deadline);
          }
        });
        return;
      }
      return reject();
    }
    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      for (let i = 0; i < 4; i++) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model,
            choices: [{ index: 0, delta: { content: CONTENT }, finish_reason: null }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: USAGE,
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: 1700000000,
          model,
          choices: [
            { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' },
          ],
          usage: USAGE,
        }),
      );
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(JSON.stringify({ port }));
  process.stdout.write('', () => {});
});

// 父进程意外退出时不要留孤儿
process.on('disconnect', () => process.exit(0));
