import { expect, loginAsAdmin, test } from './fixtures';
import { readFileSync } from 'node:fs';

const magpiePins = JSON.parse(readFileSync(new URL('../src/api/magpieSamplePins.json', import.meta.url), 'utf8')) as {
  provider: { sha256: string };
  zod: { sha256: string; maxBytes: number };
};

const maintenance = '/settings?tab=about&section=settings-sec-maintenance';

test('source match needs both files, an exact release and an explicit submit', async ({ page }) => {
  await loginAsAdmin(page);
  const requests: string[] = [];
  const pin = 'a'.repeat(64);
  const checked = { id: 'fixture', version: '1.2.3-RC', target: 'wasm32-unknown-unknown',
    catalog_sha256: pin, archive_sha256: 'b'.repeat(64), archive_bytes: 7 };
  const refusal = { publisher_signature: 'not_checked', runtime_compatibility: 'not_checked', authorization: 'not_granted' };
  await page.route('**/api/plugins/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    requests.push(`${method} ${path}`);
    if (path === '/api/plugins/package/source-locks' && method === 'GET') {
      return route.fulfill({ json: { success: true, data: { mode: 'offline_source_evidence', locks: [checked] } } });
    }
    const saving = path === '/api/plugins/package/source-locks' && method === 'POST';
    if (!saving && path !== '/api/plugins/package/source-match') return route.abort();
    const headers = route.request().headers();
    expect(headers['x-plugin-id']).toBe('fixture');
    expect(headers['x-plugin-version']).toBe('1.2.3-RC');
    expect(headers['x-plugin-catalog-sha256']).toBe(pin);
    expect(headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    const body = route.request().postData() ?? '';
    expect(body).toContain('name="catalog"; filename="catalog.json"');
    expect(body).toContain('name="package"; filename="package.zip"');
    await route.fulfill({ json: { success: true, data: {
      ...refusal, ...(saving ? { mode: 'offline_source_evidence', lock: checked }
        : { mode: 'offline_catalog_consistency', matched: checked }),
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: '插件文件检查' });
  await panel.getByText('目录与安装包一致性检查', { exact: true }).click();
  const submit = panel.getByRole('button', { name: '核对目录与安装包' });
  const save = panel.getByRole('button', { name: '保存固定记录' });
  const list = panel.getByRole('list', { name: '离线来源固定记录' });
  await expect(submit).toBeDisabled();
  await expect(save).toBeDisabled();
  await panel.getByLabel('目录 JSON 文件').setInputFiles({
    name: 'private-catalog.json', mimeType: 'application/json', buffer: Buffer.from('{}'),
  });
  await panel.getByLabel('提供商 WASM ZIP 文件').setInputFiles({
    name: 'private-package.zip', mimeType: 'application/zip', buffer: Buffer.from('archive'),
  });
  await panel.getByLabel('插件标识', { exact: true }).fill('fixture');
  await panel.getByLabel('插件版本', { exact: true }).fill('1.2.3-RC');
  await expect(submit).toBeDisabled();
  await panel.getByLabel('预期目录 SHA-256', { exact: true }).fill(pin);
  expect(requests).toEqual([]);
  await submit.click();
  const matched = panel.getByText('文件与指定版本一致。未批准安装或运行。', { exact: true });
  await expect(matched).toBeVisible();
  expect(requests).toEqual(['POST /api/plugins/package/source-match']);
  await expect(list).toHaveCount(0);
  await save.click();
  await expect(panel.getByText('已保存离线固定记录。')).toBeVisible();
  expect(requests).toEqual(['POST /api/plugins/package/source-match', 'POST /api/plugins/package/source-locks']);
  await expect(list).toHaveCount(0);
  await panel.getByRole('button', { name: '查看固定记录' }).click();
  await expect(list.getByText('fixture', { exact: true })).toBeVisible();
  expect(requests).toEqual(['POST /api/plugins/package/source-match', 'POST /api/plugins/package/source-locks',
    'GET /api/plugins/package/source-locks']);
  await panel.getByLabel('插件版本', { exact: true }).fill('2.0.0');
  await expect(matched).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(list).toHaveCount(0);
  expect(requests).toHaveLength(3);
});

test('English catalog preview waits for submit and displays untrusted text without links', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const content = Buffer.from('{"schemaVersion":2,"plugins":[]}');
  let uploads = 0;
  await page.route('**/api/plugins/catalog/preview', async (route) => {
    uploads += 1;
    expect(route.request().headers().authorization).toBe('Bearer e2e-token');
    expect(route.request().headers()['content-type']).toBe('application/json');
    expect(route.request().postDataBuffer()).toEqual(content);
    await route.fulfill({ json: { success: true, data: {
      mode: 'metadata_only',
      catalog: { schemaVersion: 2, enabled: true, omittedEntries: 0, entries: [
        { index: 0, id: 'sample', name: '<img src=x> https://example.test', category: 'agent',
          releases: [], findings: ['missing_release'] },
      ] },
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  await panel.getByLabel('Plugin file', { exact: true }).setInputFiles({ name: 'catalog.json', mimeType: 'application/json', buffer: content });
  expect(uploads).toBe(0);
  await panel.getByRole('button', { name: 'Inspect file' }).click();
  await expect(panel.getByText('<img src=x> https://example.test', { exact: false })).toBeVisible();
  await expect(panel.locator('img, a[href*="example.test"]')).toHaveCount(0);
  expect(uploads).toBe(1);
});

test('Chinese ZIP checks reject malformed checksum locally and show mismatch separately from upload failure', async ({ page }) => {
  await loginAsAdmin(page);
  const content = Buffer.from('harmless fixture bytes');
  let uploads = 0;
  await page.route('**/api/plugins/package/inspect', async (route) => {
    uploads += 1;
    expect(route.request().headers()['content-type']).toBe('application/zip');
    expect(route.request().headers()['x-plugin-sha256']).toBe('a'.repeat(64));
    expect(route.request().postDataBuffer()).toEqual(content);
    await route.fulfill({ json: { success: true, data: {
      mode: 'offline_archive_inspection',
      inspection: { sha256: 'b'.repeat(64), expectedDigest: 'mismatch', layout: 'not_checked',
        pack: null, permissions: null, findings: [] },
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: '插件文件检查' });
  await panel.getByLabel('检查类型').selectOption('package');
  await panel.getByLabel('插件文件', { exact: true }).setInputFiles({ name: 'fixture.zip', mimeType: 'application/zip', buffer: content });
  const digest = panel.getByLabel('预期 SHA-256（可选）');
  await digest.fill('not-a-hash');
  await panel.getByRole('button', { name: '检查文件' }).click();
  await expect(panel.getByRole('alert')).toContainText('64 位');
  expect(uploads).toBe(0);
  await digest.fill('a'.repeat(64));
  await panel.getByRole('button', { name: '检查文件' }).click();
  await expect(panel.getByRole('alert')).toContainText('摘要不匹配');
  await expect(panel.getByText('b'.repeat(64))).toBeVisible();
  expect(uploads).toBe(1);
});

test('file size guard and server-specific cap produce distinct safe errors', async ({ page }) => {
  await loginAsAdmin(page);
  let uploads = 0;
  await page.route('**/api/plugins/catalog/preview', async (route) => {
    uploads += 1;
    await route.fulfill({ status: 413, body: '<html>private proxy message</html>' });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: '插件文件检查' });
  const file = panel.getByLabel('插件文件', { exact: true });
  await file.setInputFiles({ name: 'huge.json', mimeType: 'application/json', buffer: Buffer.alloc(4 * 1024 * 1024 + 1) });
  await panel.getByRole('button', { name: '检查文件' }).click();
  await expect(panel.getByRole('alert')).toContainText('4 MiB');
  expect(uploads).toBe(0);
  await file.setInputFiles({ name: 'small.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await panel.getByRole('button', { name: '检查文件' }).click();
  await expect(panel.getByRole('alert')).toContainText('文件超过服务器的上传限制');
  await expect(panel.getByText('private proxy message')).toHaveCount(0);
  expect(uploads).toBe(1);
});

test('explicit task and collector choices show their caps and render only declared metadata', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const kinds: string[] = [];
  await page.route('**/api/plugins/package/inspect', async route => {
    const kind = route.request().headers()['x-plugin-package-kind'];
    kinds.push(kind);
    const typed = kind === 'scheduled_task' ? {
      scheduledTask: { id: 'task-fixture', version: '1.0.0', fieldCount: 2, actionCount: 0, statusFieldCount: 1,
        permissions: { domains: [], notify: false, captcha: false } },
    } : {
      localCollector: { id: 'collector-fixture', collectorId: 'scanner-fixture', version: '1.0.0',
        protocol: 1, abi: 1, rootCategoryCounts: { home: 2, private_fixture_path: 7 }, declaredCapabilities: [] },
    };
    await route.fulfill({ json: { success: true, data: { mode: 'offline_archive_inspection', inspection: {
      sha256: 'b'.repeat(64), expectedDigest: 'not_supplied', layout: 'recognized', findings: [], ...typed,
    } } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  const selector = panel.getByLabel('Inspection type');
  for (const [kind, cap, text] of [
    ['scheduled_task', '2 MiB', 'task-fixture'],
    ['local_collector', '16 MiB', 'scanner-fixture'],
  ]) {
    await selector.selectOption(kind);
    await expect(panel.getByText(`Up to ${cap}.`, { exact: false })).toBeVisible();
    await panel.getByLabel('Plugin file', { exact: true }).setInputFiles({ name: 'fixture.zip', mimeType: 'application/zip', buffer: Buffer.from('inert') });
    await panel.getByRole('button', { name: 'Inspect file' }).click();
    await expect(panel.getByText(text)).toBeVisible();
  }
  await panel.getByText('scanner-fixture').click();
  await expect(panel.getByText('Root categories and counts (no paths)')).toBeVisible();
  await expect(panel.getByText('private_fixture_path')).toHaveCount(0);
  expect(kinds).toEqual(['scheduled_task', 'local_collector']);
});

test('Magpie manifest is an explicit capped JSON upload and candidate labels are inert', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  let calls = 0;
  await page.route('**/api/plugins/script/manifest/preview', async route => {
    calls++;
    expect(route.request().headers()['content-type']).toBe('application/json');
    expect(route.request().headers()['x-plugin-sha256']).toBeUndefined();
    expect(route.request().postData()).toBe('{}');
    await route.fulfill({ json: { success: true, data: {
      mode: 'script_manifest_metadata_only', entry_existence: 'not_checked', runtime_compatibility: 'not_checked',
      preview: { name: 'fixture', version: '1.0.0', candidates: [
        { source: 'main', path: 'dist/server.js' },
        { source: 'conventional_name', path: 'index.js' },
      ] },
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  await panel.getByLabel('Inspection type').selectOption('script_manifest');
  const input = panel.getByLabel('Plugin file', { exact: true });
  await input.setInputFiles({ name: 'package.json', mimeType: 'application/json', buffer: Buffer.alloc(64 * 1024 + 1) });
  await panel.getByRole('button', { name: 'Inspect file' }).click();
  await expect(panel.getByRole('alert')).toContainText('64 KiB');
  expect(calls).toBe(0);
  await input.setInputFiles({ name: 'package.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await expect(panel.getByLabel('Expected SHA-256 (optional)')).toHaveCount(0);
  expect(calls).toBe(0);
  await panel.getByRole('button', { name: 'Inspect file' }).click();
  await expect(panel.getByText('Candidate declared in manifest', { exact: false })).toBeVisible();
  await expect(panel.getByText('Inferred conventional filename', { exact: false })).toBeVisible();
  await expect(panel.getByText('File existence, provider identity and runtime compatibility were not checked.')).toBeVisible();
  await expect(panel.getByRole('link')).toHaveCount(0);
  expect(calls).toBe(1);
});

test('receipt persistence and list require separate explicit actions', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const hash = 'c'.repeat(64);
  const fixture = Buffer.from('inert receipt test');
  const receipt = { kind: 'provider_wasm', id: 'receipt-fixture', version: '1.0.0', sha256: hash,
    expected_digest_matched: true, state: 'inspected_pending' };
  let saves = 0;
  let reads = 0;
  await page.route('**/api/plugins/package/inspect', route => route.fulfill({ json: {
    success: true, data: { mode: 'offline_archive_inspection',
      inspection: { sha256: hash, expectedDigest: 'matched', layout: 'recognized',
        pack: { id: 'receipt-fixture', version: '1.0.0', protocol: 1 }, permissions: null, findings: [] } },
  } }));
  await page.route('**/api/plugins/package/receipts', async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      saves += 1;
      expect(req.postDataBuffer()).toEqual(fixture);
      expect(req.headers()['x-plugin-sha256']).toEqual(hash);
      await route.fulfill({ json: { success: true, data: { receipt } } });
      return;
    }
    expect(req.method()).toBe('GET');
    reads += 1;
    await route.fulfill({ json: { success: true, data: { receipts: [receipt] } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  const save = panel.getByRole('button', { name: 'Save inspection receipt' });
  await expect(save).toHaveCount(0);
  await panel.getByLabel('Inspection type').selectOption('package');
  await panel.getByLabel('Plugin file', { exact: true }).setInputFiles({
    name: 'fixture.zip', mimeType: 'application/zip', buffer: fixture,
  });
  await panel.getByLabel(/Expected SHA-256/).fill(hash);
  await expect(save).toBeDisabled();
  await panel.getByRole('button', { name: 'Inspect file' }).click();
  await expect(save).toBeEnabled();
  expect([saves, reads]).toEqual([0, 0]);
  await save.click();
  await expect(panel.getByText('Inspection receipt saved for review.')).toBeVisible();
  expect([saves, reads]).toEqual([1, 0]);
  await panel.getByRole('button', { name: 'View inspection receipts' }).click();
  await expect(panel.getByRole('list', { name: 'Plugin inspection receipts' })).toContainText(hash);
  expect([saves, reads]).toEqual([1, 1]);
  await panel.getByLabel(/Expected SHA-256/).fill('d'.repeat(64));
  await expect(save).toBeDisabled();
  expect([saves, reads]).toEqual([1, 1]);
});

test('built-in admin worker trial is explicit, empty and reports disabled separately', async ({ page }) => {
  await loginAsAdmin(page);
  let runs = 0;
  let grants = 0;
  const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  await page.route('**/api/plugins/trials/builtin/grant', async route => {
    grants += 1;
    expect(route.request().method()).toBe('POST');
    expect(route.request().postData()).toBeNull();
    if (grants === 1) return route.fulfill({ status: 503, body: 'not user-visible' });
    return route.fulfill({ json: { success: true, data: { grant: id, expires_in_seconds: 30 } } });
  });
  await page.route('**/api/plugins/trials/builtin', async route => {
    runs += 1;
    expect(route.request().method()).toBe('POST');
    expect(route.request().postData()).toBeNull();
    expect(route.request().headers().authorization).toBe('Bearer e2e-token');
    expect(route.request().headers()['x-aigx-trial-grant']).toBe(id);
    return route.fulfill({ json: { success: true, data: {
      mode: 'builtin_admin_trial', customer_routing: 'disabled', billing: 'not_applicable', third_party_execution: 'not_granted',
      trial: { fixture: 'builtin-fixture-v1', protocol: 1, heartbeats: 1, output: 'builtin fixture completed', terminated: true },
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: '插件文件检查' });
  await panel.getByText('内置 worker 试跑', { exact: true }).click();
  expect([grants, runs]).toEqual([0, 0]);
  const run = panel.getByRole('button', { name: '开始内置试跑' });
  const grant = panel.getByRole('button', { name: '允许一次内置试跑' });
  await expect(run).toBeDisabled();
  await grant.click();
  await expect(panel.getByRole('alert')).toHaveText('内置试跑未启用。');
  await expect(panel.getByText('not user-visible')).toHaveCount(0);
  await grant.click();
  await expect(run).toBeEnabled();
  expect([grants, runs]).toEqual([2, 0]);
  await run.click();
  await expect(panel.getByText('内置试跑通过：心跳和终止均已确认。', { exact: true })).toBeVisible();
  await expect(run).toBeDisabled();
  expect([grants, runs]).toEqual([2, 1]);
});

test('CodeArts evidence requires explicit read and never exposes a run action', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const statuses = ['missing_source_lock', 'missing_digest_matched_receipt',
    'evidence_verified_runner_unavailable', 'runnable'];
  let requests = 0;
  await page.route('**/api/plugins/previews/codearts/evidence', async route => {
    expect(route.request().method()).toBe('GET');
    expect(route.request().postData()).toBeNull();
    await route.fulfill({ json: { success: true, data: {
      id: 'agent2api-wasm-codearts', version: '0.1.0-beta.1', status: statuses[requests++],
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  await panel.getByText('Catalog and package consistency check', { exact: true }).click();
  const region = panel.getByRole('region', { name: 'CodeArts offline preview evidence' });
  const button = region.getByRole('button', { name: 'Check CodeArts preview evidence' });
  await expect(button).toBeVisible();
  expect(requests).toBe(0);
  const status = region.getByRole('status');
  for (const text of [
    'No matching source pin was found for this version.',
    'The source pin matches, but there is no package verification receipt matching the expected digest.',
    'The source pin and package verification receipt match, but the runner is unavailable, so the plugin cannot run.',
  ]) {
    await button.click();
    await expect(status).toHaveText(text);
  }
  await button.click();
  await expect(region.getByRole('alert')).toHaveText('Unable to check CodeArts preview evidence. Try again.');
  await expect(status).toBeEmpty();
  await expect(region.getByRole('button')).toHaveCount(1);
  expect(requests).toBe(4);
});

test('Magpie sample check stays local and rejects oversized or swapped files', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await page.addInitScript(({ providerSha, zodSha }) => {
    const original = File.prototype.arrayBuffer;
    Object.defineProperty(File.prototype, 'arrayBuffer', {
      configurable: true,
      value(this: File) {
        const data = document.documentElement.dataset;
        data.sampleReads = String(Number(data.sampleReads || '0') + 1);
        return original.call(this);
      },
    });
    // Synthetic digest mapping tests UI states, never the original tarball.
    Object.defineProperty(crypto.subtle, 'digest', {
      configurable: true,
      value: async (algorithm: string, bytes: ArrayBuffer) => {
        if (algorithm !== 'SHA-256') throw new Error('unexpected digest call');
        const text = new TextDecoder().decode(bytes);
        const hash = text === 'P' ? providerSha : text === 'Z' ? zodSha : 'ff'.repeat(32);
        return Uint8Array.from(hash.match(/../g)!, pair => Number.parseInt(pair, 16)).buffer;
      },
    });
  }, { providerSha: magpiePins.provider.sha256, zodSha: magpiePins.zod.sha256 });
  const network: string[] = [];
  await page.route('**/api/plugins/**', async route => {
    network.push(route.request().url());
    await route.abort();
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  const summary = panel.getByText('Verify pinned Magpie samples locally', { exact: true });
  await expect(summary).toHaveCount(0);
  await panel.getByLabel('Inspection type').selectOption('script_manifest');
  await summary.click();
  const provider = panel.getByLabel('Provider sample (max 1 MiB)', { exact: true });
  const dependency = panel.getByLabel('Dependency sample (max 2 MiB)', { exact: true });
  const verify = panel.getByRole('button', { name: 'Verify both local samples' });
  const set = (input: typeof provider, bytes: Buffer) => input.setInputFiles({
    name: 'arbitrary.tgz', mimeType: 'application/gzip', buffer: bytes,
  });
  await expect(verify).toBeDisabled();
  await set(provider, Buffer.from('P'));
  await set(dependency, Buffer.alloc(magpiePins.zod.maxBytes + 1));
  await verify.click();
  await expect(panel.getByText('Choose two non-empty files within the respective size limits.')).toBeVisible();
  expect(await page.locator('html').getAttribute('data-sample-reads')).toBeNull();
  await set(dependency, Buffer.from('Z'));
  await verify.click();
  const success = panel.getByText('Both files are byte-for-byte matches for the samples pinned in offline regression tests.');
  await expect(success).toBeVisible();
  await set(provider, Buffer.from('Z'));
  await set(dependency, Buffer.from('P'));
  await expect(success).toHaveCount(0);
  await verify.click();
  await expect(panel.getByText('At least one digest does not match. Check the files and their selected slots.')).toBeVisible();
  expect(network).toEqual([]);
});

test('standalone task script is explicit, size-capped and never saves a receipt', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const script = Buffer.from('/* inert-fixture-body */');
  let inspections = 0;
  let writes = 0;
  await page.route('**/api/plugins/package/receipts', async route => {
    if (route.request().method() !== 'GET') writes++;
    await route.fulfill({ json: { success: true, data: { receipts: [] } } });
  });
  await page.route('**/api/plugins/package/inspect', async route => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    expect(request.headers()['x-plugin-package-kind']).toBe('scheduled_task_script');
    expect(request.headers()['content-type']).toBe('text/javascript');
    expect(request.postDataBuffer()).toEqual(script);
    await route.fulfill({ json: { success: true, data: {
      mode: ++inspections === 1 ? 'offline_archive_inspection' : 'offline_script_inspection',
      inspection: {
        sha256: 'b'.repeat(64), expectedDigest: 'not_supplied', layout: 'recognized', findings: [],
        scheduledTask: { id: 'raw-task-fixture', version: '1.0.0', fieldCount: 2, actionCount: 0, statusFieldCount: 1,
          permissions: { domains: [], notify: false, captcha: false } }, source: 'must-not-render-source',
      },
    } } });
  });
  await page.goto(maintenance);
  const panel = page.getByRole('region', { name: 'Plugin file inspection' });
  await panel.getByLabel('Inspection type').selectOption('scheduled_task_script');
  await expect(panel.getByText(/Up to 256 KiB/)).toBeVisible();
  const file = panel.getByLabel('Plugin file', { exact: true });
  const submit = panel.getByRole('button', { name: 'Inspect file' });
  await file.setInputFiles({ name: 'task.js', mimeType: 'application/octet-stream', buffer: Buffer.alloc(256 * 1024 + 1) });
  await submit.click();
  await expect(panel.getByRole('alert')).toHaveText(/256 KiB/);
  expect(inspections).toBe(0);
  await file.setInputFiles({ name: 'task.js', mimeType: 'application/octet-stream', buffer: script });
  expect(inspections).toBe(0);
  await submit.click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByText('raw-task-fixture')).toHaveCount(0);
  await submit.click();
  await expect(panel.getByText('raw-task-fixture')).toBeVisible();
  await expect(panel.getByText('must-not-render-source')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Save inspection receipt' })).toHaveCount(0);
  expect([inspections, writes]).toEqual([2, 0]);
});
