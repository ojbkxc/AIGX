import { expect, loginAsUser, test } from './fixtures';

type ClipboardProbe = { values: string[]; blocked: boolean };
type ProbeWindow = Window & { __onboardingClipboard?: ClipboardProbe };

test('ordinary users can copy the gateway endpoint and a credential-free model-list example', async ({ page }) => {
  await loginAsUser(page);
  await page.addInitScript(() => {
    const probe: ClipboardProbe = { values: [], blocked: false };
    (window as ProbeWindow).__onboardingClipboard = probe;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (probe.blocked) throw new Error('Permission denied');
          probe.values.push(text);
        },
      },
    });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
  });
  const keyReads: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/tokens\/[^/]+\/key$/.test(new URL(request.url()).pathname)) keyReads.push(request.url());
  });
  await page.goto('/keys');
  const quickStart = page.getByRole('region', { name: '快速接入' });
  const base = new URL('/v1', page.url()).href;
  await expect(quickStart).toContainText('Base URL');
  await expect(quickStart.locator('code').first()).toHaveText(base);
  await quickStart.getByRole('button', { name: '复制地址' }).click();
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__onboardingClipboard?.values)).toEqual([base]);

  await quickStart.getByText('查看 curl 示例').click();
  const example = quickStart.locator('pre').filter({ hasText: `curl "${base}/models"` });
  await expect(example).toHaveText(`curl "${base}/models" -H "Authorization: Bearer $AIGX_API_KEY"`);
  await quickStart.getByRole('button', { name: '复制示例' }).click();
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__onboardingClipboard?.values)).toEqual([
    base, `curl "${base}/models" -H "Authorization: Bearer $AIGX_API_KEY"`,
  ]);
  await page.evaluate(() => { (window as ProbeWindow).__onboardingClipboard!.blocked = true; });
  await quickStart.getByRole('button', { name: '复制地址' }).click();
  await expect(quickStart.getByRole('status')).toContainText('复制失败，请手动选择复制');
  await expect(quickStart.locator('code').first()).toHaveText(base);
  expect(keyReads).toEqual([]);

  await quickStart.getByRole('link', { name: '模型价格' }).click();
  await expect(page).toHaveURL(/\/pricing$/);
  await expect(page.getByRole('heading', { name: '模型价格' })).toBeVisible();
});

test('keys defers reference and pricing assets until their tabs, retaining old links', async ({ page }) => {
  await loginAsUser(page);
  const queued: string[] = [];
  page.on('request', (request) => queued.push(new URL(request.url()).pathname));
  const hasModule = (name: string) => queued.some((path) =>
    path.startsWith(`/assets/${name}-`) && path.endsWith('.js'));
  await page.goto('/keys');
  await expect(page.getByRole('region', { name: '快速接入' })).toBeVisible();
  expect(hasModule('docs-api-browser')).toBe(false);
  expect(hasModule('ModelPricePage')).toBe(false);
  expect(queued).not.toContain('/api/pricing/public');

  const keys = page.getByRole('tab', { name: '密钥管理' });
  await keys.focus();
  await keys.press('ArrowRight');
  const docs = page.getByRole('tab', { name: '快速上手' });
  await expect(docs).toBeFocused();
  await expect(docs).toHaveAttribute('aria-selected', 'true');
  expect(hasModule('docs-api-browser')).toBe(false);
  await docs.press('ArrowRight');
  const reference = page.getByRole('tab', { name: 'API 参考' });
  await expect(reference).toBeFocused();
  await expect(reference).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel', { name: 'API 参考' }).getByRole('heading', { name: '接口地址' })).toBeVisible();
  await expect(reference).toBeFocused();
  expect(hasModule('docs-api-browser')).toBe(true);
  expect(hasModule('ModelPricePage')).toBe(false);

  await reference.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '模型价格' })).toBeFocused();
  await expect(page.getByRole('tabpanel', { name: '模型价格' }).getByRole('textbox', { name: '搜索模型' })).toBeVisible();
  expect(hasModule('ModelPricePage')).toBe(true);
  await page.goto('/keys?tab=price&model=deepseek-chat');
  await expect(page).toHaveURL(/\/keys\?(?=.*tab=pricing)(?=.*model=deepseek-chat)/);
  await expect(page.getByRole('tabpanel', { name: '模型价格' }).getByRole('textbox', { name: '搜索模型' })).toHaveValue('deepseek-chat');
});

test('key deep links filter already-authorized metadata by exact opaque ID without revealing it', async ({ page }) => {
  await loginAsUser(page);
  const target = '6a14c2c9-2ba4-4728-9923-0bf4b9cfaf13';
  const other = '6a14c2c9-2ba4-4728-9923-0bf4b9cfaf14';
  const requests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url());
    if (path.pathname.startsWith('/api/tokens')) requests.push(path.pathname + path.search);
  });
  await page.route('**/api/tokens', (route) => route.fulfill({
    json: { success: true, data: [
      { id: target, name: '匹配令牌', status: 'active' },
      { id: other, name: '未匹配令牌', status: 'active' },
    ] },
  }));
  await page.goto(`/keys?tab=keys&key_id=${target}`);
  const rows = page.locator('.keys-table tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('匹配令牌');
  await expect(rows.first()).not.toContainText('未匹配令牌');
  expect(requests).toEqual(['/api/tokens']);

  await page.getByRole('button', { name: '清除筛选', exact: true }).click();
  await expect(page).toHaveURL(/\/keys\?tab=keys$/);
  await expect(rows).toHaveCount(2);
  expect(requests).toEqual(['/api/tokens']);
});
