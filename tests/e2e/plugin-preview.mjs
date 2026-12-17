import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Fixed ZIP with pack.json, an empty capability declaration (wasm.json),
// and only an eight-byte WASM module header. Uploaded as data, never run.
const receiptFixture = Buffer.from(
  'UEsDBBQAAAAIAAAAIVzkAmL9bQAAAJAAAAAJAAAAcGFjay5qc29uRczBCsIwEATQf5lzE1q95VfEg7YrLOpu2aSNJeTfjUrxtMzwZgt4QsDVNEcyZzQSz8nd+JUWI3RYySKrNDP43vetmU2TjvpAGL5h5akZhFP5/dq39dyBJNmGUJAv8Xk8uEXuoln2+9f+A1DrG1BLAwQUAAAACAAAACFc8qxHzSIAAAAkAAAACQAAAHdhc20uanNvbqtWSkzKVLIy1FEqSi0szSxKLVayio7VUcovykzPzANzagFQSwMEFAAAAAgAAAAhXM4zSxwKAAAACAAAAAwAAABmaXh0dXJlLndhc21jSCzOZWRgYAAAUEsBAhQDFAAAAAgAAAAhXOQCYv1tAAAAkAAAAAkAAAAAAAAAAAAAAIABAAAAAHBhY2suanNvblBLAQIUAxQAAAAIAAAAIVzyrEfNIgAAACQAAAAJAAAAAAAAAAAAAACAAZQAAAB3YXNtLmpzb25QSwECFAMUAAAACAAAACFczjNLHAoAAAAIAAAADAAAAAAAAAAAAAAAgAHdAAAAZml4dHVyZS53YXNtUEsFBgAAAAADAAMAqAAAABEBAAAAAA==',
  'base64',
);
const receiptSha = createHash('sha256').update(receiptFixture).digest('hex');

export async function verifyPluginPreviews(page, base) {
  const origin = new URL(base);
  assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
    && !origin.username && !origin.password, 'Plugin preview E2E requires a disposable loopback gateway');

  const context = page.context();
  const external = [];
  const receiptUrl = new URL('/api/plugins/package/receipts', origin).href;
  const inspectUrl = new URL('/api/plugins/package/inspect', origin).href;
  const receiptRequests = [];
  let firstReceipt;
  const recordRequest = (request) => {
    if (request.url() === receiptUrl) receiptRequests.push(request.method());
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
    }
    assert(!external.some((url) => new URL(url).hostname === 'plugins.example.test'),
      'Preview must never contact the synthetic source');
  } finally {
    page.off('request', recordRequest);
    await page.setViewportSize({ width: 1440, height: 900 });
    await context.unroute('**/*', route);
  }
}
