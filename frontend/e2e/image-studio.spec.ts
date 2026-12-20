import { expect, loginAsUser, test } from './fixtures';

test('chat opens the image studio without losing the current draft or starting a paid call', async ({ page, isMobile }) => {
  await loginAsUser(page);
  const generateCalls: string[] = [];
  page.context().on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/images/generations') generateCalls.push(request.method());
  });
  await page.goto('/chat');
  const draft = page.locator('.asst-composer textarea').first();
  await draft.fill('保留我的聊天草稿');
  if (isMobile) await page.getByRole('button', { name: '更多操作', exact: true }).click();
  const studioWait = page.waitForEvent('popup');
  await page.getByRole('link', { name: '图片生成', exact: true }).click();
  const studio = await studioWait;
  await expect(studio.getByRole('heading', { name: '图片生成', exact: true })).toBeVisible();
  await expect(studio.getByRole('button', { name: '生成图片', exact: true })).toBeDisabled();
  await expect(studio.getByRole('textbox', { name: '提示词' })).toBeVisible();
  expect(await studio.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(studio.viewportSize()!.width);
  await expect(draft).toHaveValue('保留我的聊天草稿');
  expect(generateCalls).toEqual([]);
});

test('uncertain image response opens a scoped request lookup without retrying', async ({ page }) => {
  await loginAsUser(page);
  let calls = 0;
  await page.route('**/api/users/me', (route) => route.fulfill({ json: { success: true, data: { id: 'owned-user' } } }));
  await page.route('**/api/tokens', (route) => route.fulfill({ json: { success: true, data: [
    { id: 'fixture-key', user_id: 'owned-user', name: '测试密钥', status: 'active', is_active: true },
  ] } }));
  await page.route('**/api/tokens/fixture-key/key', (route) => route.fulfill({
    json: { success: true, data: { id: 'fixture-key', plain_key: 'synthetic-key' } },
  }));
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: [{ id: 'fixture-image', capabilities: ['image'] }] } }));
  await page.route('**/v1/images/generations', (route) => {
    calls += 1;
    return route.fulfill({ status: 504, json: { request_id: 'req-image-fixture', error: { code: 'image_result_uncertain' } } });
  });
  await page.route('**/api/logs/requests/exact?request=req-image-fixture', (route) => route.fulfill({
    status: 404, json: { success: false, error: 'Not found' },
  }));
  await page.goto('/chat/images');
  await page.getByLabel('API Key').selectOption('fixture-key');
  await page.getByRole('button', { name: '读取生图模型' }).click();
  await page.getByRole('textbox', { name: '提示词' }).fill('一幅虚构图');
  const generate = page.getByRole('button', { name: '生成图片', exact: true });
  if (page.viewportSize()!.width === 390) {
    await expect(generate).toBeInViewport({ ratio: 1 });
    expect(await generate.evaluate(button => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height - 2));
    })).toBe(true);
  }
  await generate.click();
  await page.getByRole('link', { name: '查看此请求日志' }).click();
  await expect(page).toHaveURL(/\/logs\?request=req-image-fixture/);
  await expect(page.getByText(/未找到可查看的请求记录/)).toBeVisible();
  expect(calls).toBe(1);
});

const archivedPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQdG8AAAF1AOmVwbj3AAAAAElFTkSuQmCC';

