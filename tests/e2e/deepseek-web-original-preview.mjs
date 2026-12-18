import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const url = 'https://github.com/ProvidersPlugin/Agent2WebProviders/releases/download/v3.5.0-beta.2/agent2api-wasm-deepseek-web-0.1.0-beta.1-wasm32-unknown-unknown.zip';
const size = 367946;
const digest = 'ebe80068c3632246e61cf68a16322bbd57b9f0090ad06acf155ee60578392b3b';

export async function verifyOriginalDeepSeekWebPreview({ base, adminToken }) {
  if (process.env.AIGX_E2E_ORIGINAL_WEB_WASM !== 'true') return;
  const authority = new URL(base);
  assert.equal(authority.protocol, 'http:');
  assert.equal(authority.hostname, '127.0.0.1');
  const archive = execFileSync('curl', ['--disable', '--fail', '--silent', '--show-error', '--location',
    '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '15', '--max-time', '45',
    '--max-filesize', String(size), url], { timeout: 50000, maxBuffer: size + 1 });
  assert.equal(archive.length, size);
  assert.equal(createHash('sha256').update(archive).digest('hex'), digest);
  const auth = { authorization: `Bearer ${adminToken}` };
  const list = async () => {
    const response = await fetch(new URL('/api/plugins/package/receipts', authority), {
      headers: auth, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.ok(Array.isArray(data?.receipts));
    return data.receipts;
  };
  const before = await list();
  const response = await fetch(new URL('/api/plugins/package/inspect', authority), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), body: archive,
    headers: { ...auth, 'content-type': 'application/zip', 'x-plugin-package-kind': 'provider_wasm',
      'x-plugin-sha256': digest },
  });
  assert.equal(response.status, 200);
  const { success, data } = await response.json();
  assert.equal(success, true);
  assert.equal(data.mode, 'offline_archive_inspection');
  assert.equal(data.publisher_signature, 'not_checked');
  assert.equal(data.runtime_compatibility, 'not_checked');
  assert.equal(data.authorization, 'not_granted');
  const { expectedDigest, sha256, layout, pack, permissions, findings } = data.inspection;
  assert.deepEqual([expectedDigest, sha256, layout, findings], ['matched', digest, 'recognized', []]);
  assert.deepEqual(pack, {
    id: 'agent2api-wasm-deepseek-web', version: '0.1.0-beta.1', protocol: 1, provider_category: 'web',
    providers: [{ id: 'deepseek-web' }], entry: { 'wasm32-unknown-unknown': 'deepseek-web.wasm' },
  });
  assert.deepEqual([permissions.abi, permissions.requires.length, permissions.memory_mib, permissions.concurrency],
    [1, 17, 128, 4]);
  assert.deepEqual(permissions.origins, ['https://chat.deepseek.com']);
  assert.deepEqual(await list(), before, 'read-only preview must not add a receipt');
  console.log('pinned-deepseek-web-original-admin-preview-verified');
}
