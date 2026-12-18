// Run only in the pinned no-network CI container, never with user plugins.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { verifyPinnedCancel } from './cancel-smoke.mjs';

assert.equal(process.env.AIGX_PINNED_MAGPIE_OCI, '1');
assert.equal(process.env.HOME, '/nonexistent');
assert.equal(Bun.version, '1.4.5');
assert.deepEqual(readdirSync('/sys/class/net'), ['lo']);

let fetchAttempts = 0;
let allowFixture = false;
let cancelTransport;
const dummyKey = 'FIXTURE-NOT-A-KEY';
const fixtureUrl = 'https://fixture.invalid/v1/chat/completions';
const fixtureInput = { model: 'fixture-model', messages: [{ role: 'user', content: 'ping' }] };
Object.defineProperty(globalThis, 'fetch', {
  configurable: false,
  writable: false,
  async value(input, init) {
    if (cancelTransport) return cancelTransport(input, init);
    fetchAttempts += 1;
    assert(allowFixture && fetchAttempts === 1, 'Only one in-memory request is permitted');
    const request = new Request(input, init);
    assert.equal(request.url, fixtureUrl);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), `Bearer ${dummyKey}`);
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

// Fixed original entry from the digest-verified application package. Never
// call login, model discovery, any retrieval hook, or a real endpoint.
const exported = await import('./node_modules/magpie-provider-litellm/src/index.ts');
assert.equal(typeof exported.LitellmPlugin, 'function');
assert.equal(exported.default, exported.LitellmPlugin);
const hooks = await exported.LitellmPlugin();
assert.equal(typeof hooks.config, 'function');
assert.equal(hooks.auth?.provider, 'litellm');
const config = {};
await hooks.config(config);
assert.equal(config.provider?.litellm?.name, 'LiteLLM');
assert.equal(config.provider.litellm.npm, '@ai-sdk/openai-compatible');
assert.equal(config.provider.litellm.api, 'http://127.0.0.1:4000/v1');
assert.equal(config.provider.litellm.decide, true);
assert.deepEqual(Object.keys(config.provider.litellm.models ?? {}), []);
assert.equal(fetchAttempts, 0);
console.log('pinned-magpie-litellm-offline-config-metadata-verified');

// The package's hook attaches headers; the harness supplies the URL/body.
// No actual key, SDK path construction, routing or billing is in this test.
assert.equal(typeof hooks.auth.loader, 'function');
const loaded = await hooks.auth.loader(async () => ({
  type: 'api', key: dummyKey, metadata: { baseURL: 'https://fixture.invalid/v1' },
}));
assert.equal(fetchAttempts, 0);
assert.equal(loaded.baseURL, 'https://fixture.invalid/v1');
assert.equal(typeof loaded.fetch, 'function');
allowFixture = true;
const response = await loaded.fetch(fixtureUrl, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixtureInput),
});
const received = await response.json();
assert.equal(response.status, 200);
assert.equal(fetchAttempts, 1);
assert.equal(received.choices[0].message.content, 'ok');
assert.equal(received.choices[0].finish_reason, 'stop');
assert.deepEqual(received.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });
assert(!JSON.stringify(received).includes(dummyKey));
console.log('pinned-magpie-litellm-single-in-memory-chat-hook-verified');

await verifyPinnedCancel((...args) => loaded.fetch(...args), (transport) => { cancelTransport = transport; }, dummyKey, fixtureInput);
console.log('pinned-magpie-litellm-offline-signal-and-late-body-verified');