test('save a real local image, reload, preview/download, reuse, and clear only the verified owner', async ({ page }) => {
  await loginAsUser(page);
  let owner = 'owner-a';
  const generation: unknown[] = [];
  await page.route('**/api/users/me', (route) => route.fulfill({ json: { success: true, data: { id: owner } } }));
  await page.route('**/api/tokens', (route) => route.fulfill({ json: { success: true, data: [
    { id: 'fixture-key', user_id: owner, name: '测试密钥', status: 'active', is_active: true },
  ] } }));
  await page.route('**/api/tokens/fixture-key/key', (route) => route.fulfill({
    json: { success: true, data: { id: 'fixture-key', plain_key: 'synthetic-key' } },
  }));
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: [{ id: 'fixture-image', capabilities: ['image'] }] } }));
  await page.route('**/v1/images/generations', (route) => {
    generation.push(route.request().postDataJSON());
    return route.fulfill({ json: { data: [{ b64_json: archivedPng }] } });
  });
  await page.goto('/chat/images');
  await page.getByLabel('API Key').selectOption('fixture-key');
  await page.getByRole('button', { name: '读取生图模型' }).click();
  await page.getByRole('textbox', { name: '提示词' }).fill('雨夜亮着灯的书店');
  await page.getByRole('button', { name: '生成图片', exact: true }).click();
  const generated = page.getByRole('img', { name: '生成图片', exact: true });
  await expect(generated).toBeVisible();
  await expect.poll(() => generated.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  const panel = page.locator('.image-local-history');
  const open = () => panel.locator('summary').click();
  await open();
  await expect(panel.getByText('本机还没有保存的图片。')).toBeVisible();
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: '保存当前图片到本机' }).click();
  await expect(panel.getByText('雨夜亮着灯的书店')).toBeVisible();
  const stored = await page.evaluate(() => new Promise<{ keys: string[]; size: number; owners: unknown[]; value: string }>((resolve, reject) => {
    const request = indexedDB.open('aigx-image-history-v1', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const txn = db.transaction('accounts');
      const store = txn.objectStore('accounts');
      const row = store.get('owner-a');
      const keys = store.getAllKeys();
      txn.oncomplete = () => {
        db.close();
        resolve({ keys: Object.keys(row.result[0]), size: row.result[0].blob.size, owners: keys.result, value: JSON.stringify(row.result) });
      };
      txn.onabort = () => reject(txn.error);
    };
  }));
  expect(stored.owners).toEqual(['owner-a']);
  expect(stored.keys.sort()).toEqual(['blob', 'createdAt', 'id', 'prompt']);
  expect(stored.size).toBeGreaterThan(0);
  expect(stored.value).not.toContain('synthetic-key');
  expect(stored.value).not.toContain(archivedPng);

  await page.reload();
  await open();
  await panel.getByRole('button', { name: '查看已保存的图片' }).click();
  await expect(panel.getByRole('img', { name: '已保存的图片' })).toBeVisible();
  const download = page.waitForEvent('download');
  await panel.getByRole('link', { name: '下载已保存的图片' }).click();
  expect((await download).suggestedFilename()).toBe('aigx-image.png');
  await panel.getByRole('button', { name: '填入草稿' }).click();
  await expect(page.getByRole('textbox', { name: '提示词' })).toHaveValue('雨夜亮着灯的书店');
  expect(generation).toHaveLength(1);

  owner = 'owner-b';
  await page.reload();
  await open();
  await expect(panel.getByText('本机还没有保存的图片。')).toBeVisible();
  await expect(panel.getByText('雨夜亮着灯的书店')).toHaveCount(0);

  owner = 'owner-a';
  await page.reload();
  await open();
  await expect(panel.getByText('雨夜亮着灯的书店')).toBeVisible();
  await panel.getByRole('button', { name: '清空本机图片历史' }).click();
  await panel.getByRole('button', { name: '确认清空图片' }).click();
  await expect(panel.getByText('本机还没有保存的图片。')).toBeVisible();
  await page.reload();
  await open();
  await expect(panel.getByText('本机还没有保存的图片。')).toBeVisible();
  expect(generation).toHaveLength(1);
});

test('does not fetch or archive a provider signed URL, even after opening local history', async ({ page }) => {
  await loginAsUser(page);
  const signed = 'https://provider-image.invalid/asset.png?sig=fixture-private';
  let externalRequests = 0;
  await page.context().route('https://provider-image.invalid/**', (route) => { externalRequests += 1; return route.abort(); });
  await page.route('**/api/users/me', (route) => route.fulfill({ json: { success: true, data: { id: 'owned-user' } } }));
  await page.route('**/api/tokens', (route) => route.fulfill({ json: { success: true, data: [
    { id: 'fixture-key', user_id: 'owned-user', name: '测试密钥', status: 'active', is_active: true },
  ] } }));
  await page.route('**/api/tokens/fixture-key/key', (route) => route.fulfill({
    json: { success: true, data: { id: 'fixture-key', plain_key: 'synthetic-key' } },
  }));
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: [{ id: 'fixture-image', capabilities: ['image'] }] } }));
  await page.route('**/v1/images/generations', (route) => route.fulfill({ json: { data: [{ url: signed }] } }));
  await page.goto('/chat/images');
  await page.getByLabel('API Key').selectOption('fixture-key');
  await page.getByRole('button', { name: '读取生图模型' }).click();
  await page.getByRole('textbox', { name: '提示词' }).fill('测试外链返回');
  await page.getByRole('button', { name: '生成图片', exact: true }).click();
  await expect(page.getByRole('link', { name: /打开图片/ })).toHaveAttribute('href', signed);
  const panel = page.locator('.image-local-history');
  await panel.locator('summary').click();
  await expect(panel.getByText('外部图片链接不保存到本机历史。')).toBeVisible();
  await expect(panel.getByText('本机还没有保存的图片。')).toBeVisible();
  await expect(panel.getByRole('button', { name: '保存当前图片到本机' })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(Object.values(localStorage)))).not.toContain('fixture-private');
  expect(externalRequests).toBe(0);
});

