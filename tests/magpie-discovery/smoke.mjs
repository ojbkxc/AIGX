// Run only in the pinned no-network CI container, never with user plugins.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

assert.equal(process.env.AIGX_PINNED_MAGPIE_OCI, '1');
assert.equal(process.env.HOME, '/nonexistent');
assert.equal(Bun.version, '1.4.5');
assert.deepEqual(readdirSync('/sys/class/net'), ['lo']);

let fetchAttempts = 0;
Object.defineProperty(globalThis, 'fetch', {
  configurable: false,
  writable: false,
  value() {
    fetchAttempts += 1;
    throw new Error('Network is unavailable in the metadata fixture');
  },
});

// Fixed original entry from the digest-verified application package. Never
// call auth loaders, model discovery, any retrieval hook, login, or routes.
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
