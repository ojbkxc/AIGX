import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Fixed ZIP with pack.json, an empty capability declaration (wasm.json),
// and only an eight-byte WASM module header. Uploaded as data, never run.
const receiptFixture = Buffer.from(
  'UEsDBBQAAAAIAAAAIVzkAmL9bQAAAJAAAAAJAAAAcGFjay5qc29uRczBCsIwEATQf5lzE1q95VfEg7YrLOpu2aSNJeTfjUrxtMzwZgt4QsDVNEcyZzQSz8nd+JUWI3RYySKrNDP43vetmU2TjvpAGL5h5akZhFP5/dq39dyBJNmGUJAv8Xk8uEXuoln2+9f+A1DrG1BLAwQUAAAACAAAACFc8qxHzSIAAAAkAAAACQAAAHdhc20uanNvbqtWSkzKVLIy1FEqSi0szSxKLVayio7VUcovykzPzANzagFQSwMEFAAAAAgAAAAhXM4zSxwKAAAACAAAAAwAAABmaXh0dXJlLndhc21jSCzOZWRgYAAAUEsBAhQDFAAAAAgAAAAhXOQCYv1tAAAAkAAAAAkAAAAAAAAAAAAAAIABAAAAAHBhY2suanNvblBLAQIUAxQAAAAIAAAAIVzyrEfNIgAAACQAAAAJAAAAAAAAAAAAAACAAZQAAAB3YXNtLmpzb25QSwECFAMUAAAACAAAACFczjNLHAoAAAAIAAAADAAAAAAAAAAAAAAAgAHdAAAAZml4dHVyZS53YXNtUEsFBgAAAAADAAMAqAAAABEBAAAAAA==',
  'base64',
);
const receiptSha = createHash('sha256').update(receiptFixture).digest('hex');
const catalogFixture = Buffer.from(JSON.stringify({ schemaVersion: 2, plugins: [{
  id: 'browser-receipt-fixture', category: 'agent', version: '1.0.0',
  asset: { url: 'https://plugins.example.test/provider.zip',
    size: receiptFixture.length, sha256: receiptSha, target: 'wasm32-unknown-unknown' },
}] }));
const catalogSha = createHash('sha256').update(catalogFixture).digest('hex');