test('requires an exact size echo and never retries or silently falls back after a stale selection', async ({ page }) => {
  await loginAsUser(page);
  const generation: unknown[] = [];
  const quotes: unknown[] = [];
  let selectedEcho = '1024x1024';
  await page.route('**/api/users/me', (route) => route.fulfill({ json: { success: true, data: { id: 'owned-user' } } }));
  await page.route('**/api/tokens', (route) => route.fulfill({ json: { success: true, data: [
    { id: 'fixture-key', user_id: 'owned-user', name: '测试密钥', status: 'active', is_active: true },
  ] } }));
  await page.route('**/api/tokens/fixture-key/key', (route) => route.fulfill({
    json: { success: true, data: { id: 'fixture-key', plain_key: 'synthetic-key' } },
  }));
  await page.route('**/v1/models', (route) => route.fulfill({ json: { data: [{ id: 'fixture-image', capabilities: ['image'] }] } }));
  await page.route('**/v1/images/quote', (route) => {
    const body = route.request().postDataJSON();
    quotes.push(body);
    return route.fulfill({ json: { model: body.model, image_count: 1,
      image_options: { sizes: ['1024x1024', '1536x1024'] }, selected_size: body.aigx_image_size ? selectedEcho : null,
      estimate: { state: body.aigx_image_size ? 'unavailable' : 'known', amount_quota: body.aigx_image_size ? null : '42' },
    } });
  });
  await page.route('**/v1/images/generations', (route) => {
    const body = route.request().postDataJSON();
    generation.push(body);
    return body.aigx_image_size ? route.fulfill({ status: 409, json: { error: { code: 'image_size_unavailable' } } })
      : route.fulfill({ json: { data: [{ b64_json: archivedPng }] } });
  });
  await page.goto('/chat/images');
  await page.getByLabel('API Key').selectOption('fixture-key');
  await page.getByRole('button', { name: '读取生图模型' }).click();
  await page.getByRole('textbox', { name: '提示词' }).fill('尺寸回归草稿');
  const generate = page.getByRole('button', { name: '生成图片', exact: true });
  await expect(generate).toBeEnabled();
  const sizes = page.getByLabel('图片尺寸');
  await expect(sizes).toHaveCount(0);
  await page.getByRole('button', { name: '查看单张估价' }).click();
  await expect(page.getByText(/单张预估 42 额度/)).toBeVisible();
  await sizes.selectOption('1536x1024');
  await expect(page.getByText(/单张预估 42 额度/)).toHaveCount(0);
  await expect(generate).toBeDisabled();
  const check = page.getByRole('button', { name: '核对所选尺寸' });
  await check.click();
  await expect(page.getByText('暂时无法估价，不代表免费。')).toBeVisible();
  await expect(generate).toBeDisabled();
  expect(generation).toEqual([]);
  selectedEcho = '1536x1024';
  await check.click();
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByRole('alert')).toContainText('所选尺寸暂不可用');
  await expect(sizes).toHaveValue('1536x1024');
  await expect(generate).toBeDisabled();
  expect(quotes).toEqual([{ model:'fixture-image' }, ...Array.from({ length:3 }, () => ({ model:'fixture-image', aigx_image_size:'1536x1024' }))]);
  expect(generation).toEqual([{ model:'fixture-image', prompt:'尺寸回归草稿', n:1, aigx_image_size:'1536x1024' }]);
  await sizes.selectOption('');
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByRole('img', { name: '生成图片', exact: true })).toBeVisible();
  expect(generation).toEqual([{ model:'fixture-image', prompt:'尺寸回归草稿', n:1, aigx_image_size:'1536x1024' }, { model:'fixture-image', prompt:'尺寸回归草稿', n:1 }]);
});
