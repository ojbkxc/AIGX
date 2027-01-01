// W2-e real-backend plugin lifecycle acceptance.
//
// Starts an in-process loopback HTTP plugin source that serves a synthetic
// provider package (a minimal hand-encoded wasm32 A2A module plus manifests),
// optionally the pinned AtomCode original ZIP when
// AIGX_E2E_ORIGINAL_ATOMCODE_ZIP is provided, plus the five pinned
// Agent2Providers originals (WorkBuddy 国内/国际、小浣熊、Loomy、CodeArts) when
// their AIGX_E2E_ORIGINAL_*_ZIP paths are provided, and drives the real
// plugin-center / provider-account / model-sync / check-in APIs against the
// isolated gateway. Nothing here touches production, real customer accounts
// or external hosts: original packages are only verified/approved/enabled and
// assembled into the isolated runner, never invoked against upstream.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const FIXTURE_ID = `e2e-fixture-${crypto.randomBytes(8).toString('hex')}`;
const FIXTURE_PROVIDER = 'e2e-fixture';
const VERSION_100 = '1.0.0';
const VERSION_101 = '1.0.1';
const TARGET = 'wasm32-unknown-unknown';

const SOURCE_ID = 'e2e-source';
const ORIGINAL_SOURCE_ID = 'e2e-original-plugin-source';
const COMPAT_ORIGINAL_SOURCE_ID = 'e2e-compat-originals-source';
const ATOMCODE_ID = 'agent2api-wasm-atomcode';
const ATOMCODE_VERSION = '0.1.0-beta.2';
const ATOMCODE_SHA256 = '3a507e30bc32df58335e904c961f57f08203fe48dd159f363b70b4ced781c3ce';

const ORIGINAL_SPECS = JSON.parse(
  fs.readFileSync(new URL('./original-plugins.json', import.meta.url), 'utf8'),
).packages;

export function originalPackagePathsFromEnv(env = process.env) {
  return Object.fromEntries(ORIGINAL_SPECS.map((spec) => [spec.key, env[spec.env] || '']));
}

const TOY_REPLY = Buffer.from(JSON.stringify({
  result: {
    flow: 'flow-1',
    url: 'https://plugins.example.test/login',
    instructions: 'Complete fixture login',
    poll_interval_ms: 1,
    external_browser: false,
    allowed_hosts: [],
    state: 'done',
    account: {
      secret: { token: 'fixture-token' },
      public: { name: 'Fixture Public Display' },
    },
    refreshed: true,
    count: 1,
    models: [{ id: 'deepseek-chat' }],
    meta: { remote: true, refreshed_at: 1700000000000 },
    refreshed: true,
    count: 1,
    token: 'fixture-token',
    outcome: 'claimed',
    credit: '1',
  },
}), 'utf8');

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function unsignedLeb(value) {
  let n = BigInt(value);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    out.push(byte);
  } while (n !== 0n);
  return out;
}

function signedLeb(value) {
  let n = BigInt(value);
  const out = [];
  for (;;) {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    const sign = byte & 0x40;
    const done = (n === 0n && sign === 0) || (n === -1n && sign !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}

function blob(bytes) {
  return [...unsignedLeb(bytes.length), ...bytes];
}

function wasmSection(id, content) {
  return [id, ...blob(content)];
}

function wasmExport(name, kind, index) {
  const nameBytes = Buffer.from(name, 'utf8');
  return [...unsignedLeb(nameBytes.length), ...nameBytes, kind, index];
}

// Hand-encoded minimal A2A v1 module (no imports): exports memory,
// a2a_abi_version()->1, a2a_alloc(i32)->1024 and a2a_call(i32,i32)->fixed
// packed ptr|len pointing at the fixed JSON reply in a data segment. The same
// reply satisfies login.start, login.poll(done), models.list, token.refresh and
// checkin.claim/claim.status for the fixture.
function buildToyWasm(reply) {
  const INPUT_PTR = 1024;
  const OUTPUT_PTR = 32768;
  const packed = (BigInt(reply.length) << 32n) | BigInt(OUTPUT_PTR);
  let bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  bytes.push(...wasmSection(1, [
    3,
    0x60, 0, 1, 0x7f, // () -> i32
    0x60, 1, 0x7f, 1, 0x7f, // (i32) -> i32
    0x60, 2, 0x7f, 0x7f, 1, 0x7e, // (i32, i32) -> i64
  ]));
  bytes.push(...wasmSection(3, [3, 0, 1, 2]));
  bytes.push(...wasmSection(5, [1, 1, 4, 4])); // 1 memory, min 4 max 4 pages
  bytes.push(...wasmSection(7, [
    4,
    ...wasmExport('memory', 2, 0),
    ...wasmExport('a2a_abi_version', 0, 0),
    ...wasmExport('a2a_alloc', 0, 1),
    ...wasmExport('a2a_call', 0, 2),
  ]));
  const abiBody = blob([0, 0x41, 1, 0x0b]);
  const allocBody = blob([0, 0x41, ...signedLeb(INPUT_PTR), 0x0b]);
  const callBody = blob([0, 0x42, ...signedLeb(packed), 0x0b]);
  bytes.push(...wasmSection(10, [3, ...abiBody, ...allocBody, ...callBody]));
  bytes.push(...wasmSection(11, [
    1,
    0, // active data segment for memory 0
    0x41, ...signedLeb(OUTPUT_PTR), 0x0b,
    ...blob([...reply]),
  ]));
  return Buffer.from(bytes);
}

const TOY_WASM = buildToyWasm(TOY_REPLY);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01

// Minimal stored-only ZIP writer accepted by the bounded classic ZIP reader.
function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    parts.push(local, data);

    const header = Buffer.alloc(46 + nameBytes.length);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt16LE(0, 30);
    header.writeUInt16LE(0, 32);
    header.writeUInt16LE(0, 34);
    header.writeUInt16LE(0, 36);
    header.writeUInt32LE(0, 38);
    header.writeUInt32LE(offset, 42);
    nameBytes.copy(header, 46);
    central.push(header);
    offset += local.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBytes, eocd]);
}

function buildToyPackage(version) {
  const pack = {
    id: FIXTURE_ID,
    version,
    protocol: 1,
    provider_category: 'agent',
    providers: [{ id: FIXTURE_PROVIDER }],
    entry: { [TARGET]: 'fixture.wasm' },
  };
  const permissions = {
    abi: 1,
    requires: [],
    origins: [],
    memory_mib: 64,
    concurrency: 4,
  };
  return buildZip([
    { name: 'pack.json', data: Buffer.from(JSON.stringify(pack)) },
    { name: 'wasm.json', data: Buffer.from(JSON.stringify(permissions)) },
    { name: 'fixture.wasm', data: TOY_WASM },
  ]);
}

// This detached signature attests test-operator custody of immutable ZIP bytes,
// not the upstream publisher's embedded signature or identity.
function originalArtifactOperatorSigner() {
  const keyId = 'e2e-original-artifact-operator';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPublic = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    trustedKey: { key_id: keyId, public_key: rawPublic.toString('hex') },
    sign(bytes) {
      const signature = crypto.sign(
        null,
        crypto.createHash('sha256').update(bytes).digest(),
        privateKey,
      );
      return {
        algorithm: 'ed25519',
        key_id: keyId,
        signature: signature.toString('hex'),
      };
    },
  };
}

export async function startPluginLifecycleServer({
  originalZipPath = '',
  originalPackagePaths = {},
} = {}) {
  const hasCompatOriginals = ORIGINAL_SPECS.some((spec) => Boolean(originalPackagePaths[spec.key]));
  // The upstream ZIPs carry an embedded pack.json signature over their own
  // content layout, which AIGX cannot verify without the unpublished official
  // public key. Exercise the real bytes with a detached catalog signature over
  // the archive digest using an ephemeral test key that the source trusts
  // (same shape as a production source with trusted_keys).
  const signer = originalZipPath || hasCompatOriginals ? originalArtifactOperatorSigner() : null;
  let original = null;
  if (originalZipPath) {
    const bytes = fs.readFileSync(originalZipPath);
    const digest = sha256Hex(bytes);
    assert.equal(digest, ATOMCODE_SHA256,
      `AIGX_E2E_ORIGINAL_ATOMCODE_ZIP 摘要不符: ${digest}`);
    original = {
      bytes,
      sha256: digest,
      size: bytes.length,
      trustedKey: signer.trustedKey,
      signature: signer.sign(bytes),
    };
  }
  const originals = [];
  for (const spec of ORIGINAL_SPECS) {
    const zipPath = originalPackagePaths[spec.key] || '';
    if (!zipPath) continue;
    const bytes = fs.readFileSync(zipPath);
    const digest = sha256Hex(bytes);
    assert.equal(digest, spec.zip_sha256, `${spec.env} 摘要不符: ${digest}`);
    assert.equal(bytes.length, spec.zip_size, `${spec.id} ZIP 大小不符: ${bytes.length}`);
    originals.push({
      ...spec,
      bytes,
      sha256: digest,
      size: bytes.length,
      trustedKey: signer.trustedKey,
      signature: signer.sign(bytes),
    });
  }
  const toy100 = buildToyPackage(VERSION_100);
  const toy101 = buildToyPackage(VERSION_101);
  const toy100Sha = sha256Hex(toy100);
  const toy101Sha = sha256Hex(toy101);
  const updateKeyId = 'future-package-ci';
  const updateKey = crypto.generateKeyPairSync('ed25519');
  const updateTrustedKey = {
    key_id: updateKeyId,
    public_key: updateKey.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
  };
  const counts = { catalog: 0, fixture100: 0, fixture101: 0, atomcode: 0 };
  for (const spec of ORIGINAL_SPECS) counts[spec.key] = 0;
  const originalsByKey = new Map(originals.map((pkg) => [pkg.key, pkg]));
  let catalogBytes = null;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'method not allowed' }));
    }
    const send = (bytes, type) => {
      res.writeHead(200, { 'content-type': type, 'content-length': bytes.length });
      res.end(bytes);
    };
    if (pathname === '/catalog.json') {
      counts.catalog++;
      if (!catalogBytes) {
        res.writeHead(503);
        return res.end();
      }
      return send(catalogBytes, 'application/json');
    }
    if (pathname === '/fixture-1.0.0.zip' || pathname === '/fixture.zip') {
      counts.fixture100++;
      return send(toy100, 'application/zip');
    }
    if (pathname === '/fixture-1.0.1.zip') {
      counts.fixture101++;
      return send(toy101, 'application/zip');
    }
    if (pathname === '/atomcode.zip' && original) {
      counts.atomcode++;
      return send(original.bytes, 'application/zip');
    }
    if (pathname.startsWith('/originals/') && pathname.endsWith('.zip')) {
      const key = pathname.slice('/originals/'.length, -'.zip'.length);
      const pkg = originalsByKey.get(key);
      if (pkg) {
        counts[key]++;
        return send(pkg.bytes, 'application/zip');
      }
    }
    if (pathname === '/test/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        ...counts,
        original: !!original,
        originals: originals.map((pkg) => pkg.key),
      }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const entries = [{
    id: FIXTURE_ID,
    name: 'E2E fixture provider',
    category: 'agent',
    releases: [
      { version: VERSION_100, asset: { url: `${url}/fixture-1.0.0.zip`, size: toy100.length, sha256: toy100Sha, target: TARGET } },
    ],
  }];
  if (original) {
    entries.push({
      id: ATOMCODE_ID,
      name: 'AtomCode (pinned original)',
      category: 'agent',
      releases: [{
        version: ATOMCODE_VERSION,
        asset: { url: `${url}/atomcode.zip`, size: original.size, sha256: original.sha256, target: TARGET },
        signature: original.signature,
      }],
    });
  }
  for (const pkg of originals) {
    entries.push({
      id: pkg.id,
      name: `${pkg.name} (pinned original)`,
      category: 'agent',
      releases: [{
        version: pkg.version,
        asset: {
          url: `${url}/originals/${pkg.key}.zip`,
          size: pkg.size,
          sha256: pkg.sha256,
          target: TARGET,
          module_sha256: pkg.module_sha256,
        },
        signature: pkg.signature,
      }],
    });
  }
  catalogBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, plugins: entries }), 'utf8');
  return {
    url,
    port,
    catalogBytes,
    toy100,
    toy101,
    toy100Sha,
    toy101Sha,
    updateTrustedKey,
    publishNextVersion: () => {
      assert.equal(entries[0].releases.length, 1, 'fixture version must not already exist');
      entries[0].releases.push({
        version: VERSION_101,
        asset: {
          url: `${url}/fixture-1.0.1.zip`, size: toy101.length, sha256: toy101Sha,
          target: TARGET, module_sha256: sha256Hex(TOY_WASM),
        },
        signature: {
          algorithm: 'ed25519', key_id: updateKeyId,
          signature: crypto.sign(null, Buffer.from(toy101Sha, 'hex'), updateKey.privateKey).toString('hex'),
        },
      });
      catalogBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, plugins: entries }), 'utf8');
    },
    original,
    originals,
    state: () => ({ ...counts }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }),
  };
}

