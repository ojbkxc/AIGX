import assert from 'node:assert/strict';

export async function verifyPluginPreviews(page, base) {
  const origin = new URL(base);
  assert(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
    && !origin.username && !origin.password, 'Plugin preview E2E requires a disposable loopback gateway');

  const context = page.context();
  const external = [];
  const route = async (r) => {
    if (new URL(r.request().url()).origin === origin.origin) return r.continue();
    external.push(r.request().url());
    return r.abort();
  };
  await context.route('**/*', route);
  try {
    for (const width of [1368, 390]) {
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
    }
    assert(!external.some((url) => new URL(url).hostname === 'plugins.example.test'),
      'Preview must never contact the synthetic source');
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    await context.unroute('**/*', route);
  }
}
