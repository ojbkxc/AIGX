// A single pinned, offline Magpie hook call. stdout is reserved for one frame.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readdirSync } from 'node:fs';
import { TextDecoder } from 'node:util';

const frameLimit = 192;
const dummyKey = 'FIXTURE-NOT-A-KEY';
const fixtureBase = 'https://fixture.invalid/v1';
const fixtureUrl = fixtureBase + '/chat/completions';
const fixtureInput = { model: 'fixture-model', messages: [{ role: 'user', content: 'ping' }] };

// The request format is intentionally canonical: it cannot carry duplicate or
// extra keys, a URL, a credential, a plugin name, or arbitrary model input.
async function readNonce() {
  const frame = Buffer.alloc(4 + frameLimit);
  let used = 0;
  for await (const chunk of process.stdin) {
    assert(Buffer.isBuffer(chunk) && chunk.length <= frame.length - used);
    chunk.copy(frame, used);
    used += chunk.length;
    if (used >= 4) {
      const size = frame.readUInt32BE(0);
      assert(size > 0 && size <= frameLimit && used <= 4 + size);
    }
  }
  assert(used >= 4 && used === 4 + frame.readUInt32BE(0));
  const request = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(frame.subarray(4, used));
  const match = /^\{"v":1,"nonce":"([0-9a-f]{16})","input":"ping"\}$/.exec(request);
  assert(match && match[0].length === request.length);
  return match[1];
}

async function main() {
  assert.equal(process.env.AIGX_PINNED_MAGPIE_OCI, '1');
  assert.equal(process.env.HOME, '/nonexistent');
  assert.equal(Bun.version, '1.4.5');
  assert.deepEqual(readdirSync('/sys/class/net'), ['lo']);
  const nonce = await readNonce();

  let fetchAttempts = 0;
  let allowFixture = false;
  Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    writable: false,
    async value(input, init) {
      fetchAttempts += 1;
      assert(allowFixture && fetchAttempts === 1);
      const request = new Request(input, init);
      assert.equal(request.url, fixtureUrl);
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('authorization'), 'Bearer ' + dummyKey);
      assert.equal(request.headers.get('x-api-key'), dummyKey);
      assert.equal(request.headers.get('x-litellm-source'), 'magpie');
      assert.deepEqual(await request.json(), fixtureInput);
      return Response.json({
        id: 'fixture-response', object: 'chat.completion', model: 'fixture-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      });
    },
  });

  // The workflow must pin and hash this original package and its dependency.
  // Do not call any other hook or allow a real fetch from this fixture.
  const exported = await import('./node_modules/magpie-provider-litellm/src/index.ts');
  assert.equal(typeof exported.LitellmPlugin, 'function');
  assert.equal(exported.default, exported.LitellmPlugin);
  const hooks = await exported.LitellmPlugin();
  assert.equal(hooks.auth?.provider, 'litellm');
  assert.equal(typeof hooks.auth.loader, 'function');
  const loaded = await hooks.auth.loader(async () => ({
    type: 'api', key: dummyKey, metadata: { baseURL: fixtureBase },
  }));
  assert.equal(loaded.baseURL, fixtureBase);
  assert.equal(typeof loaded.fetch, 'function');
  assert.equal(fetchAttempts, 0);
  allowFixture = true;
  let response;
  try {
    response = await loaded.fetch(fixtureUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(fixtureInput),
    });
  } finally {
    allowFixture = false;
  }

  assert.equal(response.status, 200);
  const received = await response.json();
  assert.equal(fetchAttempts, 1);
  assert.equal(received.choices?.length, 1);
  const choice = received.choices[0];
  assert.equal(choice.message?.role, 'assistant');
  assert.equal(choice.message.content, 'ok');
  assert.equal(choice.finish_reason, 'stop');
  assert.deepEqual(received.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });

  // All content/finish/usage fields come from the original hook's response.
  const body = Buffer.from(JSON.stringify({
    v: 1, nonce, text: choice.message.content, finish_reason: choice.finish_reason,
    usage: received.usage, mock_fetches: fetchAttempts,
  }));
  assert(body.length > 0 && body.length <= frameLimit);
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  await new Promise((resolve, reject) => {
    process.stdout.write(frame, (error) => error ? reject(error) : resolve());
  });
}

try {
  await main();
} catch {
  process.stderr.write('Pinned Magpie gateway probe failed\n');
  process.exitCode = 1;
}