export async function verifyPluginPreviews(page, base) {
  const origin = new URL(base);
  assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
    && !origin.username && !origin.password, 'Plugin preview E2E requires a disposable loopback gateway');

  const context = page.context();
  const external = [];
  const receiptUrl = new URL('/api/plugins/package/receipts', origin).href;
  const inspectUrl = new URL('/api/plugins/package/inspect', origin).href;
  const sourceUrl = new URL('/api/plugins/package/source-match', origin).href;
  const evidenceUrl = new URL('/api/plugins/previews/codearts/evidence', origin).href;
  const evidenceRequests = [];
  const lockUrl = new URL('/api/plugins/package/source-locks', origin).href;
  const receiptRequests = [];
  const sourceRequests = [];
  const lockRequests = [];
  let firstReceipt;
  const recordRequest = (request) => {
    if (request.url() === receiptUrl) receiptRequests.push(request.method());
    if (request.url() === sourceUrl) sourceRequests.push(request.method());
    if (request.url() === lockUrl) lockRequests.push(request.method());
    if (request.url() === evidenceUrl) evidenceRequests.push(request.method());
  };
  const waitFor = (url, method) => page.waitForResponse(
    (response) => response.url() === url && response.request().method() === method,
  );
  const route = async (r) => {
    if (new URL(r.request().url()).origin === origin.origin) return r.continue();
    external.push(r.request().url());
    return r.abort();
  };
  await context.route('**/*', route);
  page.on('request', recordRequest);
  try {
    for (const width of [1368, 390]) {
      const start = receiptRequests.length;
      const sourceStart = sourceRequests.length;
      const lockStart = lockRequests.length;
      const evidenceStart = evidenceRequests.length;
      await page.setViewportSize({ width, height: 900 });
      await page.goto(new URL('/settings?tab=about&section=settings-sec-maintenance', origin).href);
      const panel = page.getByRole('region', { name: '插件文件检查' });
      await panel.waitFor({ timeout: 15000 });
      const file = panel.getByLabel('插件文件', { exact: true });
      const preview = async (path, data) => {
        const request = page.waitForResponse((r) =>
          r.url() === new URL(path, origin).href && r.request().method() === 'POST');
        await file.setInputFiles({ name: 'preview.json', mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(data)) });
        await panel.getByRole('button', { name: '检查文件' }).click();
        assert.equal((await request).status(), 200);
      };

      await preview('/api/plugins/catalog/preview', {
        schemaVersion: 2,
        plugins: [{
          id: 'local-preview-fixture', name: 'Fixture <img> data', version: '1.2.3',
          asset: { url: 'https://plugins.example.test/local-preview.zip', sha256: 'a'.repeat(64) },
        }],
      });
      await panel.getByText('Fixture <img> data').waitFor();
      assert.equal(await panel.getByRole('link').count(), 0);

      await panel.getByLabel('检查类型').selectOption('script_manifest');
      await preview('/api/plugins/script/manifest/preview', {
        name: '@fixture/manifest', version: '1.2.3', main: './app.mjs',
      });
      await panel.getByText('app.mjs', { exact: true }).waitFor();
      await panel.getByText(/清单声明的候选/).first().waitFor();
      await panel.getByText(/推定惯用文件名/).first().waitFor();
      assert.equal(await panel.getByRole('link').count(), 0);

      const save = panel.getByRole('button', { name: '保存检查回执', exact: true });
      const rows = panel.getByRole('list', { name: '插件检查回执', exact: true });
      assert.equal(await save.count(), 0);
      await panel.getByLabel('检查类型').selectOption('package');
      await file.setInputFiles({
        name: 'browser-receipt-fixture.zip', mimeType: 'application/zip', buffer: receiptFixture,
      });
      await panel.getByLabel('预期 SHA-256（可选）', { exact: true }).fill(receiptSha);
      assert(await save.isDisabled());
      const [inspected] = await Promise.all([
        waitFor(inspectUrl, 'POST'), panel.getByRole('button', { name: '检查文件', exact: true }).click(),
      ]);
      assert.equal(inspected.status(), 200);
      await panel.getByText('已识别归档布局', { exact: true }).waitFor();
      await panel.getByText('摘要匹配', { exact: true }).waitFor();
      assert.deepEqual(receiptRequests.slice(start), []);
      assert.equal(await rows.count(), 0);

      const [saved] = await Promise.all([waitFor(receiptUrl, 'POST'), save.click()]);
      assert.equal(saved.status(), 200);
      assert.equal(await saved.request().headerValue('x-plugin-sha256'), receiptSha);
      assert.deepEqual(saved.request().postDataBuffer(), receiptFixture);
      const receipt = (await saved.json()).data.receipt;
      assert.equal(receipt.id, 'browser-receipt-fixture');
      assert.equal(receipt.sha256, receiptSha);
      assert.equal(receipt.state, 'inspected_pending');
      assert.equal(receipt.expected_digest_matched, true);
      if (firstReceipt) assert.deepEqual(receipt, firstReceipt);
      else firstReceipt = receipt;
      await panel.getByText('已保存待审核检查回执。', { exact: true }).waitFor();
      assert.deepEqual(receiptRequests.slice(start), ['POST']);
      assert.equal(await rows.count(), 0);

      const [listed] = await Promise.all([
        waitFor(receiptUrl, 'GET'),
        panel.getByRole('button', { name: '查看检查回执', exact: true }).click(),
      ]);
      assert.equal(listed.status(), 200);
      assert.deepEqual((await listed.json()).data.receipts, [receipt]);
      await rows.getByText('browser-receipt-fixture', { exact: true }).waitFor();
      assert.equal(await rows.getByRole('listitem').count(), 1);
      assert.deepEqual(receiptRequests.slice(start), ['POST', 'GET']);
      assert.equal(await panel.getByRole('link').count(), 0);
      assert.equal(await panel.getByRole('button', { name: /安装|启用|运行/ }).count(), 0);

      await panel.getByText('目录与安装包一致性检查', { exact: true }).click();
      const codearts = panel.getByRole('region', { name: 'CodeArts 离线预览证据', exact: true });
      await codearts.waitFor();
      assert.deepEqual(evidenceRequests.slice(evidenceStart), []);
      const [evidence] = await Promise.all([
        waitFor(evidenceUrl, 'GET'),
        codearts.getByRole('button', { name: '检查 CodeArts 预览证据', exact: true }).click(),
      ]);
      assert.equal(evidence.status(), 200);
      assert.equal(await evidence.headerValue('cache-control'), 'no-store');
      assert.deepEqual((await evidence.json()).data, {
        id: 'agent2api-wasm-codearts', version: '0.1.0-beta.1', status: 'missing_source_lock',
      });
      await codearts.getByText('未找到匹配此版本的来源固定记录。', { exact: true }).waitFor();
      assert.equal(await codearts.getByRole('button').count(), 1);
      assert.deepEqual(evidenceRequests.slice(evidenceStart), ['GET']);
      const match = panel.getByRole('button', { name: '核对目录与安装包', exact: true });
      const saveLock = panel.getByRole('button', { name: '保存固定记录', exact: true });
      const lockRows = panel.getByRole('list', { name: '离线来源固定记录', exact: true });
      assert(await match.isDisabled());
      assert(await saveLock.isDisabled());
      await panel.getByLabel('目录 JSON 文件', { exact: true }).setInputFiles({
        name: 'source.json', mimeType: 'application/json', buffer: catalogFixture,
      });
      await panel.getByLabel('提供商 WASM ZIP 文件', { exact: true }).setInputFiles({
        name: 'fixture.zip', mimeType: 'application/zip', buffer: receiptFixture,
      });
      await panel.getByLabel('插件标识', { exact: true }).fill('browser-receipt-fixture');
      await panel.getByLabel('插件版本', { exact: true }).fill('1.0.0');
      assert(await match.isDisabled());
      const pin = panel.getByLabel('预期目录 SHA-256', { exact: true });
      await pin.fill(catalogSha);
      assert.deepEqual(sourceRequests.slice(sourceStart), []);
      const [source] = await Promise.all([waitFor(sourceUrl, 'POST'), match.click()]);
      assert.equal(source.status(), 200);
      assert.equal(await source.request().headerValue('x-plugin-catalog-sha256'), catalogSha);
      const verified = (await source.json()).data;
      assert.equal(verified.mode, 'offline_catalog_consistency');
      assert.equal(verified.publisher_signature, 'not_checked');
      assert.equal(verified.runtime_compatibility, 'not_checked');
      assert.equal(verified.authorization, 'not_granted');
      assert.equal(verified.matched.archive_sha256, receiptSha);
      assert.equal(verified.matched.archive_bytes, receiptFixture.length);
      const sourceNotice = panel.getByText('文件与指定版本一致。未批准安装或运行。', { exact: true });
      await sourceNotice.waitFor();
      assert.deepEqual(sourceRequests.slice(sourceStart), ['POST']);
      assert.deepEqual(lockRequests.slice(lockStart), []);
      assert.equal(await lockRows.count(), 0);
      const [savedLock] = await Promise.all([waitFor(lockUrl, 'POST'), saveLock.click()]);
      assert.equal(savedLock.status(), 200);
      const savedData = (await savedLock.json()).data;
      assert.equal(savedData.mode, 'offline_source_evidence');
      assert.equal(savedData.authorization, 'not_granted');
      assert.deepEqual(savedData.lock, verified.matched);
      await panel.getByText('已保存离线固定记录。', { exact: true }).waitFor();
      assert.deepEqual(lockRequests.slice(lockStart), ['POST']);
      assert.equal(await lockRows.count(), 0);
      const [listedLocks] = await Promise.all([
        waitFor(lockUrl, 'GET'),
        panel.getByRole('button', { name: '查看固定记录', exact: true }).click(),
      ]);
      assert.equal(listedLocks.status(), 200);
      assert.deepEqual((await listedLocks.json()).data.locks, [verified.matched]);
      await lockRows.getByText('browser-receipt-fixture', { exact: true }).waitFor();
      assert.equal(await lockRows.getByRole('listitem').count(), 1);
      await pin.fill('0'.repeat(64));
      assert.equal(await sourceNotice.count(), 0);
      assert(await saveLock.isDisabled());
      assert.equal(await lockRows.count(), 0);
      const [badPin] = await Promise.all([waitFor(sourceUrl, 'POST'), match.click()]);
      assert.equal(badPin.status(), 422);
      await panel.getByText('未通过核对，请确认目录摘要、插件版本和 ZIP 文件。', { exact: true }).waitFor();
      assert.deepEqual(sourceRequests.slice(sourceStart), ['POST', 'POST']);
      assert.deepEqual(lockRequests.slice(lockStart), ['POST', 'GET']);
      assert.deepEqual(receiptRequests.slice(start), ['POST', 'GET']);
      assert.equal(await rows.getByRole('listitem').count(), 1);
    }
    assert(!external.some((url) => new URL(url).hostname === 'plugins.example.test'),
      'Preview must never contact the synthetic source');
  } finally {
    page.off('request', recordRequest);
    await page.setViewportSize({ width: 1440, height: 900 });
    await context.unroute('**/*', route);
  }
}