function errorText(result) {
  const value = result.body?.error ?? result.body?.message ?? result.text;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

const SECRET_MARKERS = ['fixture-token', 'enc1:', 'context_envelope', '"secret"'];
function assertNoSecretLeak(text, label) {
  for (const marker of SECRET_MARKERS) {
    assert.ok(!text.includes(marker), `${label}: response leaked ${marker}`);
  }
}

async function uploadSourceLock(base, adminToken, catalogBytes, zipBytes, id, version) {
  const form = new FormData();
  form.append('catalog', new Blob([catalogBytes], { type: 'application/json' }), 'catalog.json');
  form.append('package', new Blob([zipBytes], { type: 'application/zip' }), `${id}-${version}.zip`);
  const response = await fetch(`${base}/api/plugins/package/source-locks`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${adminToken}`,
      'x-plugin-catalog-sha256': sha256Hex(catalogBytes),
      'x-plugin-id': id,
      'x-plugin-version': version,
    },
    body: form,
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  assert.ok(response.ok && body?.success === true,
    `source-locks upload ${id}@${version}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return body.data.lock;
}

export async function verifyPluginLifecycle({ base, api, login, adminToken, fixture, log }) {
  assert.equal(new URL(base).hostname, '127.0.0.1', 'plugin lifecycle requires a loopback gateway');
  assert.ok(fixture?.url, 'plugin lifecycle fixture server is required');
  const request = (method, path, body, token = adminToken) => api(base, method, path, body, token);
  const data = async (method, path, body, token = adminToken) => {
    const result = await request(method, path, body, token);
    assert.ok(result.ok && result.body?.success === true,
      `${method} ${path}: HTTP ${result.status} ${errorText(result)}`);
    return result.body.data;
  };
  const installPath = (id) => `/api/plugins/installs/${encodeURIComponent(id)}`;
  const sourcePath = (id) => `/api/plugins/sources/${encodeURIComponent(id)}`;
  const preEnrollPath = '/api/plugins/accounts/pre-enrollments';
  const preAccountPath = (id) => `${preEnrollPath}/${encodeURIComponent(id)}`;

  // runner_attached reflects registry attachment; runtime_authorized reflects
  // a Ready descriptor. Disable keeps the descriptor attached but not ready.
  // Lifecycle responses must report both flags explicitly: a missing or
  // non-boolean field must never be treated as evidence of runner state.
  const assertRunner = (payload, expected, label) => {
    assert.equal(typeof payload.runner_attached, 'boolean',
      `${label}: runner_attached must be a boolean (got ${JSON.stringify(payload.runner_attached)})`);
    assert.equal(typeof payload.runtime_authorized, 'boolean',
      `${label}: runtime_authorized must be a boolean (got ${JSON.stringify(payload.runtime_authorized)})`);
    assert.equal(payload.runner_attached, expected.attached, `${label}: runner_attached=${payload.runner_attached}`);
    assert.equal(payload.runtime_authorized, expected.authorized,
      `${label}: runtime_authorized=${payload.runtime_authorized}`);
  };

  const verifyRelease = (sourceId, source, snapshot, pluginId, version) => data(
    'POST', `${sourcePath(sourceId)}/verify`, {
      plugin_id: pluginId,
      version,
      expected_source_revision: source.revision,
      expected_snapshot_revision: snapshot.revision,
    },
  );
  const approveInstall = (pluginId, sourceId, version, expectedInstallRevision, previewRevision) => data(
    'POST', `${installPath(pluginId)}/approve`, {
      source_id: sourceId,
      version,
      expected_install_revision: expectedInstallRevision,
      expected_preview_revision: previewRevision,
      acknowledge_unsigned: true,
    },
  );
  const enableInstall = (pluginId, version, expectedRevision) => data(
    'POST', `${installPath(pluginId)}/enable`, { version, expected_revision: expectedRevision },
  );
  const disableInstall = (pluginId, expectedRevision) => data(
    'POST', `${installPath(pluginId)}/disable`, { expected_revision: expectedRevision },
  );
  const upgradeInstall = (pluginId, version, expectedRevision) => data(
    'POST', `${installPath(pluginId)}/upgrade`, { version, expected_revision: expectedRevision },
  );
  const rollbackInstall = (pluginId, version, expectedRevision) => data(
    'POST', `${installPath(pluginId)}/rollback`, { version, expected_revision: expectedRevision },
  );
  const uninstallPlugin = (pluginId, expectedRevision) => data(
    'POST', `${installPath(pluginId)}/uninstall`, { expected_revision: expectedRevision },
  );

  const attemptLogin = async (accountId, expectedRevision, label) => {
    let last = await request('POST', `/api/plugins/provider-accounts/${accountId}/login`, {
      expected_revision: expectedRevision,
    });
    assertNoSecretLeak(last.text, `${label} start`);
    if (!last.ok || last.body?.success !== true) return last;
    let outcome = last.body.data;
    for (let attempt = 0; outcome?.outcome === 'challenge' && attempt < 5; attempt++) {
      const session = outcome.session;
      assert.ok(session?.id && session?.challenge, `${label}: challenge session is malformed`);
      last = await request('POST',
        `/api/plugins/provider-accounts/${accountId}/sessions/${encodeURIComponent(session.id)}/step`,
        { expected_revision: expectedRevision, action: 'poll' });
      assertNoSecretLeak(last.text, `${label} poll`);
      assert.ok(last.ok && last.body?.success === true,
        `${label}: challenge poll: HTTP ${last.status} ${errorText(last)}`);
      outcome = last.body.data;
    }
    assert.equal(outcome?.outcome, 'authorized', `${label}: expected authorized`);
    return last;
  };
  const loginActive = async (accountId, expectedRevision, label) => {
    const result = await attemptLogin(accountId, expectedRevision, label);
    assert.ok(result.ok && result.body?.success === true,
      `${label}: HTTP ${result.status} ${errorText(result)}`);
    assertNoSecretLeak(result.text, label);
    const outcome = result.body.data;
    assert.equal(outcome.outcome, 'authorized', `${label}: outcome`);
    const account = outcome.account;
    assert.ok(account?.id && account.status === 'active', `${label}: account must be active`);
    assert.equal(account.credential?.present, true, `${label}: credential present`);
    assert.equal(account.dispatch?.eligible, true, `${label}: dispatch eligible`);
    assert.ok(account.generation > 1, `${label}: generation must increment on authorization`);
    assert.ok(account.revision > 1, `${label}: revision must increment on authorization`);
    return account;
  };
  const renewAccount = async (account, label) => {
    const result = await request('POST', `/api/plugins/provider-accounts/${account.id}/renew`, {
      expected_revision: account.revision,
    });
    assert.ok(result.ok && result.body?.success === true,
      `${label}: HTTP ${result.status} ${errorText(result)}`);
    assertNoSecretLeak(result.text, label);
    const renewed = result.body.data.account;
    assert.equal(renewed.status, 'active', `${label}: status`);
    assert.equal(renewed.credential?.present, true, `${label}: credential present`);
    assert.ok(renewed.generation > account.generation, `${label}: generation must advance`);
    assert.ok(renewed.revision > account.revision, `${label}: revision must advance`);
    return renewed;
  };
  const createProviderAccount = async (channelId, tenantId, preEnrollment = undefined, label = undefined) => {
    const body = { channel_id: channelId, source_lock: fixture.lock, tenant_id: tenantId };
    if (label !== undefined) body.label = label;
    if (preEnrollment) {
      body.pre_enroll_account_id = preEnrollment.id;
      body.expected_pre_enroll_revision = preEnrollment.revision;
    }
    const created = await data('POST', '/api/plugins/provider-accounts', body);
    return created.account;
  };

  // ── 1. Source → refresh → verify → approve → enable (toy package) ─────
  const sourceUrl = `${fixture.url}/catalog.json`;
  const saved = await data('PUT', sourcePath(SOURCE_ID), {
    url: sourceUrl, trusted_keys: [fixture.updateTrustedKey], expected_revision: 0,
  });
  assert.equal(saved.mode, 'plugin_source_configuration');
  assert.equal(saved.install_approved, false);
  assert.equal(saved.source.id, SOURCE_ID);
  assert.equal(saved.source.revision, 1);
  assert.equal(saved.source.url, sourceUrl);
  assert.equal(saved.source.snapshot ?? null, null);
  const sources = await data('GET', '/api/plugins/sources');
  assert.ok(sources.sources.some((row) => row.id === SOURCE_ID && row.revision === 1));
  const staleRefresh = await request('POST', `${sourcePath(SOURCE_ID)}/refresh`, {
    expected_revision: saved.source.revision + 1,
  });
  assert.equal(staleRefresh.status, 409, 'stale source refresh must conflict');
  const refreshed = await data('POST', `${sourcePath(SOURCE_ID)}/refresh`, {
    expected_revision: saved.source.revision,
  });
  const source = refreshed.source;
  const snapshot = source.snapshot;
  assert.ok(snapshot, 'refresh must store a catalog snapshot');
  assert.equal(snapshot.source_revision, source.revision);
  assert.equal(snapshot.revision, 1);
  const officialTaskPath = `${sourcePath(SOURCE_ID)}/upstream-task/verify`;
  const officialStagePath = `${sourcePath(SOURCE_ID)}/upstream-task/stage`;
  const custodyReviewPath = `${sourcePath(SOURCE_ID)}/upstream-task/approval-review`;
  const custodyApprovePath = `${sourcePath(SOURCE_ID)}/upstream-task/approve`;
  const revokeReviewPath = `${sourcePath(SOURCE_ID)}/upstream-task/revocation-review`;
  const revokePath = `${sourcePath(SOURCE_ID)}/upstream-task/revoke`;
  const privateInstallReviewPath = `${sourcePath(SOURCE_ID)}/upstream-task/install-review`;
  const privateInstallPath = `${sourcePath(SOURCE_ID)}/upstream-task/install`;
  const officialShape = {
    plugin_id: FIXTURE_ID, version: VERSION_100, release_ref: 'fixture-1.0',
    archive_sha256: '1'.repeat(64), expected_source_revision: source.revision,
    expected_snapshot_revision: snapshot.revision, expected_catalog_sha256: snapshot.catalog_sha256,
  };
  const unchangedSourceCounts = fixture.state();
  const urlRefused = await request('POST', officialTaskPath, { ...officialShape, url: sourceUrl });
  assert.equal(urlRefused.status, 400, 'official task bridge must not accept a URL from the caller');
  const defaultSourceRefused = await request('POST', officialTaskPath, officialShape);
  assert.equal(defaultSourceRefused.status, 422, 'a default loopback catalog cannot enter the official task bridge');
  const stagedUrlRefused = await request('POST', officialStagePath, { ...officialShape, url: sourceUrl });
  assert.equal(stagedUrlRefused.status, 400, 'official custody must not accept a caller download URL');
  const defaultStageRefused = await request('POST', officialStagePath, officialShape);
  assert.equal(defaultStageRefused.status, 422, 'a default catalog cannot create an official custody record');
  const custodyApprovalShape = {
    candidate: officialShape, expected_stage_sha256: '2'.repeat(64),
    expected_permissions_sha256: '3'.repeat(64), expected_approval_revision: 0,
    confirm_permissions: true,
  };
  const custodyReviewRefused = await request('POST', custodyReviewPath, officialShape);
  assert.equal(custodyReviewRefused.status, 422, 'non-official source cannot review staged custody');
  const custodyApproveRefused = await request('POST', custodyApprovePath, custodyApprovalShape);
  assert.equal(custodyApproveRefused.status, 422, 'non-official source cannot approve staged custody');
  const blankApproval = await request('POST', custodyApprovePath, {
    ...custodyApprovalShape, confirm_permissions: false,
  });
  assert.equal(blankApproval.status, 409, 'custody approval requires explicit permissions confirmation');
  const receiptSelector = { plugin_id: FIXTURE_ID, version: VERSION_100 };
  const revokeShape = {
    receipt: receiptSelector, expected_receipt_sha256: '4'.repeat(64),
    expected_approval_revision: 1, expected_revocation_revision: 0,
    confirm_revocation: true, reason: 'operator_request',
  };
  const blankRevoke = await request('POST', revokePath, { ...revokeShape, confirm_revocation: false });
  assert.equal(blankRevoke.status, 409, 'explicit exact-receipt revocation is required');
  const noReceiptReview = await request('POST', revokeReviewPath, receiptSelector);
  assert.equal(noReceiptReview.status, 404, 'normal packages do not have custody receipts');
  const noReceiptRevoke = await request('POST', revokePath, revokeShape);
  assert.equal(noReceiptRevoke.status, 404, 'no legacy approval fallback into receipt revocation');
  const privateInstallShape = {
    candidate: officialShape, expected_receipt_sha256: '4'.repeat(64),
    expected_stage_sha256: '2'.repeat(64), expected_permissions_sha256: '3'.repeat(64),
    expected_approval_revision: 1, expected_install_revision: 0, confirm_install: true,
  };
  for (const [path, body] of [[privateInstallReviewPath, officialShape], [privateInstallPath, privateInstallShape]]) {
    const disabledInstall = await request('POST', path, body);
    assert.equal(disabledInstall.status, 503, 'private installation ingress is off by default');
    assert.match(errorText(disabledInstall), /private official task installation is disabled/i);
  }
  assert.deepEqual(fixture.state(), unchangedSourceCounts, 'refused requests must not download');
  const fixtureEntry = snapshot.entries.find((entry) => entry.id === FIXTURE_ID);
  assert.ok(fixtureEntry?.releases?.some((release) => release.version === VERSION_100));
  assert.ok(!fixtureEntry?.releases?.some((release) => release.version === VERSION_101));

  const toyPreview = await verifyRelease(SOURCE_ID, source, snapshot, FIXTURE_ID, VERSION_100);
  const preview100 = toyPreview.preview;
  assert.equal(toyPreview.mode, 'package_verification_preview');
  assert.equal(toyPreview.install_approved, false);
  assert.equal(preview100.plugin_id, FIXTURE_ID);
  assert.equal(preview100.version, VERSION_100);
  assert.equal(preview100.package_kind, 'provider_wasm');
  assert.equal(preview100.category, 'agent');
  assert.equal(preview100.digest_state, 'matched');
  assert.equal(preview100.signature_state, 'unsigned');
  assert.equal(preview100.verification_state, 'unsigned');
  assert.equal(preview100.archive_sha256, fixture.toy100Sha);
  assert.equal(preview100.archive_bytes, fixture.toy100.length);
  assert.ok(preview100.preview_revision >= 1);
  assert.deepEqual(preview100.permissions?.requires, []);
  assert.deepEqual(preview100.permissions?.origins, []);
  assert.equal(preview100.permissions?.memory_mib, 64);
  assert.equal(preview100.permissions?.concurrency, 4);
  assert.ok(fixture.state().catalog >= 1 && fixture.state().fixture100 >= 1,
    'source refresh and verify must fetch from the loopback source');

  const noAck = await request('POST', `${installPath(FIXTURE_ID)}/approve`, {
    source_id: SOURCE_ID,
    version: VERSION_100,
    expected_install_revision: 0,
    expected_preview_revision: preview100.preview_revision,
  });
  assert.equal(noAck.status, 409, 'unsigned package without acknowledgement must be rejected');
  assert.equal(noAck.body?.code, 'unsigned_acknowledgement_required');

  const approved = await approveInstall(FIXTURE_ID, SOURCE_ID, VERSION_100, 0, preview100.preview_revision);
  const installApproved = approved.install;
  assert.equal(approved.mode, 'plugin_install_approval');
  assert.equal(approved.install_approved, true);
  assert.equal(approved.enabled, false);
  assert.equal(installApproved.plugin_id, FIXTURE_ID);
  assert.equal(installApproved.revision, 1);
  assert.equal(installApproved.state, 'approved');
  assert.equal(installApproved.active_version, null);
  assert.equal(installApproved.versions[VERSION_100]?.installed, false);
  assertRunner(approved, { attached: false, authorized: false }, 'approve');

  const enabled = await enableInstall(FIXTURE_ID, VERSION_100, installApproved.revision);
  assert.equal(enabled.mode, 'plugin_install_lifecycle');
  let installRecord = enabled.install;
  assert.equal(installRecord.revision, installApproved.revision + 1);
  assert.equal(installRecord.state, 'enabled');
  assert.equal(installRecord.active_version, VERSION_100);
  assert.equal(installRecord.versions[VERSION_100]?.installed, true);
  assertRunner(enabled, { attached: true, authorized: true }, 'enable 1.0.0');

  // ── 2. Source lock upload + provider account real login/renew ─────────
  const lock = await uploadSourceLock(base, adminToken, fixture.catalogBytes, fixture.toy100, FIXTURE_ID, VERSION_100);
  assert.deepEqual(lock, {
    id: FIXTURE_ID,
    version: VERSION_100,
    target: TARGET,
    catalog_sha256: sha256Hex(fixture.catalogBytes),
    archive_sha256: fixture.toy100Sha,
    archive_bytes: fixture.toy100.length,
  });
  const lockerList = await data('GET', '/api/plugins/package/source-locks');
  const recordedLock = lockerList.locks.find((row) => row.id === FIXTURE_ID && row.version === VERSION_100);
  assert.deepEqual(recordedLock, lock, 'recorded source lock must be listed exactly');
  fixture.lock = lock;

  const channel = await data('POST', '/api/channels', {
    name: 'e2e-plugin-lifecycle-channel',
    channel_type: 'plugin',
    plugin_provider: FIXTURE_PROVIDER,
    status: 'disabled',
    models: [],
  });
  assert.ok(channel.id);
  const beforeRegistrationModels = await data('GET', '/api/plugins/account-catalog');
  const sharedLabel = 'same-label-private-directory';
  const lifecycleAccount = await createProviderAccount(channel.id, 'tenant-lifecycle', undefined, sharedLabel);
  const siblingAccount = await createProviderAccount(channel.id, 'tenant-lifecycle-sibling', undefined, sharedLabel);
  assert.notEqual(lifecycleAccount.id, siblingAccount.id);
  assert.equal(lifecycleAccount.label, sharedLabel);
  assert.equal(siblingAccount.label, sharedLabel);
  assert.equal(lifecycleAccount.status, 'pending_login');
  assert.equal(lifecycleAccount.revision, 1);
  assert.equal(lifecycleAccount.generation, 1);
  assert.equal(lifecycleAccount.credential?.present, false);
  assert.equal(lifecycleAccount.dispatch?.eligible, false);
  assert.equal(lifecycleAccount.provider, FIXTURE_PROVIDER);

  // Adding an account alone makes it visible in the read-only check-in
  // directory, not an executable enrollment or a fabricated receipt.
  const pendingCheckinCounts = fixture.state();
  const pendingCheckinIndex = await data('GET', '/api/plugins/checkins');
  const newlyVisible = pendingCheckinIndex.registry_accounts.filter(row => row.provider_account_id === lifecycleAccount.id);
  assert.deepEqual(newlyVisible, [{
    provider_account_id: lifecycleAccount.id, tenant_id: 'tenant-lifecycle', provider: FIXTURE_PROVIDER,
    plugin_id: FIXTURE_ID, label: sharedLabel, generation: lifecycleAccount.generation, revision: lifecycleAccount.revision,
    status: 'pending_login', binding_state: 'unlinked', checkin_account_id: null,
  }]);
  assert.ok(!pendingCheckinIndex.accounts.some(row => row.account_id === lifecycleAccount.id));
  assertNoSecretLeak(JSON.stringify(newlyVisible), 'new account check-in directory');
  assert.deepEqual(fixture.state(), pendingCheckinCounts, 'directory read must not contact the fixture upstream');

  // Both admin directories must resolve the registry UUID, tenant, provider and
  // current generation, not a same-name sibling or the enrollment UUID. Reads
  // neither create an enrollment nor alter credentials or call the loopback source.
  const assertDirectories = async (account, sibling) => {
    const sourceCounts = fixture.state();
    const checkins = await data('GET', '/api/plugins/checkins');
    const models = await data('GET', '/api/plugins/account-catalog');
    const overview = await data('GET', '/api/plugins/checkins/schedule-plan-overview');
    assert.equal(overview.mode, 'admin_upstream_checkin_schedule_plan_overview');
    assert.equal(overview.customer_checkin_separate, true);
    assert.equal(typeof overview.master_enabled, 'boolean');
    const overviewPlugin = overview.plugins.find(row => row.plugin_id === FIXTURE_ID);
    assert.ok(overviewPlugin, 'every registered plugin must appear in plan overview');
    assertNoSecretLeak(JSON.stringify(overview), 'read-only plan overview');
    for (const current of [account, sibling]) {
      const enrollment = current.pre_enroll_account_id ?? null;
      const common = {
        provider_account_id: current.id, tenant_id: current.tenant_id, provider: FIXTURE_PROVIDER,
        plugin_id: FIXTURE_ID, label: sharedLabel, generation: current.generation, revision: current.revision,
        status: current.status, binding_state: enrollment ? 'linked' : 'unlinked',
      };
      assert.deepEqual(checkins.registry_accounts.filter(row => row.provider_account_id === current.id),
        [{ ...common, checkin_account_id: enrollment }]);
      assert.deepEqual(models.registry_accounts.filter(row => row.provider_account_id === current.id),
        [{ ...common, catalog_account_id: enrollment }]);
      assert.ok(!checkins.accounts.some(row => row.account_id === current.id));
      assert.ok(!models.accounts.some(row => row.account_id === current.id));
      const plannedRows = overviewPlugin.groups.flatMap(group => group.accounts
        .filter(row => row.registry_account?.provider_account_id === current.id)
        .map(row => ({ group, row })));
      assert.equal(plannedRows.length, 1, 'each registry account must appear exactly once in the plan overview');
      assert.equal(plannedRows[0].row.registry_account.tenant_id, current.tenant_id);
      assert.equal(plannedRows[0].row.registry_account.generation, current.generation);
      assert.equal(plannedRows[0].row.account_id, enrollment);
      assert.equal(plannedRows[0].group.kind, enrollment ? 'not_configured' : 'not_linked');
      assert.equal(plannedRows[0].row.plan_revision, enrollment ? 0 : null);
      const modelRows = models.accounts.filter(row => row.provider_account_id === current.id);
      if (enrollment) {
        assert.notEqual(enrollment, current.id);
        assert.equal(modelRows.length, 1);
        const row = modelRows[0];
        assert.equal(row.account_id, enrollment);
        assert.equal(row.tenant_id, current.tenant_id);
        assert.equal(row.account_label, sharedLabel);
        assert.deepEqual(row.source_lock, lock);
        assert.equal(row.catalog_revision, 0);
        assert.equal(row.published, false);
        assert.equal(row.route_available, false);
        assert.deepEqual(row.models, []);
        assert.deepEqual(row.staged_models, []);
        assert.deepEqual(row.approved_aliases, []);
        assert.equal(checkins.accounts.filter(row => row.account_id === enrollment).length, 1);
        const checkin = await data('GET', '/api/plugins/checkins/accounts/' + enrollment);
        assert.equal(checkin.account.account_id, enrollment);
        assert.equal(checkin.account.plan.exists, false);
        assert.deepEqual(checkin.history, []);
      } else {
        assert.deepEqual(modelRows, []);
      }
      assert.deepEqual((await data('GET', '/api/plugins/provider-accounts/' + current.id)).account, current);
    }
    assertNoSecretLeak(JSON.stringify(models.registry_accounts), 'model registry directory');
    assertNoSecretLeak(JSON.stringify(checkins.registry_accounts), 'check-in registry directory');
    assert.deepEqual(fixture.state(), sourceCounts, 'directory reads must not contact the loopback source');
    return models;
  };
  const pendingModels = await assertDirectories(lifecycleAccount, siblingAccount);
  assert.equal(pendingModels.accounts.length, beforeRegistrationModels.accounts.length,
    'creating unbound registry accounts must not create pre-enrollments');
  assert.deepEqual(pendingModels.aliases, beforeRegistrationModels.aliases);
  assert.equal(pendingModels.route_version, beforeRegistrationModels.route_version);

  // Real registry + local toy WASM: an abandoned challenge must survive readback,
  // then disappear on cancellation. A late poll must not create a credential.
  const pendingPath = '/api/plugins/provider-accounts/' + lifecycleAccount.id;
  const revisionBody = { expected_revision: lifecycleAccount.revision };
  const challenge = await data('POST', pendingPath + '/login', revisionBody);
  assert.equal(challenge.outcome, 'challenge');
  assert.ok(challenge.session?.id);
  const sessionPath = pendingPath + '/sessions/' + encodeURIComponent(challenge.session.id);
  const beforeCancel = (await data('GET', pendingPath)).account;
  assert.equal(beforeCancel.login_session?.id, challenge.session.id);
  assert.equal(beforeCancel.credential.present, false);
  const staleCancel = await request('POST', sessionPath + '/cancel', { expected_revision: beforeCancel.revision + 1 });
  assert.equal(staleCancel.status, 409);
  assert.equal((await data('GET', pendingPath)).account.login_session?.id, challenge.session.id);
  const cancelled = await data('POST', sessionPath + '/cancel', { expected_revision: beforeCancel.revision });
  assert.equal(cancelled.session.phase, 'cancelled');
  const cancelledAccount = (await data('GET', pendingPath)).account;
  const latePoll = await request('POST', sessionPath + '/step', { expected_revision: cancelledAccount.revision, action: 'poll' });
  assert.equal(latePoll.status, 409);
  assertNoSecretLeak(latePoll.text, 'poll after cancellation');
  const afterCancel = (await data('GET', pendingPath)).account;
  assert.equal(afterCancel.login_session ?? null, null);
  assert.equal(afterCancel.status, 'pending_login');
  assert.equal(afterCancel.credential.present, false);
  assert.equal(afterCancel.dispatch.eligible, false);
  assert.equal(afterCancel.generation, lifecycleAccount.generation);
  // Fresh login uses the persisted revision on the very same account.
  const loggedIn = await loginActive(afterCancel.id, afterCancel.revision, 'provider login');
  assert.equal(loggedIn.id, lifecycleAccount.id);
  const renewed = await renewAccount(loggedIn, 'provider renew');
  assert.equal(renewed.id, lifecycleAccount.id);
  const displayList = await data('GET', '/api/plugins/provider-accounts');
  const sameLabelProfiles = displayList.account_profiles.filter(row =>
    [renewed.id, siblingAccount.id].includes(row.account_id));
  assert.deepEqual(sameLabelProfiles, [{
    account_id: renewed.id, tenant_id: renewed.tenant_id, provider: FIXTURE_PROVIDER,
    revision: renewed.revision, generation: renewed.generation, name: 'Fixture Public Display',
  }]);
  const displayDetail = await data('GET', pendingPath);
  assert.deepEqual(displayDetail.account_profile, sameLabelProfiles[0]);
  const filteredProfiles = await data('GET', '/api/plugins/provider-accounts?q=Public%20Display');
  const selectedProfiles = await data('POST', '/api/plugins/provider-accounts/selection', { q: 'Public Display' });
  assert.ok(filteredProfiles.matched_ids.includes(renewed.id));
  assert.ok(!filteredProfiles.matched_ids.includes(siblingAccount.id));
  assert.deepEqual(selectedProfiles.ids, filteredProfiles.matched_ids);
  assert.deepEqual(displayDetail.account, renewed);
  for (const [indexPath, profileKey] of [
    ['/api/plugins/checkins', 'account_profiles'],
    ['/api/plugins/account-catalog', 'registry_profiles'],
  ]) {
    const displayIndex = await data('GET', indexPath);
    const profiles = displayIndex[profileKey].filter(row => [renewed.id, siblingAccount.id].includes(row.account_id));
    assert.deepEqual(profiles, sameLabelProfiles, 'all menus read the same current account profile; never borrow same-name sibling identity');
    assertNoSecretLeak(JSON.stringify(profiles), 'cross-menu public profile');
  }
  assertNoSecretLeak(JSON.stringify(sameLabelProfiles), 'bound public account display profile');
  const linkPath = `/api/plugins/provider-accounts/${renewed.id}/catalog/link`;
  const staleLink = await request('POST', linkPath, { expected_revision: loggedIn.revision });
  assert.equal(staleLink.status, 409);
  const linked = (await data('POST', linkPath, { expected_revision: renewed.revision })).account;
  assert.equal(linked.id, renewed.id);
  assert.equal(linked.status, renewed.status);
  assert.equal(linked.generation, renewed.generation);
  assert.deepEqual(linked.credential, renewed.credential);
  assert.ok(linked.pre_enroll_account_id);
  assert.ok(linked.revision > renewed.revision);
  const privateCatalog = (await data('GET', `${preEnrollPath}/${linked.pre_enroll_account_id}/catalog`)).catalog;
  assert.equal(privateCatalog.published, false);
  assert.deepEqual(privateCatalog.model_ids, []);
  const duplicateLink = await request('POST', linkPath, { expected_revision: linked.revision });
  assert.equal(duplicateLink.status, 409);
  const linkedModels = await assertDirectories(linked, siblingAccount);
  assert.deepEqual(linkedModels.aliases, pendingModels.aliases, 'private binding must not publish an alias');
  assert.equal(linkedModels.route_version, pendingModels.route_version);
  assert.equal(linkedModels.accounts.length, pendingModels.accounts.length + 1);
  const nextGeneration = await renewAccount(linked, 'linked provider renew');
  assert.equal(nextGeneration.pre_enroll_account_id, linked.pre_enroll_account_id);
  const afterRenewModels = await assertDirectories(nextGeneration, siblingAccount);
  assert.ok(!afterRenewModels.registry_accounts.some(row =>
    row.provider_account_id === linked.id && row.generation === linked.generation),
    'the directory must expose the new credential generation, not a cached prior identity');
  assert.deepEqual(afterRenewModels.aliases, pendingModels.aliases);
  assert.equal(afterRenewModels.route_version, pendingModels.route_version);
  const obsoleteLink = await request('POST', linkPath, { expected_revision: linked.revision });
  assert.equal(obsoleteLink.status, 409);
  await assertDirectories(nextGeneration, siblingAccount);
  log('PASS — 同名跨租户账号联动签到/模型目录，显式 CAS 私有绑定和续期，目录读取未访问测试源且零发布');

  log('PASS — 插件源/校验/批准/启用真实装配 runner，供应账号真实 login 轮询/续期且响应不泄密');

  // ── 3. Pre-enrollment mapping, real models.refresh sync, failure codes ───
  const mappedPre = (await data('POST', preEnrollPath, lock)).account;
  assert.ok(mappedPre.id);
  assert.equal(mappedPre.revision, 1);
  assert.equal(mappedPre.status, 'pre_enrolled');
  assert.equal(mappedPre.runtime_authorized, false);
  for (const missingPair of [
    { pre_enroll_account_id: mappedPre.id },
    { expected_pre_enroll_revision: mappedPre.revision },
  ]) {
    const invalidMapping = await request('POST', '/api/plugins/provider-accounts', {
      channel_id: channel.id, source_lock: fixture.lock, tenant_id: 'tenant-mapped', ...missingPair,
    });
    assert.equal(invalidMapping.status, 400);
  }
  const staleMapping = await request('POST', '/api/plugins/provider-accounts', {
    channel_id: channel.id, source_lock: fixture.lock, tenant_id: 'tenant-mapped',
    pre_enroll_account_id: mappedPre.id, expected_pre_enroll_revision: mappedPre.revision + 1,
  });
  assert.equal(staleMapping.status, 409);
  const mappedProvider = await createProviderAccount(channel.id, 'tenant-mapped', mappedPre);
  assert.equal(mappedProvider.pre_enroll_account_id, mappedPre.id);
  const mappedLoggedIn = await loginActive(mappedProvider.id, mappedProvider.revision, 'mapped provider login');
  assert.equal(mappedLoggedIn.status, 'active');

  const staged = await data('PUT', `${preAccountPath(mappedPre.id)}/catalog`, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 0,
    model_ids: ['staged-before-sync'],
  });
  assert.equal(staged.catalog.catalog_revision, 1);
  assert.equal(staged.catalog.origin, 'manual_staging');
  assert.equal(staged.catalog.state, 'draft');
  assert.deepEqual(staged.catalog.model_ids, ['staged-before-sync']);

  // New contract: only the two revisions are accepted; caller outcomes and
  // plugin/account identity fields are rejected by deny_unknown_fields.
  const syncPath = `${preAccountPath(mappedPre.id)}/catalog/sync`;
  const legacyOutcomeSync = await request('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 1,
    plugin_id: FIXTURE_ID,
    plugin_version: VERSION_100,
    account_id: mappedPre.id,
    outcome: { state: 'synced', model_ids: ['caller-supplied'] },
  });
  assert.equal(legacyOutcomeSync.status, 400, 'caller-supplied sync outcome/identity fields must be rejected');
  const extraPluginSync = await request('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 1,
    plugin_id: FIXTURE_ID,
  });
  assert.equal(extraPluginSync.status, 400);
  const suppliedLock = await request('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 1,
    source_lock: lock,
  });
  assert.equal(suppliedLock.status, 400, 'source lock must come from the pre-enrollment, never the caller');
  const untouched = await data('GET', `${preAccountPath(mappedPre.id)}/catalog`);
  assert.equal(untouched.catalog.catalog_revision, 1);
  assert.deepEqual(untouched.catalog.model_ids, ['staged-before-sync']);

  const lateSync = await request('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 0,
  });
  assert.equal(lateSync.status, 409, 'stale catalog revision must conflict');

  const inspectPath = `${preAccountPath(mappedPre.id)}/catalog/inspect`;
  const inspected = await data('POST', inspectPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 1,
  });
  assert.equal(inspected.inspection.account_id, mappedPre.id);
  assert.equal(inspected.inspection.method, 'models.list');
  assert.equal(inspected.inspection.remote_refresh_verified, false);
  assert.equal(inspected.inspection.catalog_changed, false);
  assert.equal(inspected.inspection.error_code, null);
  assert.deepEqual(inspected.inspection.model_ids, ['deepseek-chat']);
  const afterInspect = await data('GET', `${preAccountPath(mappedPre.id)}/catalog`);
  assert.deepEqual(afterInspect.catalog, untouched.catalog);

  const synced = await data('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: 1,
  });
  const syncedCatalog = synced.catalog;
  assert.equal(syncedCatalog.catalog_revision, 2);
  assert.equal(syncedCatalog.origin, 'plugin_sync');
  assert.equal(syncedCatalog.sync_state, 'fresh');
  assert.equal(syncedCatalog.sync_error, null);
  assert.equal(syncedCatalog.state, 'draft');
  assert.deepEqual(syncedCatalog.model_ids, ['deepseek-chat']);

  // A server-driven model list change resets an approved review to a draft and
  // keeps per-model preflight accurate.
  const resetPre = (await data('POST', preEnrollPath, lock)).account;
  const resetProvider = await createProviderAccount(channel.id, 'tenant-reset', resetPre);
  await loginActive(resetProvider.id, resetProvider.revision, 'reset provider login');
  const resetModels = ['deepseek-chat', 'retired-model'];
  const resetAliases = resetModels.map((model_id) => ({ alias: model_id, model_id }));
  const resetStage = await data('PUT', `${preAccountPath(resetPre.id)}/catalog`, {
    expected_account_revision: resetPre.revision,
    expected_catalog_revision: 0,
    model_ids: resetModels,
  });
  assert.equal(resetStage.catalog.catalog_revision, 1);
  const resetApprove = await data('POST', `${preAccountPath(resetPre.id)}/catalog`, {
    expected_account_revision: resetPre.revision,
    expected_catalog_revision: 1,
    action: 'approve',
    model_ids: resetModels,
    aliases: resetAliases,
    account_id: resetPre.id,
  });
  assert.equal(resetApprove.catalog.catalog_revision, 2);
  assert.equal(resetApprove.catalog.state, 'approved');
  const resetSynced = await data('POST', `${preAccountPath(resetPre.id)}/catalog/refresh`, {
    expected_account_revision: resetPre.revision,
    expected_catalog_revision: 2,
  });
  const resetCatalog = resetSynced.catalog;
  assert.equal(resetCatalog.catalog_revision, 3);
  assert.equal(resetCatalog.origin, 'plugin_sync');
  assert.equal(resetCatalog.sync_state, 'fresh');
  assert.equal(resetCatalog.sync_error, null);
  assert.equal(resetCatalog.state, 'draft');
  assert.deepEqual(resetCatalog.model_ids, ['deepseek-chat']);
  assert.equal(resetCatalog.published, false);
  assert.equal(resetCatalog.route_eligible, false);
  assert.deepEqual(resetCatalog.route_preflight, [
    { model_id: 'deepseek-chat', route_eligible: false, reason: 'model_not_approved' },
  ]);
  assert.deepEqual(resetCatalog.publication_blockers, ['model_not_approved']);

  const unmappedPre = (await data('POST', preEnrollPath, lock)).account;
  const unmappedSync = await data('POST', `${preAccountPath(unmappedPre.id)}/catalog/sync`, {
    expected_account_revision: unmappedPre.revision,
    expected_catalog_revision: 0,
  });
  const unmappedCatalog = unmappedSync.catalog;
  assert.equal(unmappedCatalog.origin, 'plugin_sync');
  assert.equal(unmappedCatalog.sync_state, 'stale');
  assert.equal(unmappedCatalog.sync_error, 'account_unavailable');
  assert.equal(unmappedCatalog.catalog_revision, 1);
  assert.deepEqual(unmappedCatalog.model_ids, []);

  // ── 4. Real check-in API on the pre-enrollment account ────────────────
  const checkinList = await data('GET', '/api/plugins/checkins');
  assert.equal(checkinList.mode, 'admin_upstream_checkin');
  assert.equal(checkinList.customer_checkin_separate, true);
  assert.equal(checkinList.auto_checkin_default, false);
  assert.notEqual(mappedLoggedIn.id, mappedPre.id);
  assert.deepEqual(checkinList.registry_accounts.filter(row => row.provider_account_id === mappedLoggedIn.id), [{
    provider_account_id: mappedLoggedIn.id, tenant_id: 'tenant-mapped', provider: FIXTURE_PROVIDER,
    plugin_id: FIXTURE_ID, label: null, generation: mappedLoggedIn.generation, revision: mappedLoggedIn.revision,
    status: 'active', binding_state: 'linked', checkin_account_id: mappedPre.id,
  }]);
  assert.ok(!checkinList.accounts.some(row => row.account_id === mappedLoggedIn.id));
  assertNoSecretLeak(JSON.stringify(checkinList.registry_accounts), 'active account check-in directory');
  const initialView = checkinList.accounts.find((row) => row.account_id === mappedPre.id);
  assert.ok(initialView, 'check-in list must include the pre-enrolled account');
  assert.equal(initialView.plugin_id, FIXTURE_ID);
  assert.equal(initialView.plugin_version, VERSION_100);
  assert.equal(initialView.package_digest, lock.archive_sha256);
  assert.equal(initialView.account_active, true);
  assert.equal(initialView.plan.exists, false);
  assert.equal(initialView.plan.revision, 0);

  const initialDetail = await data('GET', `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}`);
  assert.equal(initialDetail.account.account_id, mappedPre.id);
  assert.ok(Array.isArray(initialDetail.history));

  const unsupportedCapability = await data('PUT',
    `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/capability`, {
      expected_account_revision: mappedPre.revision,
      declared_checkin: false,
      declared_claims: true,
    });
  assert.equal(unsupportedCapability.account.capability.state, 'unsupported');
  assert.equal(unsupportedCapability.account.capability.reason, 'claims_only_not_checkin');
  const activityPath = `/api/plugins/checkins/accounts/${mappedPre.id}/activity-capability`;
  const beforeActivityLookup = await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}`);
  const activity = await data('GET', activityPath);
  assert.equal(activity.account_id, mappedPre.id);
  assert.equal(activity.account_active, true);
  assert.equal(activity.plugin_id, FIXTURE_ID);
  assert.equal(activity.archive_sha256, lock.archive_sha256);
  assert.equal(activity.evidence, 'unreviewed_release', 'generic claims flag is not a provider activity description');
  assert.equal(activity.reference, null);
  assert.equal(activity.runtime_verified, false);
  assert.equal(activity.manual_reward_claim_supported, false);
  assert.equal(activity.scheduled_reward_claim_supported, false);
  assert.deepEqual(activity.actions.daily, {
    manual_preview: 'claims_only_not_checkin',
    capability_evidence: 'admin_recorded',
    schedule_configuration: 'not_available',
  });
  assert.deepEqual(activity.actions.independent_activity, {
    reference_evidence: 'not_observed', execution: 'not_implemented',
  });
  assert.deepEqual(activity.actions.reward_claim, { manual: 'not_implemented', schedule: 'not_implemented' });
  assert.equal(activity.customer_checkin_separate, true);
  assert.equal((await request('POST', activityPath, {})).status, 405, 'no reward action endpoint');
  assert.deepEqual(await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}`), beforeActivityLookup);
  const blockedAuto = await request('PUT',
    `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/schedule`, {
      expected_account_revision: mappedPre.revision,
      expected_plan_revision: 0,
      cron: '59 23 31 12 *',
      timezone: 'UTC',
      auto_enabled: true,
    });
  assert.equal(blockedAuto.status, 409, 'auto check-in must be refused while capability is unsupported');

  const supportedCapability = await data('PUT',
    `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/capability`, {
      expected_account_revision: mappedPre.revision,
      declared_checkin: true,
      declared_claims: true,
    });
  assert.equal(supportedCapability.account.capability.state, 'supported');
  assert.equal(supportedCapability.account.capability.reason, 'provider_declares_checkin');
  assert.equal(supportedCapability.account.capability.method, 'checkin.claim');

  const previewPath = '/api/plugins/checkins/batch/preview';
  const batchPath = '/api/plugins/checkins/batch/run';
  const selected = { account_id: mappedPre.id, excluded: false };
  const excluded = { account_id: unmappedPre.id, excluded: true };
  const preview = () => data('POST', previewPath, { accounts: [selected, excluded] });
  const batch = (fence) => data('POST', batchPath, { accounts: [{ ...selected, fence }, excluded] });
  const beforePreview = await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}`);
  const early = await preview();
  assert.equal(early.results[0].outcome, 'eligible');
  assert.equal(early.results[1].outcome, 'excluded');
  assert.equal(early.results[1].fence, null);
  assert.deepEqual(await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}`), beforePreview,
    'preview must not spend a slot, change history, enable a plan or run a provider');
  assert.equal((await request('POST', previewPath, { accounts: [selected, selected] })).status, 400);

  const schedulePath = `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/schedule`;
  const scheduleOn = await data('PUT', schedulePath, {
    expected_account_revision: mappedPre.revision,
    expected_plan_revision: 0,
    cron: '59 23 31 12 *',
    timezone: 'UTC',
    auto_enabled: true,
  });
  assert.equal(scheduleOn.account.plan.exists, true);
  assert.equal(scheduleOn.account.plan.auto_enabled, true);
  assert.equal(scheduleOn.account.plan.revision, 1);
  assert.equal(scheduleOn.account.plan.cron, '59 23 31 12 *');
  assert.equal(scheduleOn.account.plan.timezone, 'UTC');
  const staleSchedule = await request('PUT', schedulePath, {
    expected_account_revision: mappedPre.revision,
    expected_plan_revision: 0,
    cron: '59 23 31 12 *',
    timezone: 'UTC',
    auto_enabled: false,
  });
  assert.equal(staleSchedule.status, 409, 'stale plan revision must conflict');
  const cronAction = await data('GET', activityPath);
  assert.equal(cronAction.actions.daily.manual_preview, 'eligible');
  assert.equal(cronAction.actions.daily.schedule_configuration, 'legacy_cron_enabled');
  assert.equal(cronAction.runtime_verified, false, 'previewability is not proof of provider success');
  assert.equal(cronAction.actions.reward_claim.schedule, 'not_implemented');
  const scheduleOff = await data('PUT', schedulePath, {
    expected_account_revision: mappedPre.revision,
    expected_plan_revision: 1,
    cron: '59 23 31 12 *',
    timezone: 'UTC',
    auto_enabled: false,
  });
  assert.equal(scheduleOff.account.plan.auto_enabled, false);
  assert.equal(scheduleOff.account.plan.revision, 2);
  assert.equal(scheduleOff.account.plan.exists, true);

  const runPath = `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/run`;
  const staleBatch = await batch(early.results[0].fence);
  assert.deepEqual(staleBatch.results.map(x => x.outcome), ['stale_preview', 'excluded']);
  const fresh = await preview();
  const fence = fresh.results[0].fence;
  assert.equal(fence.plan_revision, 2);
  const yesterday = await batch({ ...fence, occurrence_day: '2000-01-01' });
  assert.equal(yesterday.results[0].outcome, 'stale_preview');
  const invalid = await request('POST', batchPath, {
    accounts: [{ ...selected, fence }, { account_id: unmappedPre.id, excluded: false }],
  });
  assert.equal(invalid.status, 400, 'reject the entire malformed selection before dispatching any row');
  const beforeDispatch = await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}`);
  assert.equal(beforeDispatch.account.latest, null);
  const simultaneous = await Promise.all([batch(fence), batch(fence)]);
  for (const result of simultaneous) {
    assert.deepEqual(result.results.map(x => x.account_id), [mappedPre.id, unmappedPre.id]);
    assert.equal(result.results[1].outcome, 'excluded');
  }
  const outcomes = simultaneous.map(x => x.results[0]);
  assert.deepEqual(outcomes.map(x => x.outcome).sort(), ['already_claimed', 'confirmed']);
  const manualRun = outcomes.find(x => x.outcome === 'confirmed');
  const executedAction = await data('GET', activityPath);
  assert.equal(executedAction.actions.daily.manual_preview, 'already_claimed');
  assert.equal(executedAction.actions.daily.schedule_configuration, 'configured_disabled');
  assert.equal(executedAction.actions.reward_claim.manual, 'not_implemented');
  const spent = await preview();
  assert.equal(spent.results[0].outcome, 'already_claimed');
  assert.equal(spent.results[0].fence, null);
  assert.equal(manualRun.account_id, mappedPre.id);
  assert.equal(manualRun.outcome, 'confirmed');
  assert.equal(manualRun.checked_in, true);
  assert.equal(manualRun.reason, null);
  assert.equal(manualRun.capability?.state, 'supported');
  assert.equal(manualRun.occurrence?.status, 'confirmed');
  assert.equal(manualRun.occurrence?.trigger, 'manual');
  const duplicateRun = await data('POST', runPath, { expected_account_revision: mappedPre.revision });
  assert.equal(duplicateRun.outcome, 'already_claimed');
  assert.equal(duplicateRun.checked_in, true);
  assert.equal(duplicateRun.reason, 'same_day_already_claimed');

  const detailAfterRun = await data('GET', `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}`);
  assert.equal(detailAfterRun.account.latest?.status, 'confirmed');
  assert.equal(detailAfterRun.history.filter((event) => event.outcome === 'confirmed').length, 1);
  assert.equal(detailAfterRun.history.filter((event) => event.outcome === 'dispatched').length, 1);
  assert.ok(detailAfterRun.history.some((event) => event.outcome === 'already_claimed'));
  const history = await data('GET',
    `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/history?limit=50`);
  assert.ok(history.history.length >= 2);
  assert.ok(history.history.some((event) => event.outcome === 'confirmed'));
  // The service, not the browser, merges retained account histories. An unmapped
  // second account can have a configuration event without executing the provider.
  await data('PUT', `/api/plugins/checkins/accounts/${unmappedPre.id}/capability`, {
    expected_account_revision: unmappedPre.revision, declared_checkin: false, declared_claims: true,
  });
  const historyIndex = '/api/plugins/checkins/history';
  const historyFilter = { plugin_id: FIXTURE_ID, source: 'configuration', outcome: 'capability_recorded' };
  const readPage = (args) => data('GET', `${historyIndex}?${new URLSearchParams(args)}`);
  const unpaged = await readPage(historyFilter);
  assert.equal(unpaged.matched_count, unpaged.events.length);
  const pageKeys = (rows) => rows.map(({ account_id, event }) => `${account_id}:${event.seq}`);
  assert.ok(unpaged.events.some(e => e.account_id === mappedPre.id));
  assert.ok(unpaged.events.some(e => e.account_id === unmappedPre.id));
  assert.ok(unpaged.events.every(e => e.current_plugin_id === FIXTURE_ID && e.event.outcome === 'capability_recorded'));
  const traversed = [];
  let cursor = {};
  for (let i = 0; i <= unpaged.events.length; i++) {
    const page = await readPage({ ...historyFilter, limit: 1, ...cursor });
    assert.equal(page.events.length, 1);
    assert.equal(page.matched_count, unpaged.matched_count, 'total is counted before cursor');
    traversed.push(...pageKeys(page.events));
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  assert.deepEqual(traversed, pageKeys(unpaged.events), 'a tie on time must not drop or repeat events');
  // Keyword matching precedes bounded pagination. The matching account need not
  // be either the newest unfiltered row or the currently loaded account page.
  const olderId = unpaged.events.find(e => e.account_id !== unpaged.events[0].account_id).account_id;
  const byId = await readPage({ ...historyFilter, keyword: olderId.toUpperCase(), limit: 1 });
  assert.equal(byId.events.length, 1);
  assert.equal(byId.events[0].account_id, olderId);
  assert.equal(byId.matched_count, unpaged.events.filter(e=>e.account_id===olderId).length);
  const otherId = olderId === mappedPre.id ? unmappedPre.id : mappedPre.id;
  assert.equal((await readPage({ ...historyFilter, account_id: otherId, keyword: olderId })).events.length, 0);
  const localized = await readPage({ ...historyFilter, keyword: '能力声明', keyword_outcomes: 'capability_recorded', limit: 1 });
  assert.deepEqual(pageKeys(localized.events), pageKeys(unpaged.events.slice(0, 1)));
  assert.ok(localized.next_cursor);
  const nextLocalized = await readPage({ ...historyFilter, keyword: '能力声明', keyword_outcomes: 'capability_recorded', limit: 1, ...localized.next_cursor });
  assert.deepEqual(pageKeys(nextLocalized.events), pageKeys(unpaged.events.slice(1, 2)));
  assert.equal((await readPage({ ...historyFilter, keyword: '%_' })).events.length, 0, 'wildcards stay literal');
  assert.equal((await request('GET', `${historyIndex}?keyword=${'x'.repeat(129)}`)).status, 400);
  assert.equal((await request('GET', `${historyIndex}?keyword_outcomes=confirmed`)).status, 400);
  const manualOnly = await readPage({ account_id: mappedPre.id, source: 'manual', outcome: 'confirmed' });
  assert.equal(manualOnly.events.length, 1);
  assert.equal(manualOnly.events[0].account_id, mappedPre.id);
  assert.equal(manualOnly.next_cursor, null);
  assert.equal(manualOnly.matched_count, 1);
  const duplicateHistory = await readPage({ account_id: mappedPre.id, outcome: 'already_claimed' });
  assert.ok(duplicateHistory.events.length > 0);
  assert.ok(duplicateHistory.events.every(e=>e.reason_code==='same_day_already_claimed'));
  assert.equal((await readPage({ account_id: unmappedPre.id, source: 'manual' })).events.length, 0);
  assert.equal((await request('GET', `${historyIndex}?before_seq=1`)).status, 400);
  assert.equal((await request('GET', `${historyIndex}?limit=101`)).status, 400);
  const afterHistoryReads = await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}/history?limit=50`);
  assert.deepEqual(afterHistoryReads, history, 'history reads must not dispatch or write events');

  const verifyWithoutPending = await request('POST',
    `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/verify`, {
      expected_account_revision: mappedPre.revision,
    });
  assert.equal(verifyWithoutPending.status, 404,
    'verify must not fabricate success for an already confirmed occurrence');
  log('PASS — 来源锁、映射账号 models.refresh 同步/无映射失败固定码、签到能力/计划/手动去重/历史');

  const windowPath = `/api/plugins/checkins/accounts/${mappedPre.id}/calendar-window`;
  const windowBody = {
    expected_account_revision: mappedPre.revision, expected_plan_revision: scheduleOff.account.plan.revision,
    enabled: true, timezone: 'Asia/Shanghai', window: { start_minute: 0, end_minute: 1439 },
  };
  assert.equal((await data('GET', windowPath)).status, 'no_current_window');
  const savedWindow = await data('PUT', windowPath, windowBody);
  assert.equal(savedWindow.status, 'planned');
  assert.equal(savedWindow.catch_up, false);
  assert.equal(savedWindow.rolling_windows_supported, false);
  const windowActions = await data('GET', activityPath);
  assert.equal(windowActions.actions.daily.schedule_configuration, 'calendar_window_enabled');
  assert.equal(windowActions.actions.reward_claim.schedule, 'not_implemented');
  assert.ok(savedWindow.calendar.next.at_utc_ms > Date.now(), 'never ask a provider to catch up an elapsed window');
  assert.deepEqual((await data('GET', windowPath)).calendar.next, savedWindow.calendar.next, 'reading the page must not redraw the planned minute');
  assert.equal((await request('PUT', windowPath, windowBody)).status, 409);
  const canceledWindow = await data('PUT', windowPath, {
    ...windowBody, enabled: false, expected_plan_revision: savedWindow.calendar.plan_revision,
  });
  assert.equal(canceledWindow.status, 'disabled');
  assert.equal(canceledWindow.calendar.next, null);
  assert.equal((await data('GET', activityPath)).actions.daily.schedule_configuration, 'configured_disabled');
  assert.equal((await data('GET', windowPath)).calendar.next, null);
  assert.equal((await request('PUT', windowPath, windowBody)).status, 409, 'stale client must not recreate a canceled window');
  const afterWindow = await data('GET', `/api/plugins/checkins/accounts/${mappedPre.id}/history?limit=50`);
  assert.equal(afterWindow.history.filter(e => e.outcome === 'dispatched').length, 1);

  // ── 5. Disable/enable fence, upgrade, rollback, uninstall ────────────
  const gateAccount = await createProviderAccount(channel.id, 'tenant-gate');
  assert.equal(gateAccount.status, 'pending_login');

  const disabled = await disableInstall(FIXTURE_ID, installRecord.revision);
  installRecord = disabled.install;
  assert.equal(installRecord.state, 'disabled');
  assert.equal(installRecord.active_version, VERSION_100);
  assertRunner(disabled, { attached: true, authorized: false }, 'disable 1.0.0');
  const blockedLogin = await request('POST', `/api/plugins/provider-accounts/${gateAccount.id}/login`, {
    expected_revision: gateAccount.revision,
  });
  assert.equal(blockedLogin.status, 409, 'disabled runner must fail closed for new logins');
  assert.deepEqual(blockedLogin.body?.blockers, ['plugin_login_failed']);
  assert.equal(blockedLogin.body?.plugin_error_code, 'not_ready');
  assertNoSecretLeak(blockedLogin.text, 'disabled login');

  const reenabled = await enableInstall(FIXTURE_ID, VERSION_100, installRecord.revision);
  installRecord = reenabled.install;
  assert.equal(installRecord.state, 'enabled');
  assert.equal(installRecord.active_version, VERSION_100);
  assertRunner(reenabled, { attached: true, authorized: true }, 're-enable 1.0.0');
  const gateActive = await loginActive(gateAccount.id, gateAccount.revision, 'login after re-enable');

  const unavailable = await request('POST', `${sourcePath(SOURCE_ID)}/verify`, {
    plugin_id: FIXTURE_ID, version: VERSION_101, expected_source_revision: source.revision,
    expected_snapshot_revision: snapshot.revision,
  });
  assert.equal(unavailable.status, 422);
  assert.equal(fixture.state().fixture101, 0, 'unlisted version must not download');
  fixture.publishNextVersion();
  const futureSource = (await data('POST', `${sourcePath(SOURCE_ID)}/refresh`, {
    expected_revision: source.revision,
  })).source;
  assert.equal(futureSource.revision, source.revision, 'publication does not reconfigure the source');
  assert.equal(futureSource.snapshot.revision, snapshot.revision + 1);
  assert.ok(futureSource.snapshot.entries.find((row) => row.id === FIXTURE_ID)
    ?.releases.some((release) => release.version === VERSION_101));
  assert.equal(fixture.state().fixture101, 0, 'refresh is metadata-only');
  const preview101 = (await verifyRelease(
    SOURCE_ID, futureSource, futureSource.snapshot, FIXTURE_ID, VERSION_101,
  )).preview;
  assert.equal(preview101.plugin_id, FIXTURE_ID);
  assert.equal(preview101.version, VERSION_101);
  assert.equal(preview101.digest_state, 'matched');
  assert.equal(preview101.signature_state, 'verified');
  assert.equal(preview101.verification_state, 'verified');
  assert.equal(preview101.module_digest_state, 'matched_catalog');
  assert.equal(preview101.archive_sha256, fixture.toy101Sha);
  assert.equal(preview101.archive_bytes, fixture.toy101.length);
  assert.ok(fixture.state().fixture101 >= 1, 'verify 1.0.1 must fetch from the loopback source');

  const approved101 = await approveInstall(
    FIXTURE_ID, SOURCE_ID, VERSION_101, installRecord.revision, preview101.preview_revision,
  );
  assert.equal(approved101.install.revision, installRecord.revision + 1);
  assert.equal(approved101.install.state, 'enabled');
  assert.equal(approved101.install.active_version, VERSION_100);
  assert.equal(approved101.install.versions[VERSION_101]?.installed, false);
  assertRunner(approved101, { attached: true, authorized: true }, 'approve 1.0.1');
  installRecord = approved101.install;

  const upgraded = await upgradeInstall(FIXTURE_ID, VERSION_101, installRecord.revision);
  installRecord = upgraded.install;
  assert.equal(installRecord.state, 'enabled');
  assert.equal(installRecord.active_version, VERSION_101);
  assert.equal(installRecord.versions[VERSION_101]?.installed, true);
  assertRunner(upgraded, { attached: true, authorized: true }, 'upgrade 1.0.1');

  const rolledBack = await rollbackInstall(FIXTURE_ID, VERSION_100, installRecord.revision);
  installRecord = rolledBack.install;
  assert.equal(installRecord.state, 'enabled');
  assert.equal(installRecord.active_version, VERSION_100);
  assertRunner(rolledBack, { attached: true, authorized: true }, 'rollback 1.0.0');
  const gateRenewed = await renewAccount(gateActive, 'renew after rollback');
  assert.equal(gateRenewed.id, gateAccount.id);

  // ── 5b. Automatic maintenance: pluginCatalogCheck refreshes snapshots and
  // reports a verified same-source update without upgrading anything.
  const scheduled = await data('GET', '/api/scheduled-tasks');
  const catalogTask = scheduled.tasks.find((task) => task.id === 'pluginCatalogCheck');
  assert.ok(catalogTask, 'pluginCatalogCheck task must be registered');
  assert.equal(catalogTask.runner, 'backend');
  assert.equal(catalogTask.autoUpdate, false, 'automatic upgrade defaults to off');
  const autoUpdateEnabled = await data('PATCH', '/api/scheduled-tasks/pluginCatalogCheck', { autoUpdate: true });
  assert.equal(autoUpdateEnabled.autoUpdate, true, 'autoUpdate=true must persist and be reported back');
  const autoUpdateDisabled = await data('PATCH', '/api/scheduled-tasks/pluginCatalogCheck', { autoUpdate: false });
  assert.equal(autoUpdateDisabled.autoUpdate, false, 'autoUpdate must be turned off again');
  const launched = await data('POST', '/api/maintenance/run/pluginCatalogCheck');
  assert.equal(launched.taskId, 'pluginCatalogCheck');
  let maintenanceDetail = launched;
  const maintenanceDeadline = Date.now() + 30_000;
  while (maintenanceDetail.status === 'running' && Date.now() < maintenanceDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    maintenanceDetail = await data('GET',
      `/api/maintenance/records/${encodeURIComponent(maintenanceDetail.id)}`);
  }
  assert.notEqual(maintenanceDetail.status, 'running', 'pluginCatalogCheck must finish');
  const sourceItem = maintenanceDetail.results.find((item) => item.provider === SOURCE_ID);
  assert.equal(sourceItem?.status, 'refreshed', 'maintenance must refresh the configured source snapshot');
  const updateItem = maintenanceDetail.results.find((item) => item.provider === FIXTURE_ID);
  assert.ok(updateItem, 'installed plugin assessment row must be present');
  assert.equal(updateItem.status, 'skipped', 'update discovery is informational, never an upgrade result');
  assert.equal(updateItem.changeLabel, `可更新 ${VERSION_101}`);
  assert.equal(updateItem.currentVersion, VERSION_100);
  assert.equal(updateItem.latestVersion, VERSION_101);
  assert.match(updateItem.message ?? '', /未自动升级/);
  const failedRows = maintenanceDetail.results.filter((item) => item.status === 'failed').length;
  assert.equal(maintenanceDetail.metadata?.status, failedRows > 0 ? 'failed' : 'refreshed');
  assert.match(maintenanceDetail.metadata?.message ?? '', /已刷新 \d+ 个目录源/);
  assert.match(maintenanceDetail.metadata?.message ?? '', /可更新 1 个/);
  const afterMaintenance = await data('GET', '/api/plugins/installs');
  const maintained = afterMaintenance.installs.find((row) => row.plugin_id === FIXTURE_ID);
  assert.equal(maintained?.state, 'enabled');
  assert.equal(maintained?.active_version, VERSION_100,
    'maintenance check must not change the active installed version');
  assert.equal(maintained?.updatable, true);
  assert.equal(maintained?.update_status, 'updatable');
  assert.equal(maintained?.update?.candidate_version, VERSION_101);
  const disabledTask = await data('PATCH', '/api/scheduled-tasks/pluginCatalogCheck', { enabled: false });
  assert.equal(disabledTask.enabled, false);
  assert.equal(disabledTask.autoUpdate, false, 'automatic upgrade stays off for the default fixture run');
  log('PASS — pluginCatalogCheck 刷新目录快照、报告可更新且默认不自动升级（autoUpdate 开关持久化）');

  // ── 5c. installedScriptCheck reads the real plugin-center script inventory
  // (script_inventory bridge): never 「未接入」 on a sqlite-kv build, never
  // fabricated rows; empty registry → one skipped 「无已安装脚本」 row.
  const scriptTask = scheduled.tasks.find((task) => task.id === 'installedScriptCheck');
  assert.ok(scriptTask, 'installedScriptCheck task must be registered');
  assert.equal(scriptTask.runner, 'backend');
  const scriptLaunched = await data('POST', '/api/maintenance/run/installedScriptCheck');
  assert.equal(scriptLaunched.taskId, 'installedScriptCheck');
  let scriptDetail = scriptLaunched;
  const scriptDeadline = Date.now() + 30_000;
  while (scriptDetail.status === 'running' && Date.now() < scriptDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    scriptDetail = await data('GET',
      `/api/maintenance/records/${encodeURIComponent(scriptDetail.id)}`);
  }
  assert.notEqual(scriptDetail.status, 'running', 'installedScriptCheck must finish');
  assert.ok(Array.isArray(scriptDetail.results) && scriptDetail.results.length >= 1,
    'installedScriptCheck must always report at least one explicit row');
  assert.notEqual(scriptDetail.results[0].changeLabel, '未接入',
    'script inventory bridge must be active on a sqlite-kv build');
  for (const item of scriptDetail.results) {
    assert.ok(item.provider, 'each script row names the script id or registry');
    assert.ok(['skipped', 'failed'].includes(item.status), 'never auto-upgrades (no refreshed rows)');
    assert.ok(item.changeLabel, 'each row carries an explicit conclusion label');
  }
  const emptyScripts = scriptDetail.results.length === 1
    && scriptDetail.results[0].changeLabel === '无已安装脚本';
  if (emptyScripts) {
    assert.equal(scriptDetail.status, 'skipped', 'no installed scripts is skipped, not completed');
  } else {
    for (const item of scriptDetail.results) {
      assert.ok(item.currentVersion, 'real script row carries the installed version');
    }
  }
  log('PASS — installedScriptCheck 读取真实脚本安装清单并逐条评估（空注册表=无已安装脚本，不伪造）');

  const uninstalled = await uninstallPlugin(FIXTURE_ID, installRecord.revision);
  installRecord = uninstalled.install;
  assert.equal(installRecord.state, 'uninstalled');
  assert.equal(installRecord.active_version, null);
  assert.deepEqual(installRecord.versions, {});
  assertRunner(uninstalled, { attached: false, authorized: false }, 'uninstall');
  const installs = await data('GET', '/api/plugins/installs');
  assert.equal(installs.installs.find((row) => row.plugin_id === FIXTURE_ID)?.state, 'uninstalled');

  // After uninstall: mapped sync records the fixed runner_unavailable code and
  // a fresh login fails closed.
  const noRunnerSync = await data('POST', syncPath, {
    expected_account_revision: mappedPre.revision,
    expected_catalog_revision: syncedCatalog.catalog_revision,
  });
  const noRunnerCatalog = noRunnerSync.catalog;
  assert.equal(noRunnerCatalog.catalog_revision, syncedCatalog.catalog_revision + 1);
  assert.equal(noRunnerCatalog.origin, 'plugin_sync');
  assert.equal(noRunnerCatalog.sync_state, 'stale');
  assert.equal(noRunnerCatalog.sync_error, 'runner_unavailable');
  assert.deepEqual(noRunnerCatalog.model_ids, ['deepseek-chat']);
  const afterUninstallAccount = await createProviderAccount(channel.id, 'tenant-after-uninstall');
  const afterUninstallLogin = await request('POST',
    `/api/plugins/provider-accounts/${afterUninstallAccount.id}/login`, {
      expected_revision: afterUninstallAccount.revision,
    });
  assert.equal(afterUninstallLogin.status, 409);
  assert.deepEqual(afterUninstallLogin.body?.blockers, ['plugin_login_failed']);
  assert.equal(afterUninstallLogin.body?.plugin_error_code, 'not_ready');
  assertNoSecretLeak(afterUninstallLogin.text, 'login after uninstall');
  log('PASS — 动态插件身份、新发布签名下载、显式升级/回滚与卸载 fail-closed');

  // Source removal is separate from uninstall: snapshots/previews go away,
  // the audit trail keeps the event, and a removed source is NotFound.
  const removedSource = await data('DELETE', sourcePath(SOURCE_ID), {
    expected_revision: futureSource.revision,
  });
  assert.equal(removedSource.removed, true);
  assert.equal(removedSource.source.id, SOURCE_ID);
  assert.equal(removedSource.source.snapshot, undefined);
  assert.ok(!(await data('GET', '/api/plugins/sources')).sources.some((row) => row.id === SOURCE_ID));
  const removeAgain = await request('DELETE', sourcePath(SOURCE_ID), {
    expected_revision: futureSource.revision,
  });
  assert.equal(removeAgain.status, 404);

  // ── 6. Optional pinned AtomCode original ZIP install lifecycle ────────
  if (fixture.original) {
    const originalUrl = `${fixture.url}/catalog.json`;
    const savedOriginal = await data('PUT', sourcePath(ORIGINAL_SOURCE_ID), {
      url: originalUrl, trusted_keys: [fixture.original.trustedKey], expected_revision: 0,
    });
    assert.equal(savedOriginal.source.revision, 1);
    const refreshedOriginal = await data('POST', `${sourcePath(ORIGINAL_SOURCE_ID)}/refresh`, {
      expected_revision: savedOriginal.source.revision,
    });
    const originalSource = refreshedOriginal.source;
    const originalSnapshot = originalSource.snapshot;
    assert.ok(originalSnapshot?.entries.some((entry) => entry.id === ATOMCODE_ID &&
      entry.releases?.some((release) => release.version === ATOMCODE_VERSION)));
    const originalVerify = await verifyRelease(
      ORIGINAL_SOURCE_ID, originalSource, originalSnapshot, ATOMCODE_ID, ATOMCODE_VERSION,
    );
    const originalPreview = originalVerify.preview;
    assert.equal(originalPreview.plugin_id, ATOMCODE_ID);
    assert.equal(originalPreview.version, ATOMCODE_VERSION);
    assert.equal(originalPreview.package_kind, 'provider_wasm');
    assert.equal(originalPreview.category, 'agent');
    assert.equal(originalPreview.digest_state, 'matched');
    assert.equal(originalPreview.archive_sha256, ATOMCODE_SHA256);
    assert.equal(originalPreview.archive_bytes, fixture.original.size);
    assert.equal(originalPreview.signature_state, 'verified');
    assert.equal(originalPreview.verification_state, 'verified');
    assert.equal(originalPreview.permissions?.requires?.length, 18, 'AtomCode manifest declares 18 capabilities');
    assert.equal(originalPreview.permissions?.origins?.length, 4, 'AtomCode manifest declares 4 origins');
    assert.equal(originalPreview.permissions?.memory_mib, 64);
    assert.equal(originalPreview.permissions?.concurrency, 8);
    assert.ok(fixture.state().atomcode >= 1, 'AtomCode verify must fetch the pinned ZIP from loopback');

    const originalApproved = await approveInstall(
      ATOMCODE_ID, ORIGINAL_SOURCE_ID, ATOMCODE_VERSION, 0, originalPreview.preview_revision,
    );
    assert.equal(originalApproved.install.state, 'approved');
    assert.equal(originalApproved.install.active_version, null);
    assertRunner(originalApproved, { attached: false, authorized: false }, 'approve AtomCode');
    let originalInstall = originalApproved.install;
    const originalEnabled = await enableInstall(ATOMCODE_ID, ATOMCODE_VERSION, originalInstall.revision);
    originalInstall = originalEnabled.install;
    assert.equal(originalInstall.state, 'enabled');
    assert.equal(originalInstall.active_version, ATOMCODE_VERSION);
    assertRunner(originalEnabled, { attached: true, authorized: true }, 'enable AtomCode');
    const originalDisabled = await disableInstall(ATOMCODE_ID, originalInstall.revision);
    originalInstall = originalDisabled.install;
    assert.equal(originalInstall.state, 'disabled');
    assertRunner(originalDisabled, { attached: true, authorized: false }, 'disable AtomCode');
    const originalReenabled = await enableInstall(ATOMCODE_ID, ATOMCODE_VERSION, originalInstall.revision);
    originalInstall = originalReenabled.install;
    assert.equal(originalInstall.state, 'enabled');
    assertRunner(originalReenabled, { attached: true, authorized: true }, 're-enable AtomCode');
    const originalUninstalled = await uninstallPlugin(ATOMCODE_ID, originalInstall.revision);
    assert.equal(originalUninstalled.install.state, 'uninstalled');
    assert.equal(originalUninstalled.install.active_version, null);
    assertRunner(originalUninstalled, { attached: false, authorized: false }, 'uninstall AtomCode');
    log('PASS — 真实 AtomCode 原包（固定 SHA-256）经源/校验/批准/启用/停用/卸载真实运行器装配');
  } else {
    log('SKIP — 未设置 AIGX_E2E_ORIGINAL_ATOMCODE_ZIP，跳过真实 AtomCode 原包安装链路');
  }

  // ── 6b. Pinned Agent2Providers compat originals (5 packages) ──────────
  if (fixture.originals?.length) {
    const compatSourceUrl = `${fixture.url}/catalog.json`;
    const savedCompat = await data('PUT', sourcePath(COMPAT_ORIGINAL_SOURCE_ID), {
      url: compatSourceUrl,
      trusted_keys: [fixture.originals[0].trustedKey],
      expected_revision: 0,
    });
    assert.equal(savedCompat.source.revision, 1);
    const refreshedCompat = await data('POST', `${sourcePath(COMPAT_ORIGINAL_SOURCE_ID)}/refresh`, {
      expected_revision: savedCompat.source.revision,
    });
    const compatSource = refreshedCompat.source;
    const compatSnapshot = compatSource.snapshot;
    assert.ok(compatSnapshot, 'compat originals refresh must store a catalog snapshot');
    for (const pkg of fixture.originals) {
      const snapshotEntry = compatSnapshot.entries.find((entry) => entry.id === pkg.id);
      assert.ok(snapshotEntry?.releases?.some((release) => release.version === pkg.version),
        `${pkg.id}: catalog snapshot must include pinned release ${pkg.version}`);

      const verified = await verifyRelease(
        COMPAT_ORIGINAL_SOURCE_ID, compatSource, compatSnapshot, pkg.id, pkg.version,
      );
      const preview = verified.preview;
      assert.equal(verified.mode, 'package_verification_preview');
      assert.equal(verified.install_approved, false);
      // The preview endpoint reports authorization only; verification must
      // never attach or authorize a runner.
      assert.equal(verified.runtime_authorized, false,
        `verify ${pkg.id}: runtime_authorized must be false`);
      assert.ok(!('runner_attached' in verified) || verified.runner_attached === false,
        `verify ${pkg.id}: verification must not attach a runner`);
      assert.equal(preview.plugin_id, pkg.id);
      assert.equal(preview.version, pkg.version);
      assert.equal(preview.package_kind, 'provider_wasm');
      assert.equal(preview.category, 'agent');
      assert.equal(preview.digest_state, 'matched');
      assert.equal(preview.archive_sha256, pkg.zip_sha256);
      assert.equal(preview.archive_bytes, pkg.zip_size);
      assert.equal(preview.module_sha256, pkg.module_sha256);
      assert.equal(preview.module_bytes, pkg.module_bytes);
      assert.equal(preview.module_digest_state, 'matched_catalog');
      assert.equal(preview.signature_state, 'verified');
      assert.equal(preview.verification_state, 'verified');
      assert.equal(preview.permissions?.requires?.length, pkg.requires_count,
        `${pkg.id}: manifest requires count`);
      assert.equal(preview.permissions?.origins?.length, pkg.origins_count,
        `${pkg.id}: manifest origins count`);
      assert.equal(preview.permissions?.helpers?.length, pkg.helpers_count,
        `${pkg.id}: manifest helpers count`);
      assert.equal(preview.permissions?.memory_mib, pkg.memory_mib);
      assert.equal(preview.permissions?.concurrency, pkg.concurrency);
      for (const capability of pkg.required_capabilities) {
        assert.ok(preview.permissions?.requires?.includes(capability),
          `${pkg.id}: manifest must declare ${capability}`);
      }
      assert.ok(fixture.state()[pkg.key] >= 1,
        `${pkg.id} verify must fetch the pinned ZIP from the loopback source`);

      const approved = await approveInstall(
        pkg.id, COMPAT_ORIGINAL_SOURCE_ID, pkg.version, 0, preview.preview_revision,
      );
      assert.equal(approved.mode, 'plugin_install_approval');
      assert.equal(approved.install_approved, true);
      assert.equal(approved.enabled, false);
      assert.equal(approved.install.state, 'approved');
      assert.equal(approved.install.active_version, null);
      assertRunner(approved, { attached: false, authorized: false }, `approve ${pkg.id}`);
      let compatInstall = approved.install;

      const enabled = await enableInstall(pkg.id, pkg.version, compatInstall.revision);
      compatInstall = enabled.install;
      assert.equal(compatInstall.state, 'enabled');
      assert.equal(compatInstall.active_version, pkg.version);
      assert.equal(compatInstall.versions[pkg.version]?.installed, true);
      assertRunner(enabled, { attached: true, authorized: true }, `enable ${pkg.id}`);

      const disabled = await disableInstall(pkg.id, compatInstall.revision);
      compatInstall = disabled.install;
      assert.equal(compatInstall.state, 'disabled');
      assert.equal(compatInstall.active_version, pkg.version);
      assertRunner(disabled, { attached: true, authorized: false }, `disable ${pkg.id}`);

      const reenabled = await enableInstall(pkg.id, pkg.version, compatInstall.revision);
      compatInstall = reenabled.install;
      assert.equal(compatInstall.state, 'enabled');
      assertRunner(reenabled, { attached: true, authorized: true }, `re-enable ${pkg.id}`);

      const uninstalled = await uninstallPlugin(pkg.id, compatInstall.revision);
      compatInstall = uninstalled.install;
      assert.equal(compatInstall.state, 'uninstalled');
      assert.equal(compatInstall.active_version, null);
      assert.deepEqual(compatInstall.versions, {});
      assertRunner(uninstalled, { attached: false, authorized: false }, `uninstall ${pkg.id}`);
      assertNoSecretLeak(
        JSON.stringify({ verified, approved, enabled, disabled, reenabled, uninstalled }),
        `${pkg.id} lifecycle responses`,
      );

      const afterInstall = await data('GET', '/api/plugins/installs');
      assert.equal(afterInstall.installs.find((row) => row.plugin_id === pkg.id)?.state, 'uninstalled');
      assertRunner(afterInstall, { attached: false, authorized: false },
        `all runners unattached after ${pkg.id} uninstall`);

      // Uninstall fail-closed: exact source lock + account are accepted, but
      // login fails at runner acquisition (not_ready) before invoking the
      // original plugin or touching any upstream host.
      const lock = await uploadSourceLock(
        base, adminToken, fixture.catalogBytes, pkg.bytes, pkg.id, pkg.version,
      );
      assert.deepEqual(lock, {
        id: pkg.id,
        version: pkg.version,
        target: TARGET,
        catalog_sha256: sha256Hex(fixture.catalogBytes),
        archive_sha256: pkg.zip_sha256,
        archive_bytes: pkg.zip_size,
      });
      const channel = await data('POST', '/api/channels', {
        name: `e2e-original-${pkg.key}-channel`,
        channel_type: 'plugin',
        plugin_provider: pkg.provider,
        status: 'disabled',
        models: [],
      });
      assert.ok(channel.id);
      const created = await data('POST', '/api/plugins/provider-accounts', {
        channel_id: channel.id,
        source_lock: lock,
        tenant_id: `tenant-original-${pkg.key}`,
      });
      assert.equal(created.account.provider, pkg.provider);
      assert.equal(created.account.status, 'pending_login');
      assert.equal(created.account.credential?.present, false);
      const blockedLogin = await request('POST',
        `/api/plugins/provider-accounts/${created.account.id}/login`, {
          expected_revision: created.account.revision,
        });
      assert.equal(blockedLogin.status, 409, `${pkg.id}: uninstalled runner must fail closed`);
      assert.deepEqual(blockedLogin.body?.blockers, ['plugin_login_failed']);
      assert.equal(blockedLogin.body?.plugin_error_code, 'not_ready');
      assertNoSecretLeak(blockedLogin.text, `${pkg.id} login after uninstall`);
      log(`PASS — 原包 ${pkg.id}@${pkg.version} 源/校验/批准/启用/停用/重启用/卸载真实装配，卸载后登录 fail-closed`);
    }
    log(`PASS — ${fixture.originals.length} 个 Agent2Providers 兼容原包生命周期、真实 runner 状态与卸载 fail-closed`);
    log('SKIP — 5 个兼容原包仅有 0.1.0-beta.1 单版本；升级/回滚由 1.0.0→1.0.1 合成包覆盖');
  } else {
    log('SKIP — 未设置 AIGX_E2E_ORIGINAL_*_ZIP（WorkBuddy 国内/国际、小浣熊、Loomy、CodeArts），跳过兼容原包生命周期');
  }

  // ── 7. Admin-only boundary on real plugin endpoints ───────────────────
  const email = `plugin-lifecycle-${crypto.randomBytes(4).toString('hex')}@example.test`;
  const password = `E2e-${crypto.randomBytes(12).toString('base64url')}`;
  const ordinary = await data('POST', '/api/users', { email, password, role: 'user', quota: 1000, group: 'default' });
  assert.ok(ordinary.id);
  const session = await login(password, email);
  const ordinaryToken = session.body?.data?.token ?? session.body?.token;
  assert.ok(session.ok && ordinaryToken, `ordinary plugin boundary user login: HTTP ${session.status}`);
  const restricted = [
    ['GET', '/api/plugins/sources'],
    ['POST', officialTaskPath, officialShape],
    ['POST', officialStagePath, officialShape],
    ['POST', custodyReviewPath, officialShape],
    ['POST', custodyApprovePath, custodyApprovalShape],
    ['POST', revokeReviewPath, receiptSelector],
    ['POST', revokePath, revokeShape],
    ['POST', privateInstallReviewPath, officialShape],
    ['POST', privateInstallPath, privateInstallShape],
    ['GET', '/api/plugins/installs'],
    ['GET', '/api/plugins/checkins'],
    ['GET', '/api/plugins/account-catalog'],
    ['POST', linkPath, { expected_revision: nextGeneration.revision }],
    ['GET', activityPath],
    ['GET', windowPath],
    ['PUT', windowPath, windowBody],
    ['POST', previewPath, { accounts: [selected] }],
    ['POST', batchPath, { accounts: [{ ...selected, fence }] }],
    ['GET', historyIndex],
    ['PUT', `${sourcePath('e2e-forbidden-source')}`, { url: sourceUrl, expected_revision: 0 }],
    ['DELETE', `${sourcePath('e2e-forbidden-source')}`, { expected_revision: 1 }],
    ['POST', `${installPath(FIXTURE_ID)}/enable`, { version: VERSION_100, expected_revision: 1 }],
    ['POST', `/api/plugins/checkins/accounts/${encodeURIComponent(mappedPre.id)}/run`, {
      expected_account_revision: mappedPre.revision,
    }],
  ];
  // Independent catalog boundary cases leave the shared check-in list intact.
  const catalogRestricted = [
    ['POST', `${preAccountPath(resetPre.id)}/catalog/refresh`, {
      expected_account_revision: resetPre.revision,
      expected_catalog_revision: resetCatalog.catalog_revision,
    }],
    ['POST', inspectPath, {
      expected_account_revision: mappedPre.revision,
      expected_catalog_revision: syncedCatalog.catalog_revision,
    }],
  ];
  for (const [method, path, body] of [...restricted, ...catalogRestricted]) {
    const anonymous = await request(method, path, body, '');
    assert.ok([401, 403].includes(anonymous.status),
      `anonymous ${method} ${path}: HTTP ${anonymous.status}`);
    const userResult = await request(method, path, body, ordinaryToken);
    assert.ok([401, 403].includes(userResult.status),
      `ordinary user ${method} ${path}: HTTP ${userResult.status}`);
  }
  // Cleanup the synthetic plugin channel (disabled; no production impact).
  const disabledChannel = await request('PATCH', `/api/channels/${encodeURIComponent(channel.id)}`, {
    status: 'disabled',
  });
  assert.ok(disabledChannel.ok, `cleanup plugin channel: HTTP ${disabledChannel.status}`);
  log('PASS — sources/installs/checkins 真实端点匿名与普通用户 401/403');
}
