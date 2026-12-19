import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const id = 'local-task-e2e-quickjs';
const sourceId = 'e2e-quickjs-local-fixture';
const target = 'task-script';
const tool = fileURLToPath(new URL('../../tools/package_local_quickjs.py', import.meta.url));
const hash = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function task(version) {
  const header = JSON.stringify({
    id, name: 'Inert QuickJS E2E', version,
    defaultCron: '0 12 * * *', defaultTimezone: 'UTC',
    permissions: { domains: [], notify: false, captcha: false },
  });
  return Buffer.from(`/* @agent2api-task-plugin\r\n${header}\r\n*/\r\nexport async function onSchedule(ctx) { return 1; }\r\n`);
}

function wrap(raw, version, digest = hash(raw), taskId = id) {
  return spawnSync(
    'python3', ['-I', tool, '--id', taskId, '--version', version, '--source-sha256', digest],
    { input: raw, timeout: 5000, maxBuffer: 512 * 1024 },
  );
}

// Verify existing admin admission/lifecycle on the disposable local backend.
// Only an inert synthetic script and an ephemeral test key are used. No tasks
// are registered with a scheduler, no guest is called and no upstream exists.
export async function verifyLocalQuickJsZip({ base, api, adminToken }) {
  const gateway = new URL(base);
  assert.equal(gateway.protocol, 'http:');
  assert.equal(gateway.hostname, '127.0.0.1');
  const raw = task('1.0.0');
  const first = wrap(raw, '1.0.0');
  assert.equal(first.status, 0, first.stderr.toString());
  assert.deepEqual(wrap(raw, '1.0.0').stdout, first.stdout, 'wrapper must be deterministic');
  const refused = wrap(raw, '1.0.0', '0'.repeat(64));
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout.length, 0, 'mismatched source must not emit a package');
  const publisherImpersonation = wrap(raw, '1.0.0', hash(raw), 'agent2api-task-ai-status-watch');
  assert.equal(publisherImpersonation.status, 2);
  assert.equal(publisherImpersonation.stdout.length, 0);
  const receipt = JSON.parse(first.stderr);
  assert.equal(receipt.scope, 'local_packaging_only');
  assert.equal(receipt.approved, false);
  assert.equal(receipt.trust_scope, 'local_operator');
  assert.equal(receipt.publisher_signature, 'none');
  assert.equal(receipt.source_sha256, hash(raw));
  assert.equal(receipt.archive_sha256, hash(first.stdout));

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = 'local-ci-quickjs';
  const trusted = { key_id: keyId, public_key: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') };
  const signed = (archive) => ({
    algorithm: 'ed25519', key_id: keyId,
    signature: crypto.sign(null, Buffer.from(hash(archive), 'hex'), privateKey).toString('hex'),
  });
  const badSignatureRaw = task('1.0.1');
  const badSignatureZip = wrap(badSignatureRaw, '1.0.1');
  assert.equal(badSignatureZip.status, 0);
  const unwrappedRaw = task('1.0.2');
  const wrongHeader = wrap(task('1.0.3'), '1.0.4');
  assert.equal(wrongHeader.status, 0, 'packer is not the identity verifier');
  const unsignedRaw = task('1.0.5');
  const unsignedZip = wrap(unsignedRaw, '1.0.5');
  assert.equal(unsignedZip.status, 0);
  const fixtures = [
    ['1.0.0', first.stdout, raw, signed(first.stdout)],
    ['1.0.1', badSignatureZip.stdout, badSignatureRaw, { ...signed(badSignatureZip.stdout), signature: '0'.repeat(128) }],
    ['1.0.2', unwrappedRaw, unwrappedRaw, signed(unwrappedRaw)],
    ['1.0.4', wrongHeader.stdout, task('1.0.3'), signed(wrongHeader.stdout)],
    ['1.0.5', unsignedZip.stdout, unsignedRaw, undefined],
  ];
  const files = new Map();
  const catalogServer = http.createServer((req, res) => {
    const body = req.method === 'GET' ? files.get(req.url) : undefined;
    res.writeHead(body ? 200 : 404, {
      'content-type': req.url === '/catalog.json' ? 'application/json' : 'application/octet-stream',
    });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    catalogServer.once('error', reject);
    catalogServer.listen(0, '127.0.0.1', resolve);
  });
  try {
    const origin = `http://127.0.0.1:${catalogServer.address().port}`;
    const releases = fixtures.map(([version, archive, source, signature]) => {
      const path = `/${version}.zip`;
      files.set(path, archive);
      return {
        version, signature,
        asset: { url: `${origin}${path}`, size: archive.length, sha256: hash(archive), module_sha256: hash(source), target },
      };
    });
    files.set('/catalog.json', Buffer.from(JSON.stringify({
      schemaVersion: 2, plugins: [{ id, name: 'Inert QuickJS E2E', category: 'scheduled_task', releases }],
    })));

    const send = (method, path, body) => api(base, method, path, body, adminToken);
    const data = async (method, path, body) => {
      const result = await send(method, path, body);
      assert.ok(result.ok && result.body?.success, `${method} ${path}: ${result.status} ${result.text}`);
      return result.body.data;
    };
    const src = `/api/plugins/sources/${sourceId}`;
    const install = `/api/plugins/installs/${id}`;
    const saved = await data('PUT', src, {
      expected_revision: 0, trusted_keys: [trusted], url: `${origin}/catalog.json`,
    });
    const { source } = await data('POST', `${src}/refresh`, { expected_revision: saved.source.revision });
    const verify = async (version) => (await data('POST', `${src}/verify`, {
      plugin_id: id, version, expected_source_revision: source.revision,
      expected_snapshot_revision: source.snapshot.revision,
    })).preview;
    const approve = (preview, acknowledge = false) => ({
      source_id: sourceId, version: preview.version, expected_install_revision: 0,
      expected_preview_revision: preview.preview_revision, acknowledge_unsigned: acknowledge,
    });

    const accepted = await verify('1.0.0');
    assert.equal(accepted.digest_state, 'matched');
    assert.equal(accepted.module_digest_state, 'matched_catalog');
    assert.equal(accepted.signature_state, 'verified');
    assert.equal(accepted.verification_state, 'verified');
    assert.equal(accepted.category, 'scheduled_task');
    assert.equal(accepted.archive_sha256, hash(first.stdout));
    assert.equal(accepted.module_sha256, hash(raw), 'original CRLF bytes were changed');
    assert.deepEqual(accepted.permissions.domains, []);
    assert.equal(accepted.permissions.notify, false);
    assert.equal(accepted.permissions.captcha, false);

    for (const [version, verificationState] of [
      ['1.0.1', 'signature_invalid'], ['1.0.2', 'layout_rejected'], ['1.0.4', 'layout_rejected'],
    ]) {
      const preview = await verify(version);
      assert.equal(preview.verification_state, verificationState, version);
      const attempt = await send('POST', `${install}/approve`, approve(preview, true));
      assert.equal(attempt.status, 422, 'unsigned acknowledgement must not admit failed verification');
    }
    const unsigned = await verify('1.0.5');
    assert.equal(unsigned.verification_state, 'unsigned');
    const unsignedAttempt = await send('POST', `${install}/approve`, approve(unsigned));
    assert.equal(unsignedAttempt.status, 409);
    assert.equal(unsignedAttempt.body?.code, 'unsigned_acknowledgement_required');
    const before = await data('GET', '/api/plugins/installs');
    assert.ok(!before.installs.some((item) => item.plugin_id === id), 'verification must not install');

    const approved = await data('POST', `${install}/approve`, approve(accepted));
    assert.equal(approved.install.state, 'approved');
    assert.equal(approved.runtime_authorized, false);
    const enabled = await data('POST', `${install}/enable`, {
      version: '1.0.0', expected_revision: approved.install.revision,
    });
    assert.equal(enabled.install.active_version, '1.0.0');
    assert.equal(enabled.runtime_authorized, true);
    const disabled = await data('POST', `${install}/disable`, { expected_revision: enabled.install.revision });
    assert.equal(disabled.install.state, 'disabled');
    assert.equal(disabled.runtime_authorized, false);
    const removed = await data('POST', `${install}/uninstall`, { expected_revision: disabled.install.revision });
    assert.equal(removed.install.state, 'uninstalled');
    assert.equal(removed.runtime_authorized, false);
    console.log('synthetic-local-quickjs-zip-admission-lifecycle-verified guest_invocations=0');
  } finally {
    await new Promise((resolve) => {
      catalogServer.close(resolve);
      catalogServer.closeAllConnections();
    });
  }
}
